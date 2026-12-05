/**
 * Goblin Craft (Forever) user settings + house/ruleset context resolution.
 * Local-only types/helpers — no network.
 */

import Realms from './Realms';
import * as Types from './Types';
import {getDefaultNeutralFlipSettings} from './Settings';

export type CraftHouseKind = 'normal' | 'neutral';
export type CraftProfitTarget = 'gross' | 'afterFees';
export type CraftNormalFaction = 'alliance' | 'horde';

export type CraftUserSettings = {
    /** Empty string = follow the currently selected Forever realm's ruleset. */
    ruleset: string;
    buyNormal: boolean;
    buyNeutral: boolean;
    sellHouse: CraftHouseKind;
    normalFaction: CraftNormalFaction;
    profitTarget: CraftProfitTarget;
    /** Profession IDs the user has hidden. Unknown/new professions stay visible. */
    hiddenProfessionIds: number[];
    /** Character names (lowercase) ignored for craft opportunities. */
    ignoredCharacters: string[];
};

export type CraftResolvedContext = {
    ruleset: string;
    rulesetLabel: string;
    rulesetFollowsRealm: boolean;
    normalFaction: CraftNormalFaction;
    normalRealm: Types.Realm | undefined;
    neutralRealm: Types.Realm | undefined;
    buyRealms: Array<{kind: CraftHouseKind; realm: Types.Realm; cutPct: number}>;
    sellRealm: Types.Realm | undefined;
    sellKind: CraftHouseKind;
    sellCutPct: number;
    profitTarget: CraftProfitTarget;
    buyNormal: boolean;
    buyNeutral: boolean;
};

export const RULESET_LABELS: Record<string, string> = {
    pve: 'PvE',
    pvp: 'PvP',
    rp: 'Roleplay',
    rppvp: 'Roleplay PvP',
    hardcore: 'Hardcore',
};

export const FACTION_LABELS: Record<CraftNormalFaction | 'neutral', string> = {
    alliance: 'Alliance',
    horde: 'Horde',
    neutral: 'Blackwater (Neutral)',
};

const RULESET_ORDER = ['pve', 'pvp', 'rp', 'rppvp', 'hardcore'];

export function getDefaultCraftSettings(): CraftUserSettings {
    return {
        ruleset: '',
        buyNormal: true,
        buyNeutral: true,
        sellHouse: 'normal',
        normalFaction: 'alliance',
        profitTarget: 'afterFees',
        hiddenProfessionIds: [],
        ignoredCharacters: [],
    };
}

function asNormalFaction(value: unknown): CraftNormalFaction | undefined {
    if (value === 'alliance' || value === 'horde') {
        return value;
    }
    return undefined;
}

function asHouseKind(value: unknown): CraftHouseKind | undefined {
    if (value === 'normal' || value === 'neutral') {
        return value;
    }
    return undefined;
}

function asProfitTarget(value: unknown): CraftProfitTarget | undefined {
    if (value === 'gross' || value === 'afterFees') {
        return value;
    }
    return undefined;
}

function asIntArray(value: unknown): number[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const out: number[] = [];
    const seen = new Set<number>();
    for (const item of value) {
        const n = typeof item === 'number' ? item : parseInt(String(item), 10);
        if (!Number.isInteger(n) || seen.has(n)) {
            continue;
        }
        seen.add(n);
        out.push(n);
    }
    return out;
}

function asStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        const s = String(item ?? '').trim().toLowerCase();
        if (!s || seen.has(s)) {
            continue;
        }
        seen.add(s);
        out.push(s);
    }
    return out;
}

/**
 * Sanitize persisted craft settings. Always returns a complete object.
 */
export function sanitizeCraftSettings(raw: unknown): CraftUserSettings {
    const def = getDefaultCraftSettings();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return def;
    }
    const obj = raw as Record<string, unknown>;
    let buyNormal = typeof obj.buyNormal === 'boolean' ? obj.buyNormal : def.buyNormal;
    let buyNeutral = typeof obj.buyNeutral === 'boolean' ? obj.buyNeutral : def.buyNeutral;
    if (!buyNormal && !buyNeutral) {
        buyNormal = true;
    }
    const rulesetRaw = typeof obj.ruleset === 'string' ? obj.ruleset.trim().toLowerCase() : '';
    const ruleset = rulesetRaw && RULESET_LABELS[rulesetRaw] ? rulesetRaw : '';
    return {
        ruleset,
        buyNormal,
        buyNeutral,
        sellHouse: asHouseKind(obj.sellHouse) ?? def.sellHouse,
        normalFaction: asNormalFaction(obj.normalFaction) ?? def.normalFaction,
        profitTarget: asProfitTarget(obj.profitTarget) ?? def.profitTarget,
        hiddenProfessionIds: asIntArray(obj.hiddenProfessionIds),
        ignoredCharacters: asStringArray(obj.ignoredCharacters),
    };
}

export function getForeverRulesetOptions(): Array<{value: string; label: string; upcoming?: boolean}> {
    const connected = Realms.getRegionConnectedRealms('usf');
    const byKey = new Map<string, {upcoming: boolean}>();
    for (const cr of connected) {
        const key = cr.canonical.ruleset;
        if (!key) {
            continue;
        }
        const prev = byKey.get(key);
        const upcoming = !!cr.canonical.upcoming;
        if (!prev) {
            byKey.set(key, {upcoming});
        } else if (!upcoming) {
            prev.upcoming = false;
        }
    }
    const keys = Array.from(byKey.keys()).sort((a, b) => {
        const ia = RULESET_ORDER.indexOf(a);
        const ib = RULESET_ORDER.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return keys.map(value => {
        const meta = byKey.get(value)!;
        const base = RULESET_LABELS[value] ?? value.toUpperCase();
        return {
            value,
            label: meta.upcoming ? `${base} (not yet released)` : base,
            upcoming: meta.upcoming,
        };
    });
}

/**
 * Active Forever ruleset from the realm selector, falling back to first active ruleset.
 */
export function getCurrentForeverRuleset(): string {
    const cur = Realms.getCurrentRealm();
    if (cur && cur.product === Types.Product.Forever && cur.ruleset && !cur.upcoming) {
        return cur.ruleset;
    }
    const first = getForeverRulesetOptions().find(opt => !opt.upcoming);
    return first?.value ?? 'pve';
}

export function inferNormalFactionFromRealm(realm?: Types.Realm): CraftNormalFaction | undefined {
    if (!realm || realm.product !== Types.Product.Forever) {
        return undefined;
    }
    if (realm.faction === Types.FactionSlug.Alliance || realm.faction === Types.FactionSlug.Horde) {
        return realm.faction;
    }
    return undefined;
}

function houseCutPct(kind: CraftHouseKind): number {
    const nf = getDefaultNeutralFlipSettings();
    return kind === 'neutral' ? nf.neutralCutPct : nf.normalCutPct;
}

/**
 * Resolve Craft buy/sell houses against Forever scan realm entries for the chosen ruleset.
 */
export function resolveCraftContext(settings: CraftUserSettings): CraftResolvedContext {
    const follows = !settings.ruleset;
    const ruleset = follows ? getCurrentForeverRuleset() : settings.ruleset;
    const rulesetLabel = RULESET_LABELS[ruleset] ?? ruleset.toUpperCase();
    const normalFaction = settings.normalFaction;
    const normalRealm = Realms.getForeverHouseForRuleset(ruleset, normalFaction);
    const neutralRealm = Realms.getForeverHouseForRuleset(ruleset, Types.FactionSlug.Neutral);

    const buyRealms: CraftResolvedContext['buyRealms'] = [];
    if (settings.buyNormal && normalRealm) {
        buyRealms.push({kind: 'normal', realm: normalRealm, cutPct: houseCutPct('normal')});
    }
    if (settings.buyNeutral && neutralRealm) {
        buyRealms.push({kind: 'neutral', realm: neutralRealm, cutPct: houseCutPct('neutral')});
    }

    const sellKind = settings.sellHouse;
    const sellRealm = sellKind === 'neutral' ? neutralRealm : normalRealm;

    return {
        ruleset,
        rulesetLabel,
        rulesetFollowsRealm: follows,
        normalFaction,
        normalRealm,
        neutralRealm,
        buyRealms,
        sellRealm,
        sellKind,
        sellCutPct: houseCutPct(sellKind),
        profitTarget: settings.profitTarget,
        buyNormal: settings.buyNormal,
        buyNeutral: settings.buyNeutral,
    };
}

export function formatHouseLabel(kind: CraftHouseKind, normalFaction: CraftNormalFaction): string {
    if (kind === 'neutral') {
        return FACTION_LABELS.neutral;
    }
    return `${FACTION_LABELS[normalFaction]} (faction)`;
}

export function isCharacterEnabled(settings: CraftUserSettings, characterName: string): boolean {
    return !settings.ignoredCharacters.includes(characterName.trim().toLowerCase());
}

export function isProfessionVisible(settings: CraftUserSettings, professionId: number): boolean {
    return !settings.hiddenProfessionIds.includes(professionId);
}
