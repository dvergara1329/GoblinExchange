/**
 * Local-only Goblin Craft cart + craft-vs-buy choices + shopping freshness meta.
 */

import type {CraftHouseKind} from './CraftSettings';

export type CraftChainChoice = 'craft' | 'buy';

export type CraftCartLine = {
    spellId: number;
    itemId: number;
    itemName: string;
    itemCount: number;
    profession: string;
    characterName: string;
    characterClass: string;
    qty: number;
};

export type CraftShoppingMeta = {
    generatedAt: string;
    /** Snapshot timestamps (ms) keyed by buy house kind when strings were built. */
    scanSnapshots: Partial<Record<CraftHouseKind | 'sell', number>>;
    stale: boolean;
};

export type CraftSessionState = {
    cart: CraftCartLine[];
    /** itemId → craft yourself vs buy on AH */
    chainChoices: Record<string, CraftChainChoice>;
    shoppingMeta?: CraftShoppingMeta;
};

export function emptySessionState(): CraftSessionState {
    return {
        cart: [],
        chainChoices: {},
    };
}

export function sanitizeCart(raw: unknown): CraftCartLine[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const out: CraftCartLine[] = [];
    for (const row of raw) {
        if (!row || typeof row !== 'object') {
            continue;
        }
        const r = row as Record<string, unknown>;
        const spellId = Number(r.spellId);
        const itemId = Number(r.itemId);
        const qty = Number(r.qty);
        if (!Number.isInteger(spellId) || spellId <= 0 || !Number.isInteger(itemId) || itemId <= 0) {
            continue;
        }
        if (!Number.isInteger(qty) || qty <= 0) {
            continue;
        }
        const characterName = String(r.characterName || '').trim();
        if (!characterName) {
            continue;
        }
        out.push({
            spellId,
            itemId,
            itemName: String(r.itemName || `Item ${itemId}`),
            itemCount: Math.max(1, Number(r.itemCount) || 1),
            profession: String(r.profession || ''),
            characterName,
            characterClass: String(r.characterClass || ''),
            qty: Math.min(999, qty),
        });
    }
    return out;
}

export function sanitizeChainChoices(raw: unknown): Record<string, CraftChainChoice> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
    }
    const out: Record<string, CraftChainChoice> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (value === 'craft' || value === 'buy') {
            out[key] = value;
        }
    }
    return out;
}

export function sanitizeShoppingMeta(raw: unknown): CraftShoppingMeta | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const obj = raw as Record<string, unknown>;
    const generatedAt = typeof obj.generatedAt === 'string' ? obj.generatedAt : '';
    if (!generatedAt) {
        return undefined;
    }
    const scanSnapshots: CraftShoppingMeta['scanSnapshots'] = {};
    if (obj.scanSnapshots && typeof obj.scanSnapshots === 'object') {
        for (const [k, v] of Object.entries(obj.scanSnapshots as Record<string, unknown>)) {
            const n = Number(v);
            if (Number.isFinite(n) && n >= 0) {
                scanSnapshots[k as CraftHouseKind | 'sell'] = n;
            }
        }
    }
    return {
        generatedAt,
        scanSnapshots,
        stale: !!obj.stale,
    };
}

export function cartLineKey(line: Pick<CraftCartLine, 'spellId' | 'characterName'>): string {
    return `${line.spellId}::${line.characterName.toLowerCase()}`;
}

export function upsertCartLine(cart: CraftCartLine[], line: CraftCartLine): CraftCartLine[] {
    const key = cartLineKey(line);
    const next = cart.slice();
    const idx = next.findIndex(row => cartLineKey(row) === key);
    if (idx >= 0) {
        next[idx] = {...next[idx], qty: Math.min(999, next[idx].qty + line.qty)};
        return next;
    }
    next.push({...line});
    return next;
}

export function setCartLineQty(cart: CraftCartLine[], spellId: number, characterName: string, qty: number): CraftCartLine[] {
    const key = `${spellId}::${characterName.toLowerCase()}`;
    if (qty <= 0) {
        return cart.filter(row => cartLineKey(row) !== key);
    }
    return cart.map(row => cartLineKey(row) === key ? {...row, qty: Math.min(999, qty)} : row);
}

export function removeCartLine(cart: CraftCartLine[], spellId: number, characterName: string): CraftCartLine[] {
    const key = `${spellId}::${characterName.toLowerCase()}`;
    return cart.filter(row => cartLineKey(row) !== key);
}
