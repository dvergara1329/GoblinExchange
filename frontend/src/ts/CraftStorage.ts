/**
 * Local-only Goblin Craft Forever character + settings storage.
 * Uses a dedicated localStorage key — never Settings /api/settings.
 */

import {
    CraftCharacter,
    CraftExport,
    mergeCharactersByName,
} from './CraftExport';
import {
    CraftUserSettings,
    getDefaultCraftSettings,
    sanitizeCraftSettings,
} from './CraftSettings';

export const CRAFT_STORAGE_KEY = 'goblin-craft-forever';

export type CraftStoredState = {
    schemaVersion: number;
    game: 'forever';
    importedAt: string;
    lastExportAt?: string;
    characters: CraftCharacter[];
    settings: CraftUserSettings;
};

function emptyState(nowIso: string): CraftStoredState {
    return {
        schemaVersion: 1,
        game: 'forever',
        importedAt: nowIso,
        characters: [],
        settings: getDefaultCraftSettings(),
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
            settings: sanitizeCraftSettings(parsed.settings),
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
        settings: current.settings,
    };
    saveCraftState(next);
    return next;
}

/**
 * Persist Craft settings (local only). Returns the full updated state.
 */
export function saveCraftSettings(settings: CraftUserSettings): CraftStoredState {
    const current = loadCraftState();
    const next: CraftStoredState = {
        ...current,
        settings: sanitizeCraftSettings(settings),
    };
    saveCraftState(next);
    return next;
}

export function loadCraftSettings(): CraftUserSettings {
    return loadCraftState().settings;
}

/**
 * Wipe all Craft character data and settings from this browser/instance. Local only.
 */
export function clearCraftData(): void {
    localStorage.removeItem(CRAFT_STORAGE_KEY);
}

export function getCharacterCount(): number {
    return loadCraftState().characters.length;
}
