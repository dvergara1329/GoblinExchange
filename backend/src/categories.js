const Constants = require('./constants');

const CLASS_MISCELLANEOUS = 15;
const SUBCLASS_MISC_PET = 2;

/**
 * Canonical WoW Retail auction house item classes and their CLI/API slugs.
 * Class 18 (WoW Token) is intentionally excluded because it is not in realm auction dumps.
 */
const CATEGORY_DEFS = [
    {classId: 17, slug: 'pets', aliases: ['battlepets', 'battle-pets', 'pet', 'mascotas']},
    {classId: 4, slug: 'armor', aliases: ['armadura']},
    {classId: 2, slug: 'weapons', aliases: ['weapon', 'armas']},
    {classId: 20, slug: 'housing', aliases: ['decor', 'vivienda', 'decoracion']},
    {classId: 7, slug: 'tradegoods', aliases: ['tradeskill', 'trade-goods', 'reagents', 'comerciables']},
    {classId: 0, slug: 'consumables', aliases: ['consumable', 'consumibles']},
    {classId: 3, slug: 'gems', aliases: ['gem', 'gemas']},
    {classId: 9, slug: 'recipes', aliases: ['recipe', 'recetas']},
    {classId: 1, slug: 'containers', aliases: ['container', 'bags', 'contenedores']},
    {classId: 8, slug: 'enhancements', aliases: ['itemenhancement', 'item-enhancement', 'mejoras']},
    {classId: 19, slug: 'profession', aliases: ['professions', 'profesion']},
    {classId: 16, slug: 'glyphs', aliases: ['glyph', 'glifos']},
    {classId: 12, slug: 'quest', aliases: ['mision']},
    {classId: 15, slug: 'miscellaneous', aliases: ['misc', 'miscelanea']},
];

const SLUG_BY_CLASS = new Map();
const CLASS_BY_TOKEN = new Map();

for (const def of CATEGORY_DEFS) {
    SLUG_BY_CLASS.set(def.classId, def.slug);
    CLASS_BY_TOKEN.set(def.slug, def.classId);
    for (const alias of def.aliases) {
        CLASS_BY_TOKEN.set(alias, def.classId);
    }
}

/**
 * Maps a classId to its canonical slug (or its numeric string for unknown future WoW classes).
 *
 * @param {number} classId
 * @return {string}
 */
function classIdToSlug(classId) {
    return SLUG_BY_CLASS.get(classId) ?? String(classId);
}

/**
 * Parses a category specification ('all', comma-separated string, or string/number array).
 * Returns null when all categories should be scanned, or {slugs, classIds, classSet}.
 * Throws an Error if input is explicitly empty or contains no valid categories.
 *
 * @param {string|Array<string|number>|null|undefined} input
 * @return {{slugs: string[], classIds: number[], classSet: Set<number>}|null}
 */
function parseCategories(input) {
    if (input === undefined || input === null) {
        return null;
    }

    let tokens;
    if (typeof input === 'string') {
        const trimmed = input.trim().toLowerCase();
        if (!trimmed || trimmed === 'all' || trimmed === '*') {
            return null;
        }
        tokens = trimmed.split(',').map(s => s.trim()).filter(Boolean);
    } else if (Array.isArray(input)) {
        if (input.length === 0) {
            throw new Error('Debes seleccionar al menos una categoria para escanear.');
        }
        tokens = input.map(v => String(v).trim().toLowerCase()).filter(Boolean);
        if (tokens.includes('all') || tokens.includes('*')) {
            return null;
        }
    } else {
        throw new Error('Parametro "categories" invalido.');
    }

    if (!tokens.length) {
        throw new Error('Debes seleccionar al menos una categoria para escanear.');
    }

    const classSet = new Set();
    const unknown = [];

    for (const token of tokens) {
        if (CLASS_BY_TOKEN.has(token)) {
            classSet.add(CLASS_BY_TOKEN.get(token));
            continue;
        }
        const numMatch = /^(?:class:)?(\d+)$/.exec(token);
        if (numMatch) {
            const id = parseInt(numMatch[1], 10);
            if (id >= 0 && id <= 255 && id !== 18) {
                classSet.add(id);
                continue;
            }
        }
        unknown.push(token);
    }

    if (unknown.length) {
        throw new Error(`Categoria(s) desconocida(s): ${unknown.join(', ')}.`);
    }
    if (!classSet.size) {
        throw new Error('Debes seleccionar al menos una categoria valida.');
    }

    const classIds = [...classSet].sort((a, b) => a - b);
    const slugs = classIds.map(classIdToSlug);

    return {slugs, classIds, classSet};
}

/**
 * Returns the effective auction category class ID for an item, matching the frontend UI:
 * - Caged battle pets (item 82800) => CLASS_BATTLE_PET (17)
 * - Uncaged companion pet items (class 15, subclass 2) => CLASS_BATTLE_PET (17)
 * - Everything else => itemData.class
 *
 * @param {number} itemId
 * @param {object|undefined} itemData
 * @return {number|null}
 */
function getItemEffectiveClass(itemId, itemData) {
    if (itemId === Constants.ITEM_PET_CAGE) {
        return Constants.CLASS_BATTLE_PET;
    }
    if (!itemData || typeof itemData['class'] !== 'number') {
        return null;
    }
    if (itemData['class'] === CLASS_MISCELLANEOUS && itemData.subclass === SUBCLASS_MISC_PET) {
        return Constants.CLASS_BATTLE_PET;
    }

    return itemData['class'];
}

/**
 * Checks whether an item belongs to the selected class set.
 * When classSet is null/undefined, all items match.
 *
 * @param {number} itemId
 * @param {object|undefined} itemData
 * @param {Set<number>|null|undefined} classSet
 * @return {boolean}
 */
function isItemInClasses(itemId, itemData, classSet) {
    if (!classSet) {
        return true;
    }
    const effectiveClass = getItemEffectiveClass(itemId, itemData);

    return effectiveClass !== null && classSet.has(effectiveClass);
}

/**
 * Filters a raw Battle.net auctions array early (before IPC serialization / child processing).
 *
 * @param {Array<object>} auctions
 * @param {object} itemList
 * @param {Set<number>|null|undefined} classSet
 * @return {Array<object>}
 */
function filterAuctionsByClasses(auctions, itemList, classSet) {
    if (!classSet || !Array.isArray(auctions)) {
        return auctions || [];
    }
    const filtered = [];
    for (let i = 0; i < auctions.length; i++) {
        const auction = auctions[i];
        const itemId = auction?.item?.id;
        if (itemId === undefined) {
            continue;
        }
        if (isItemInClasses(itemId, itemList[itemId], classSet)) {
            filtered.push(auction);
        }
    }

    return filtered;
}

/**
 * Returns true if any equipment class (weapon, armor, profession) is included in classSet.
 *
 * @param {Set<number>|null|undefined} classSet
 * @return {boolean}
 */
function hasEquipmentClass(classSet) {
    if (!classSet) {
        return true;
    }

    return Constants.CLASSES_EQUIPMENT.some(cls => classSet.has(cls));
}

/**
 * Returns true when a realm's previously scanned categories for the same snapshot
 * already cover the newly requested categories.
 *
 * @param {'all'|string[]|undefined} prevCategories
 * @param {'all'|string[]} requestedCategories
 * @return {boolean}
 */
function coversRequestedCategories(prevCategories, requestedCategories) {
    if (prevCategories === 'all' || prevCategories === undefined) {
        return true;
    }
    if (requestedCategories === 'all') {
        return false;
    }
    if (!Array.isArray(prevCategories) || !Array.isArray(requestedCategories)) {
        return false;
    }
    const prevSet = new Set(prevCategories);

    return requestedCategories.every(slug => prevSet.has(slug));
}

/**
 * Merges categories scanned at the same realm snapshot so scan-history.json remembers
 * every category already refreshed for that snapshot.
 *
 * @param {'all'|string[]|undefined} prevCategories
 * @param {'all'|string[]} nextCategories
 * @return {'all'|string[]}
 */
function mergeSnapshotCategories(prevCategories, nextCategories) {
    if (prevCategories === 'all' || nextCategories === 'all') {
        return 'all';
    }
    const merged = new Set([
        ...(Array.isArray(prevCategories) ? prevCategories : []),
        ...(Array.isArray(nextCategories) ? nextCategories : []),
    ]);

    return [...merged].sort();
}

module.exports = {
    CATEGORY_DEFS,
    classIdToSlug,
    parseCategories,
    getItemEffectiveClass,
    isItemInClasses,
    filterAuctionsByClasses,
    hasEquipmentClass,
    coversRequestedCategories,
    mergeSnapshotCategories,
};
