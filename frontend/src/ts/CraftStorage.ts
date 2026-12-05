/**
 * Local-only Goblin Craft Forever character storage.
 * Uses a dedicated localStorage key — never Settings /api/settings.
 */

import {
    CraftCharacter,
    CraftExport,
    mergeCharactersByName,
} from './CraftExport';

export const CRAFT_STORAGE_KEY = 'goblin-craft-forever';

export type CraftStoredState = {
    schemaVersion: number;
    game: 'forever';
    importedAt: string;
    lastExportAt?: string;
    characters: CraftCharacter[];
};

function emptyState(nowIso: string): CraftStoredState {
    return {
        schemaVersion: 1,
        game: 'forever',
        importedAt: nowIso,
        characters: [],
    };
}

function nowIso(): string {
    return new Date().toISOString();
}

/**
 * Load Craft character state from localStorage. Never touches the network.
 */
export function loadCraftState(): CraftStoredState {
    try {
        const raw = localStorage.getItem(CRAFT_STORAGE_KEY);
        if (!raw) {
            return emptyState(nowIso());
        }
        const parsed = JSON.parse(raw) as Partial<CraftStoredState>;
        if (!parsed || parsed.game !== 'forever' || !Array.isArray(parsed.characters)) {
            return emptyState(nowIso());
        }
        return {
            schemaVersion: 1,
            game: 'forever',
            importedAt: typeof parsed.importedAt === 'string' ? parsed.importedAt : nowIso(),
            lastExportAt: typeof parsed.lastExportAt === 'string' ? parsed.lastExportAt : undefined,
            characters: parsed.characters as CraftCharacter[],
        };
    } catch {
        return emptyState(nowIso());
    }
}

function saveCraftState(state: CraftStoredState): void {
    localStorage.setItem(CRAFT_STORAGE_KEY, JSON.stringify(state));
}

/**
 * Merge a validated export into local storage (by character name). Local only.
 */
export function importCraftExport(data: CraftExport): CraftStoredState {
    const current = loadCraftState();
    const merged = mergeCharactersByName(current.characters, data.characters);
    const next: CraftStoredState = {
        schemaVersion: 1,
        game: 'forever',
        importedAt: nowIso(),
        lastExportAt: data.exportedAt,
        characters: merged,
    };
    saveCraftState(next);
    return next;
}

/**
 * Wipe all Craft character data from this browser/instance. Local only.
 */
export function clearCraftData(): void {
    localStorage.removeItem(CRAFT_STORAGE_KEY);
}

export function getCharacterCount(): number {
    return loadCraftState().characters.length;
}
