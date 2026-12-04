const Constants = require('./constants');

const CLASS_MISCELLANEOUS = 15;
const SUBCLASS_MISC_PET = 2;

/**
 * Canonical WoW auction house item classes and their CLI/API slugs across Retail and WoW Forever.
 * Class 18 (WoW Token) is intentionally excluded because it is not in realm auction dumps.
 */
const CATEGORY_DEFS = [
    {classId: 17, slug: 'pets', aliases: ['battlepets', 'battle-pets', 'pet', 'mascotas'], products: [Constants.PRODUCT_MAINLINE]},
    {classId: 4, slug: 'armor', aliases: ['armadura']},
    {classId: 2, slug: 'weapons', aliases: ['weapon', 'armas']},
    {classId: 20, slug: 'housing', aliases: ['decor', 'vivienda', 'decoracion'], products: [Constants.PRODUCT_MAINLINE]},
    {classId: 7, slug: 'tradegoods', aliases: ['tradeskill', 'trade-goods', 'reagents', 'comerciables']},
    {classId: 0, slug: 'consumables', aliases: ['consumable', 'consumibles']},
    {classId: 3, slug: 'gems', aliases: ['gem', 'gemas'], products: [Constants.PRODUCT_MAINLINE]},
    {classId: 9, slug: 'recipes', aliases: ['recipe', 'recetas']},
    {classId: 1, slug: 'containers', aliases: ['container', 'bags', 'contenedores']},
    {classId: 6, slug: 'projectile', aliases: ['projectiles', 'ammo', 'proyectiles'], products: [Constants.PRODUCT_FOREVER]},
    {classId: 11, slug: 'quiver', aliases: ['quivers', 'carcaj', 'carcajes'], products: [Constants.PRODUCT_FOREVER]},
    {classId: 8, slug: 'enhancements', aliases: ['itemenhancement', 'item-enhancement', 'mejoras'], products: [Constants.PRODUCT_MAINLINE]},
    {classId: 19, slug: 'profession', aliases: ['professions', 'profesion'], products: [Constants.PRODUCT_MAINLINE]},
    {classId: 16, slug: 'glyphs', aliases: ['glyph', 'glifos'], products: [Constants.PRODUCT_MAINLINE]},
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
            throw new Error('You must select at least one category to scan.');
        }
        tokens = input.map(v => String(v).trim().toLowerCase()).filter(Boolean);
        if (tokens.includes('all') || tokens.includes('*')) {
            return null;
        }
    } else {
        throw new Error('Invalid "categories" parameter.');
    }

    if (!tokens.length) {
        throw new Error('You must select at least one category to scan.');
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
        throw new Error(`Unknown ${unknown.length === 1 ? 'category' : 'categories'}: ${unknown.join(', ')}.`);
    }
    if (!classSet.size) {
        throw new Error('You must select at least one valid category.');
    }

    const classIds = [...classSet].sort((a, b) => a - b);
    const slugs = classIds.map(classIdToSlug);

    return {slugs, classIds, classSet};
}

/**
 * Returns the effective auction category class ID for an item, matching the frontend UI:
 * - In Retail: caged battle pets (82800) and uncaged companion pets (15/2) => CLASS_BATTLE_PET (17).
 * - In WoW Forever: companion pets stay in Miscellaneous (15); no Battle Pets class exists.
 * - Everything else => itemData.class.
 *
 * @param {number} itemId
 * @param {object|undefined} itemData
 * @param {string} [product]
 * @return {number|null}
 */
function getItemEffectiveClass(itemId, itemData, product = Constants.PRODUCT_MAINLINE) {
    const isForever = product === Constants.PRODUCT_FOREVER;
    if (!isForever && itemId === Constants.ITEM_PET_CAGE) {
        return Constants.CLASS_BATTLE_PET;
    }
    if (!itemData || typeof itemData['class'] !== 'number') {
        return null;
    }
    if (!isForever && itemData['class'] === CLASS_MISCELLANEOUS && itemData.subclass === SUBCLASS_MISC_PET) {
        return Constants.CLASS_BATTLE_PET;
    }

    return itemData['class'];
}

/**
 * Checks whether an item belongs to the selected class set.
 * When classSet is null/undefined, all items match.
 * In Forever, Quivers (class 11) are grouped under Containers (class 1) in the UI,
 * so selecting Containers also matches Quivers.
 *
 * @param {number} itemId
 * @param {object|undefined} itemData
 * @param {Set<number>|null|undefined} classSet
 * @param {string} [product]
 * @return {boolean}
 */
function isItemInClasses(itemId, itemData, classSet, product = Constants.PRODUCT_MAINLINE) {
    if (!classSet) {
        return true;
    }
    const effectiveClass = getItemEffectiveClass(itemId, itemData, product);
    if (effectiveClass === null) {
        return false;
    }
    if (classSet.has(effectiveClass)) {
        return true;
    }
    if (product === Constants.PRODUCT_FOREVER && effectiveClass === Constants.CLASS_QUIVER && classSet.has(1)) {
        return true;
    }

    return false;
}

/**
 * Filters a raw Battle.net auctions array early (before IPC serialization / child processing).
 *
 * @param {Array<object>} auctions
 * @param {object} itemList
 * @param {Set<number>|null|undefined} classSet
 * @param {string} [product]
 * @return {Array<object>}
 */
function filterAuctionsByClasses(auctions, itemList, classSet, product = Constants.PRODUCT_MAINLINE) {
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
        if (isItemInClasses(itemId, itemList[itemId], classSet, product)) {
            filtered.push(auction);
        }
    }

    return filtered;
}

/**
 * Returns true if any equipment class for the given product is included in classSet.
 *
 * @param {Set<number>|null|undefined} classSet
 * @param {string} [product]
 * @return {boolean}
 */
function hasEquipmentClass(classSet, product = Constants.PRODUCT_MAINLINE) {
    if (!classSet) {
        return true;
    }

    return Constants.getEquipmentClasses(product).some(cls => classSet.has(cls));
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
