/**
 * Locked schemaVersion 1 types + validators for Goblin Craft Forever addon exports.
 * Forever only. Pure module — no DOM / network.
 */

export const CRAFT_SCHEMA_VERSION = 1;
export const CRAFT_GAME = 'forever' as const;

export type CraftBagStack = {
    itemId: number;
    count: number;
};

export type CraftProfession = {
    id: number;
    name: string;
    skillLevel: number;
    maxSkill: number;
    knownRecipeIds: number[];
};

export type CraftCharacter = {
    name: string;
    realm?: string;
    class: string;
    classId: number;
    faction?: string;
    updatedAt?: string;
    professions: CraftProfession[];
    bags: CraftBagStack[];
};

export type CraftExport = {
    schemaVersion: number;
    exportedAt: string;
    game: typeof CRAFT_GAME;
    characters: CraftCharacter[];
};

export type CraftParseOk = { ok: true; data: CraftExport };
export type CraftParseErr = { ok: false; error: string };
export type CraftParseResult = CraftParseOk | CraftParseErr;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value);
        if (Number.isFinite(n)) {
            return n;
        }
    }
    return null;
}

function asString(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

function parseBagStack(raw: unknown, path: string): CraftBagStack | string {
    if (!isPlainObject(raw)) {
        return `${path} must be an object`;
    }
    const itemId = asFiniteNumber(raw.itemId);
    const count = asFiniteNumber(raw.count);
    if (itemId === null || itemId <= 0 || !Number.isInteger(itemId)) {
        return `${path}.itemId must be a positive integer`;
    }
    if (count === null || count < 0 || !Number.isInteger(count)) {
        return `${path}.count must be a non-negative integer`;
    }
    return { itemId, count };
}

function parseKnownRecipeIds(raw: unknown, path: string): number[] | string {
    if (!Array.isArray(raw)) {
        return `${path} must be an array`;
    }
    const out: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < raw.length; i++) {
        const id = asFiniteNumber(raw[i]);
        if (id === null || id <= 0 || !Number.isInteger(id)) {
            return `${path}[${i}] must be a positive integer`;
        }
        if (!seen.has(id)) {
            seen.add(id);
            out.push(id);
        }
    }
    return out;
}

function parseProfession(raw: unknown, path: string): CraftProfession | string {
    if (!isPlainObject(raw)) {
        return `${path} must be an object`;
    }
    const id = asFiniteNumber(raw.id);
    const name = asString(raw.name);
    const skillLevel = asFiniteNumber(raw.skillLevel) ?? 0;
    const maxSkill = asFiniteNumber(raw.maxSkill) ?? 0;
    if (id === null || !Number.isInteger(id)) {
        return `${path}.id must be an integer`;
    }
    if (!name || !name.trim()) {
        return `${path}.name is required`;
    }
    const known = parseKnownRecipeIds(raw.knownRecipeIds ?? [], `${path}.knownRecipeIds`);
    if (typeof known === 'string') {
        return known;
    }
    return {
        id,
        name: name.trim(),
        skillLevel,
        maxSkill,
        knownRecipeIds: known,
    };
}

function parseCharacter(raw: unknown, path: string): CraftCharacter | string {
    if (!isPlainObject(raw)) {
        return `${path} must be an object`;
    }
    const name = asString(raw.name);
    const classFile = asString(raw.class);
    const classId = asFiniteNumber(raw.classId);
    if (!name || !name.trim()) {
        return `${path}.name is required`;
    }
    if (!classFile || !classFile.trim()) {
        return `${path}.class is required`;
    }
    if (classId === null || !Number.isInteger(classId) || classId <= 0) {
        return `${path}.classId must be a positive integer`;
    }

    const professionsRaw = raw.professions ?? [];
    if (!Array.isArray(professionsRaw)) {
        return `${path}.professions must be an array`;
    }
    const professions: CraftProfession[] = [];
    for (let i = 0; i < professionsRaw.length; i++) {
        const p = parseProfession(professionsRaw[i], `${path}.professions[${i}]`);
        if (typeof p === 'string') {
            return p;
        }
        professions.push(p);
    }

    const bagsRaw = raw.bags ?? [];
    if (!Array.isArray(bagsRaw)) {
        return `${path}.bags must be an array`;
    }
    const bags: CraftBagStack[] = [];
    for (let i = 0; i < bagsRaw.length; i++) {
        const b = parseBagStack(bagsRaw[i], `${path}.bags[${i}]`);
        if (typeof b === 'string') {
            return b;
        }
        bags.push(b);
    }

    const character: CraftCharacter = {
        name: name.trim(),
        class: classFile.trim().toUpperCase(),
        classId,
        professions,
        bags,
    };

    const realm = asString(raw.realm);
    if (realm && realm.trim()) {
        character.realm = realm.trim();
    }
    const faction = asString(raw.faction);
    if (faction && faction.trim()) {
        character.faction = faction.trim();
    }
    const updatedAt = asString(raw.updatedAt);
    if (updatedAt && updatedAt.trim()) {
        character.updatedAt = updatedAt.trim();
    }

    return character;
}

/**
 * Parse and validate a Goblin Craft Forever export JSON string.
 */
export function parseCraftExport(raw: string): CraftParseResult {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) {
        return { ok: false, error: 'Paste is empty.' };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        return { ok: false, error: 'Invalid JSON — could not parse paste.' };
    }

    if (!isPlainObject(parsed)) {
        return { ok: false, error: 'Export root must be a JSON object.' };
    }

    const schemaVersion = asFiniteNumber(parsed.schemaVersion);
    if (schemaVersion === null || schemaVersion !== CRAFT_SCHEMA_VERSION) {
        return {
            ok: false,
            error: `Unsupported schemaVersion (expected ${CRAFT_SCHEMA_VERSION}).`,
        };
    }

    const game = asString(parsed.game);
    if (game !== CRAFT_GAME) {
        return { ok: false, error: 'Export game must be "forever" (Forever only).' };
    }

    const exportedAt = asString(parsed.exportedAt);
    if (!exportedAt || !exportedAt.trim()) {
        return { ok: false, error: 'exportedAt is required.' };
    }

    if (!Array.isArray(parsed.characters)) {
        return { ok: false, error: 'characters must be an array.' };
    }
    if (parsed.characters.length === 0) {
        return { ok: false, error: 'characters array is empty.' };
    }

    const characters: CraftCharacter[] = [];
    for (let i = 0; i < parsed.characters.length; i++) {
        const c = parseCharacter(parsed.characters[i], `characters[${i}]`);
        if (typeof c === 'string') {
            return { ok: false, error: c };
        }
        characters.push(c);
    }

    return {
        ok: true,
        data: {
            schemaVersion: CRAFT_SCHEMA_VERSION,
            exportedAt: exportedAt.trim(),
            game: CRAFT_GAME,
            characters,
        },
    };
}

/**
 * Merge characters by name (case-insensitive). Incoming last-wins per name.
 * Preserves the casing of the incoming character name.
 */
export function mergeCharactersByName(
    existing: CraftCharacter[],
    incoming: CraftCharacter[],
): CraftCharacter[] {
    const map = new Map<string, CraftCharacter>();
    for (const c of existing) {
        map.set(c.name.toLowerCase(), c);
    }
    for (const c of incoming) {
        map.set(c.name.toLowerCase(), c);
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}
