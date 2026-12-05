/**
 * Local-only Goblin Craft Forever character + settings + cart storage.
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
import {
    emptySessionState,
    sanitizeCart,
    sanitizeChainChoices,
    sanitizeShoppingMeta,
    type CraftCartLine,
    type CraftChainChoice,
    type CraftSessionState,
    type CraftShoppingMeta,
    upsertCartLine,
    setCartLineQty,
    removeCartLine,
} from './CraftCart';

export const CRAFT_STORAGE_KEY = 'goblin-craft-forever';

export type CraftStoredState = {
    schemaVersion: number;
    game: 'forever';
    importedAt: string;
    lastExportAt?: string;
    characters: CraftCharacter[];
    settings: CraftUserSettings;
    cart: CraftCartLine[];
    chainChoices: Record<string, CraftChainChoice>;
    shoppingMeta?: CraftShoppingMeta;
};

function emptyState(nowIso: string): CraftStoredState {
    const session = emptySessionState();
    return {
        schemaVersion: 1,
        game: 'forever',
        importedAt: nowIso,
        characters: [],
        settings: getDefaultCraftSettings(),
        cart: session.cart,
        chainChoices: session.chainChoices,
    };
}

function nowIso(): string {
    return new Date().toISOString();
}

function normalizeState(parsed: Partial<CraftStoredState>): CraftStoredState {
    const shoppingMeta = sanitizeShoppingMeta(parsed.shoppingMeta);
    return {
        schemaVersion: 1,
        game: 'forever',
        importedAt: typeof parsed.importedAt === 'string' ? parsed.importedAt : nowIso(),
        lastExportAt: typeof parsed.lastExportAt === 'string' ? parsed.lastExportAt : undefined,
        characters: Array.isArray(parsed.characters) ? parsed.characters as CraftCharacter[] : [],
        settings: sanitizeCraftSettings(parsed.settings),
        cart: sanitizeCart(parsed.cart),
        chainChoices: sanitizeChainChoices(parsed.chainChoices),
        shoppingMeta,
    };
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
        if (!parsed || parsed.game !== 'forever') {
            return emptyState(nowIso());
        }
        return normalizeState(parsed);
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
        ...current,
        importedAt: nowIso(),
        lastExportAt: data.exportedAt,
        characters: merged,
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

export function saveCraftSession(patch: Partial<CraftSessionState>): CraftStoredState {
    const current = loadCraftState();
    const next: CraftStoredState = {
        ...current,
        cart: patch.cart !== undefined ? sanitizeCart(patch.cart) : current.cart,
        chainChoices: patch.chainChoices !== undefined
            ? sanitizeChainChoices(patch.chainChoices)
            : current.chainChoices,
        shoppingMeta: Object.prototype.hasOwnProperty.call(patch, 'shoppingMeta')
            ? sanitizeShoppingMeta(patch.shoppingMeta)
            : current.shoppingMeta,
    };
    saveCraftState(next);
    return next;
}

export function addToCraftCart(line: CraftCartLine): CraftStoredState {
    const current = loadCraftState();
    return saveCraftSession({
        cart: upsertCartLine(current.cart, line),
        shoppingMeta: current.shoppingMeta
            ? {...current.shoppingMeta, stale: true}
            : current.shoppingMeta,
    });
}

export function updateCraftCartQty(spellId: number, characterName: string, qty: number): CraftStoredState {
    const current = loadCraftState();
    return saveCraftSession({
        cart: setCartLineQty(current.cart, spellId, characterName, qty),
        shoppingMeta: current.shoppingMeta
            ? {...current.shoppingMeta, stale: true}
            : current.shoppingMeta,
    });
}

export function removeFromCraftCart(spellId: number, characterName: string): CraftStoredState {
    const current = loadCraftState();
    return saveCraftSession({
        cart: removeCartLine(current.cart, spellId, characterName),
        shoppingMeta: current.shoppingMeta
            ? {...current.shoppingMeta, stale: true}
            : current.shoppingMeta,
    });
}

export function setCraftChainChoice(itemId: number, choice: CraftChainChoice): CraftStoredState {
    const current = loadCraftState();
    const chainChoices = {...current.chainChoices, [String(itemId)]: choice};
    return saveCraftSession({
        chainChoices,
        shoppingMeta: current.shoppingMeta
            ? {...current.shoppingMeta, stale: true}
            : current.shoppingMeta,
    });
}

export function markShoppingGenerated(meta: CraftShoppingMeta): CraftStoredState {
    return saveCraftSession({shoppingMeta: {...meta, stale: false}});
}

export function markShoppingStale(): CraftStoredState {
    const current = loadCraftState();
    if (!current.shoppingMeta) {
        return current;
    }
    return saveCraftSession({shoppingMeta: {...current.shoppingMeta, stale: true}});
}

/**
 * Wipe all Craft character data, settings, and cart from this browser/instance. Local only.
 */
export function clearCraftData(): void {
    localStorage.removeItem(CRAFT_STORAGE_KEY);
}

export function getCharacterCount(): number {
    return loadCraftState().characters.length;
}
