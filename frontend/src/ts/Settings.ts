import * as Types from "./Types";

export type ScanModeSetting = 'all' | 'current' | 'unscanned' | 'stale' | 'manual';
export type AutoScanMode = 'off' | 'notify' | 'scan';
export type AutoScanSentinels = 'current' | 'all' | 'rulesets';
export type ForeverRulesetSlug = 'pve' | 'pvp' | 'rp' | 'rppvp';

export const AUTO_SCAN_INTERVALS = [5, 10, 15, 30, 60] as const;
export const AUTO_SCAN_MIN_PROBE_SEC = 15;
export const AUTO_SCAN_MAX_PROBE_SEC = 3600;
export const AUTO_SCAN_DEFAULT_PROBE_SEC = 60;
export const AUTO_SCAN_DEFAULT_LEAD_MIN = 2;
export const AUTO_SCAN_DEFAULT_MAX_WINDOW_MIN = 10;
export const AUTO_SCAN_DEFAULT_NOTIFY_VOLUME = 70;

export const FOREVER_RULESET_DEFS: ReadonlyArray<{slug: ForeverRulesetSlug | 'hardcore'; label: string; upcoming?: boolean}> = [
    {slug: 'pve', label: 'PvE'},
    {slug: 'pvp', label: 'PvP'},
    {slug: 'rp', label: 'RP'},
    {slug: 'rppvp', label: 'RP PvP'},
    {slug: 'hardcore', label: 'Hardcore', upcoming: true},
];
export const ACTIVE_FOREVER_RULESET_SLUGS: readonly ForeverRulesetSlug[] = ['pve', 'pvp', 'rp', 'rppvp'];

export type AutoScanSettings = {
    mode?: AutoScanMode;
    intervalMin?: number;
    sentinels?: AutoScanSentinels;
    rulesets?: ForeverRulesetSlug[];
    expectedMinute?: number | null;
    leadMinutes?: number;
    probeIntervalSec?: number;
    maxWindowMin?: number;
    notifyBrowser?: boolean;
    notifySound?: boolean;
    notifyVolume?: number;
};

export type ResolvedAutoScanSettings = {
    mode: AutoScanMode;
    intervalMin: number;
    sentinels: AutoScanSentinels;
    rulesets: ForeverRulesetSlug[];
    expectedMinute: number | null;
    leadMinutes: number;
    probeIntervalSec: number;
    maxWindowMin: number;
    notifyBrowser: boolean;
    notifySound: boolean;
    notifyVolume: number;
};

export function getDefaultAutoScanSettings(): ResolvedAutoScanSettings {
    return {
        mode: 'notify',
        intervalMin: 15,
        sentinels: 'current',
        rulesets: [...ACTIVE_FOREVER_RULESET_SLUGS],
        expectedMinute: null,
        leadMinutes: AUTO_SCAN_DEFAULT_LEAD_MIN,
        probeIntervalSec: AUTO_SCAN_DEFAULT_PROBE_SEC,
        maxWindowMin: AUTO_SCAN_DEFAULT_MAX_WINDOW_MIN,
        notifyBrowser: true,
        notifySound: true,
        notifyVolume: AUTO_SCAN_DEFAULT_NOTIFY_VOLUME,
    };
}

function sanitizeRulesetList(raw: unknown): ForeverRulesetSlug[] | undefined {
    if (!Array.isArray(raw)) {
        return undefined;
    }
    const seen = new Set<ForeverRulesetSlug>();
    const out: ForeverRulesetSlug[] = [];
    for (const item of raw) {
        const s = String(item ?? '').trim().toLowerCase() as ForeverRulesetSlug;
        if ((ACTIVE_FOREVER_RULESET_SLUGS as readonly string[]).includes(s) && !seen.has(s)) {
            seen.add(s);
            out.push(s);
        }
    }
    return out;
}

export function resolveAutoScanSettings(
    raw?: AutoScanSettings,
    product?: Types.Product,
): ResolvedAutoScanSettings {
    const def = getDefaultAutoScanSettings();
    if (!raw) {
        return def;
    }
    const isForeverProd = product === Types.Product.Forever;
    const sentinels: AutoScanSentinels =
        raw.sentinels === 'current' || raw.sentinels === 'all'
            ? raw.sentinels
            : (raw.sentinels === 'rulesets' && (isForeverProd || product === undefined) ? 'rulesets' : def.sentinels);

    let expectedMinute: number | null = def.expectedMinute;
    if (raw.expectedMinute === null) {
        expectedMinute = null;
    } else if (typeof raw.expectedMinute === 'number' && Number.isInteger(raw.expectedMinute) && raw.expectedMinute >= 0 && raw.expectedMinute <= 59) {
        expectedMinute = raw.expectedMinute;
    }

    const leadMinutes = typeof raw.leadMinutes === 'number' && Number.isInteger(raw.leadMinutes)
        ? Math.max(0, Math.min(30, raw.leadMinutes))
        : def.leadMinutes;

    const probeIntervalSec = typeof raw.probeIntervalSec === 'number' && Number.isInteger(raw.probeIntervalSec)
        ? Math.max(AUTO_SCAN_MIN_PROBE_SEC, Math.min(AUTO_SCAN_MAX_PROBE_SEC, raw.probeIntervalSec))
        : def.probeIntervalSec;

    const maxWindowMin = typeof raw.maxWindowMin === 'number' && Number.isInteger(raw.maxWindowMin)
        ? Math.max(1, Math.min(30, raw.maxWindowMin))
        : def.maxWindowMin;

    const rulesets = sanitizeRulesetList(raw.rulesets) ?? def.rulesets;
    const notifyBrowser = typeof raw.notifyBrowser === 'boolean' ? raw.notifyBrowser : def.notifyBrowser;
    const notifySound = typeof raw.notifySound === 'boolean' ? raw.notifySound : def.notifySound;
    const notifyVolume = typeof raw.notifyVolume === 'number' && Number.isFinite(raw.notifyVolume)
        ? Math.max(0, Math.min(100, Math.round(raw.notifyVolume)))
        : def.notifyVolume;

    return {
        mode: (raw.mode === 'off' || raw.mode === 'notify' || raw.mode === 'scan') ? raw.mode : def.mode,
        intervalMin: (typeof raw.intervalMin === 'number' && (AUTO_SCAN_INTERVALS as readonly number[]).includes(raw.intervalMin))
            ? raw.intervalMin
            : def.intervalMin,
        sentinels,
        rulesets,
        expectedMinute,
        leadMinutes,
        probeIntervalSec,
        maxWindowMin,
        notifyBrowser,
        notifySound,
        notifyVolume,
    };
}

export type DealsFilterSettings = {
    levelMin?: string;
    levelMax?: string;
    medianMin?: string;
    medianMax?: string;
    rarityFrom?: number;
    rarityTo?: number;
    includeFavorites?: boolean;
};

export type ResolvedDealsFilterSettings = Required<DealsFilterSettings>;

export function getDefaultDealsSettings(product: Types.Product): ResolvedDealsFilterSettings {
    return {
        levelMin: '',
        levelMax: '',
        medianMin: product === Types.Product.Forever ? '5' : '150',
        medianMax: '',
        rarityFrom: 0,
        rarityTo: 5,
        includeFavorites: false,
    };
}

export type FlipHouseSide = 'alliance' | 'horde' | 'neutral';

export type NeutralFlipSettings = {
    enabled?: boolean;
    buySide?: FlipHouseSide;
    sellSide?: FlipHouseSide;
    normalCutPct?: number;
    neutralCutPct?: number;
    minProfitGold?: string;
    minMarginPct?: string;
    levelMin?: string;
    levelMax?: string;
    medianMin?: string;
    medianMax?: string;
    rarityFrom?: number;
    rarityTo?: number;
    usePersonalList?: boolean;
    personalItems?: string[];
    includeFavorites?: boolean;
};

export type ResolvedNeutralFlipSettings = Required<NeutralFlipSettings>;

export function getDefaultNeutralFlipSettings(): ResolvedNeutralFlipSettings {
    return {
        enabled: false,
        buySide: 'alliance',
        sellSide: 'neutral',
        normalCutPct: 5,
        neutralCutPct: 15,
        minProfitGold: '1',
        minMarginPct: '10',
        levelMin: '',
        levelMax: '',
        medianMin: '',
        medianMax: '',
        rarityFrom: 0,
        rarityTo: 5,
        usePersonalList: false,
        personalItems: [],
        includeFavorites: false,
    };
}

function sanitizeFlipHouseSide(value: unknown): FlipHouseSide | undefined {
    if (value === 'alliance' || value === 'horde' || value === 'neutral') {
        return value;
    }
    return undefined;
}

function sanitizeFlipCutPct(value: unknown): number | undefined {
    const num = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
    if (Number.isFinite(num) && num >= 0 && num <= 50) {
        return Math.round(num * 100) / 100;
    }
    return undefined;
}

function sanitizePersonalFlipItems(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw)) {
        return undefined;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
        const clean = String(item ?? '').trim();
        if (!clean) {
            continue;
        }
        const key = clean.toLowerCase();
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push(clean);
        if (out.length >= 500) {
            break;
        }
    }
    return out;
}

export function resolveNeutralFlipSettings(raw?: NeutralFlipSettings): ResolvedNeutralFlipSettings {
    const def = getDefaultNeutralFlipSettings();
    if (!raw) {
        return def;
    }
    const buySide = sanitizeFlipHouseSide(raw.buySide) ?? def.buySide;
    let sellSide = sanitizeFlipHouseSide(raw.sellSide) ?? def.sellSide;
    if (sellSide === buySide) {
        sellSide = buySide === 'neutral' ? 'alliance' : 'neutral';
    }
    const rarityFrom = (typeof raw.rarityFrom === 'number' && Number.isInteger(raw.rarityFrom) && raw.rarityFrom >= 0 && raw.rarityFrom <= 5)
        ? raw.rarityFrom : def.rarityFrom;
    const rarityTo = (typeof raw.rarityTo === 'number' && Number.isInteger(raw.rarityTo) && raw.rarityTo >= 0 && raw.rarityTo <= 5)
        ? raw.rarityTo : def.rarityTo;
    return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : def.enabled,
        buySide,
        sellSide,
        normalCutPct: sanitizeFlipCutPct(raw.normalCutPct) ?? def.normalCutPct,
        neutralCutPct: sanitizeFlipCutPct(raw.neutralCutPct) ?? def.neutralCutPct,
        minProfitGold: typeof raw.minProfitGold === 'string' ? raw.minProfitGold : def.minProfitGold,
        minMarginPct: typeof raw.minMarginPct === 'string' ? raw.minMarginPct : def.minMarginPct,
        levelMin: typeof raw.levelMin === 'string' ? raw.levelMin : def.levelMin,
        levelMax: typeof raw.levelMax === 'string' ? raw.levelMax : def.levelMax,
        medianMin: typeof raw.medianMin === 'string' ? raw.medianMin : def.medianMin,
        medianMax: typeof raw.medianMax === 'string' ? raw.medianMax : def.medianMax,
        rarityFrom,
        rarityTo: Math.max(rarityFrom, rarityTo),
        usePersonalList: typeof raw.usePersonalList === 'boolean' ? raw.usePersonalList : def.usePersonalList,
        personalItems: sanitizePersonalFlipItems(raw.personalItems) ?? def.personalItems,
        includeFavorites: typeof raw.includeFavorites === 'boolean' ? raw.includeFavorites : def.includeFavorites,
    };
}

export type ProductSettings = {
    realmId?: number;
    favorites?: string[];
    categoryHash?: string;
    levelMin?: string;
    levelMax?: string;
    era?: string;
    vendorProfitMin?: string;
    dealsMode?: boolean;
    deals?: DealsFilterSettings;
    dealsCollapsed?: string[];
    neutralFlip?: NeutralFlipSettings;
    scanMode?: ScanModeSetting;
    scanManualRealms?: number[];
    scanCategories?: 'all' | string[];
    autoScan?: AutoScanSettings;
};

export type UserSettings = {
    version: 1;
    updatedAt: number;
    product?: Types.Product;
    locale?: string;
    // Global search filter preferences (shared across Retail & WoW Forever)
    arbitrageMode?: boolean;
    showRegionMedian?: boolean;
    transmogMode?: boolean;
    vendorFlip?: boolean;
    outOfStock?: boolean;
    rarityFrom?: number;
    rarityTo?: number;
    // Global sorting & detail layout
    categorySort?: Record<number, number>;
    otherRealmsSort?: number;
    detailSectionOrder?: string[];
    // Global scan preferences
    scanConcurrency?: number;
    scanHistory?: boolean;
    scanCommodities?: boolean;
    scanClean?: boolean;
    autoScanNotify?: boolean;
    // Per-client settings
    products: {
        mainline: ProductSettings;
        forever: ProductSettings;
    };
};

const STORAGE_KEY = 'goblin-settings';
const REMOTE_SAVE_DEBOUNCE_MS = 250;
const LOCAL_INPUT_DEBOUNCE_MS = 250;

let state: UserSettings = createEmptySettings();
let initialized = false;
let applyingHash = false;
let localSaveTimer: number | undefined;
let remoteSaveTimer: number | undefined;
let remoteDirty = false;

function createEmptySettings(): UserSettings {
    return {
        version: 1,
        updatedAt: 0,
        products: {
            mainline: {},
            forever: {},
        },
    };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeScanMode(value: unknown): ScanModeSetting | undefined {
    if (value === 'all' || value === 'current' || value === 'unscanned' || value === 'stale' || value === 'manual') {
        return value;
    }
    return undefined;
}

function sanitizeStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }
    return value.map(v => String(v)).filter(Boolean);
}

function sanitizeNumberArray(value: unknown): number[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }
    return value
        .map(v => (typeof v === 'number' ? v : parseInt(String(v), 10)))
        .filter(n => Number.isFinite(n) && n > 0);
}

function sanitizeDealsSettings(raw: unknown): DealsFilterSettings | undefined {
    if (!isPlainObject(raw)) {
        return undefined;
    }
    const out: DealsFilterSettings = {};
    if (typeof raw.levelMin === 'string') {
        out.levelMin = raw.levelMin;
    }
    if (typeof raw.levelMax === 'string') {
        out.levelMax = raw.levelMax;
    }
    if (typeof raw.medianMin === 'string') {
        out.medianMin = raw.medianMin;
    }
    if (typeof raw.medianMax === 'string') {
        out.medianMax = raw.medianMax;
    }
    if (typeof raw.rarityFrom === 'number' && Number.isInteger(raw.rarityFrom) && raw.rarityFrom >= 0 && raw.rarityFrom <= 5) {
        out.rarityFrom = raw.rarityFrom;
    }
    if (typeof raw.rarityTo === 'number' && Number.isInteger(raw.rarityTo) && raw.rarityTo >= 0 && raw.rarityTo <= 5) {
        out.rarityTo = raw.rarityTo;
    }
    if (typeof raw.includeFavorites === 'boolean') {
        out.includeFavorites = raw.includeFavorites;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeNeutralFlipSettings(raw: unknown): NeutralFlipSettings | undefined {
    if (!isPlainObject(raw)) {
        return undefined;
    }
    const out: NeutralFlipSettings = {};
    if (typeof raw.enabled === 'boolean') {
        out.enabled = raw.enabled;
    }
    const buySide = sanitizeFlipHouseSide(raw.buySide);
    if (buySide) {
        out.buySide = buySide;
    }
    const sellSide = sanitizeFlipHouseSide(raw.sellSide);
    if (sellSide) {
        out.sellSide = sellSide;
    }
    const normalCutPct = sanitizeFlipCutPct(raw.normalCutPct);
    if (normalCutPct !== undefined) {
        out.normalCutPct = normalCutPct;
    }
    const neutralCutPct = sanitizeFlipCutPct(raw.neutralCutPct);
    if (neutralCutPct !== undefined) {
        out.neutralCutPct = neutralCutPct;
    }
    if (typeof raw.minProfitGold === 'string') {
        out.minProfitGold = raw.minProfitGold;
    }
    if (typeof raw.minMarginPct === 'string') {
        out.minMarginPct = raw.minMarginPct;
    }
    if (typeof raw.levelMin === 'string') {
        out.levelMin = raw.levelMin;
    }
    if (typeof raw.levelMax === 'string') {
        out.levelMax = raw.levelMax;
    }
    if (typeof raw.medianMin === 'string') {
        out.medianMin = raw.medianMin;
    }
    if (typeof raw.medianMax === 'string') {
        out.medianMax = raw.medianMax;
    }
    if (typeof raw.rarityFrom === 'number' && Number.isInteger(raw.rarityFrom) && raw.rarityFrom >= 0 && raw.rarityFrom <= 5) {
        out.rarityFrom = raw.rarityFrom;
    }
    if (typeof raw.rarityTo === 'number' && Number.isInteger(raw.rarityTo) && raw.rarityTo >= 0 && raw.rarityTo <= 5) {
        out.rarityTo = raw.rarityTo;
    }
    if (typeof raw.usePersonalList === 'boolean') {
        out.usePersonalList = raw.usePersonalList;
    }
    const personalItems = sanitizePersonalFlipItems(raw.personalItems);
    if (personalItems !== undefined) {
        out.personalItems = personalItems;
    }
    if (typeof raw.includeFavorites === 'boolean') {
        out.includeFavorites = raw.includeFavorites;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeAutoScanSettings(raw: unknown): AutoScanSettings | undefined {
    if (!isPlainObject(raw)) {
        return undefined;
    }
    const out: AutoScanSettings = {};
    if (raw.mode === 'off' || raw.mode === 'notify' || raw.mode === 'scan') {
        out.mode = raw.mode;
    }
    const interval = typeof raw.intervalMin === 'number' ? raw.intervalMin : parseInt(String(raw.intervalMin ?? ''), 10);
    if ((AUTO_SCAN_INTERVALS as readonly number[]).includes(interval)) {
        out.intervalMin = interval;
    }
    if (raw.sentinels === 'current' || raw.sentinels === 'all' || raw.sentinels === 'rulesets') {
        out.sentinels = raw.sentinels;
    }
    const rulesets = sanitizeRulesetList(raw.rulesets);
    if (rulesets !== undefined) {
        out.rulesets = rulesets;
    }
    if ('expectedMinute' in raw) {
        if (raw.expectedMinute === null || raw.expectedMinute === '') {
            out.expectedMinute = null;
        } else {
            const parsed = typeof raw.expectedMinute === 'number'
                ? raw.expectedMinute
                : parseInt(String(raw.expectedMinute), 10);
            if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 59) {
                out.expectedMinute = parsed;
            }
        }
    }
    if (raw.leadMinutes !== undefined && raw.leadMinutes !== null && raw.leadMinutes !== '') {
        const parsed = typeof raw.leadMinutes === 'number'
            ? raw.leadMinutes
            : parseInt(String(raw.leadMinutes), 10);
        if (Number.isInteger(parsed)) {
            out.leadMinutes = Math.max(0, Math.min(30, parsed));
        }
    }
    if (raw.probeIntervalSec !== undefined && raw.probeIntervalSec !== null && raw.probeIntervalSec !== '') {
        const parsed = typeof raw.probeIntervalSec === 'number'
            ? raw.probeIntervalSec
            : parseInt(String(raw.probeIntervalSec), 10);
        if (Number.isInteger(parsed)) {
            out.probeIntervalSec = Math.max(AUTO_SCAN_MIN_PROBE_SEC, Math.min(AUTO_SCAN_MAX_PROBE_SEC, parsed));
        }
    }
    if (raw.maxWindowMin !== undefined && raw.maxWindowMin !== null && raw.maxWindowMin !== '') {
        const parsed = typeof raw.maxWindowMin === 'number'
            ? raw.maxWindowMin
            : parseInt(String(raw.maxWindowMin), 10);
        if (Number.isInteger(parsed)) {
            out.maxWindowMin = Math.max(1, Math.min(30, parsed));
        }
    }
    if (typeof raw.notifyBrowser === 'boolean') {
        out.notifyBrowser = raw.notifyBrowser;
    }
    if (typeof raw.notifySound === 'boolean') {
        out.notifySound = raw.notifySound;
    }
    if (raw.notifyVolume !== undefined && raw.notifyVolume !== null && raw.notifyVolume !== '') {
        const parsed = typeof raw.notifyVolume === 'number'
            ? raw.notifyVolume
            : parseInt(String(raw.notifyVolume), 10);
        if (Number.isFinite(parsed)) {
            out.notifyVolume = Math.max(0, Math.min(100, Math.round(parsed)));
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeProductSettings(raw: unknown): ProductSettings {
    if (!isPlainObject(raw)) {
        return {};
    }
    const out: ProductSettings = {};
    if (typeof raw.realmId === 'number' && Number.isFinite(raw.realmId) && raw.realmId > 0) {
        out.realmId = raw.realmId;
    }
    if (Array.isArray(raw.favorites)) {
        out.favorites = sanitizeStringArray(raw.favorites) ?? [];
    }
    if (typeof raw.categoryHash === 'string') {
        out.categoryHash = raw.categoryHash;
    }
    if (typeof raw.levelMin === 'string') {
        out.levelMin = raw.levelMin;
    }
    if (typeof raw.levelMax === 'string') {
        out.levelMax = raw.levelMax;
    }
    if (typeof raw.era === 'string') {
        out.era = raw.era;
    }
    if (typeof raw.vendorProfitMin === 'string') {
        out.vendorProfitMin = raw.vendorProfitMin;
    }
    if (typeof raw.dealsMode === 'boolean') {
        out.dealsMode = raw.dealsMode;
    }
    const deals = sanitizeDealsSettings(raw.deals);
    if (deals) {
        out.deals = deals;
    }
    if (Array.isArray(raw.dealsCollapsed)) {
        out.dealsCollapsed = sanitizeStringArray(raw.dealsCollapsed) ?? [];
    }
    const neutralFlip = sanitizeNeutralFlipSettings(raw.neutralFlip);
    if (neutralFlip) {
        out.neutralFlip = neutralFlip;
    }
    const scanMode = sanitizeScanMode(raw.scanMode);
    if (scanMode) {
        out.scanMode = scanMode;
    }
    if (Array.isArray(raw.scanManualRealms)) {
        out.scanManualRealms = sanitizeNumberArray(raw.scanManualRealms) ?? [];
    }
    if (raw.scanCategories === 'all') {
        out.scanCategories = 'all';
    } else if (Array.isArray(raw.scanCategories)) {
        out.scanCategories = raw.scanCategories.map(v => String(v));
    }
    const autoScan = sanitizeAutoScanSettings(raw.autoScan);
    if (autoScan) {
        out.autoScan = autoScan;
    }
    return out;
}

function sanitizeSettings(raw: unknown): UserSettings | null {
    if (!isPlainObject(raw)) {
        return null;
    }
    const out = createEmptySettings();
    if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0) {
        out.updatedAt = raw.updatedAt;
    }
    if (raw.product === Types.Product.Mainline || raw.product === Types.Product.Forever) {
        out.product = raw.product;
    }
    if (typeof raw.locale === 'string' && raw.locale) {
        out.locale = raw.locale;
    }
    if (typeof raw.arbitrageMode === 'boolean') {
        out.arbitrageMode = raw.arbitrageMode;
    }
    if (typeof raw.showRegionMedian === 'boolean') {
        out.showRegionMedian = raw.showRegionMedian;
    }
    if (typeof raw.transmogMode === 'boolean') {
        out.transmogMode = raw.transmogMode;
    }
    if (typeof raw.vendorFlip === 'boolean') {
        out.vendorFlip = raw.vendorFlip;
    }
    if (typeof raw.outOfStock === 'boolean') {
        out.outOfStock = raw.outOfStock;
    }
    if (typeof raw.rarityFrom === 'number' && Number.isInteger(raw.rarityFrom) && raw.rarityFrom >= 0 && raw.rarityFrom <= 5) {
        out.rarityFrom = raw.rarityFrom;
    }
    if (typeof raw.rarityTo === 'number' && Number.isInteger(raw.rarityTo) && raw.rarityTo >= 0 && raw.rarityTo <= 5) {
        out.rarityTo = raw.rarityTo;
    }
    if (isPlainObject(raw.categorySort)) {
        const sortMap: Record<number, number> = {};
        for (const [k, v] of Object.entries(raw.categorySort)) {
            const keyNum = parseInt(k, 10);
            const valNum = typeof v === 'number' ? v : parseInt(String(v), 10);
            if (Number.isFinite(keyNum) && Number.isFinite(valNum) && valNum !== 0) {
                sortMap[keyNum] = valNum;
            }
        }
        out.categorySort = sortMap;
    }
    if (typeof raw.otherRealmsSort === 'number' && Number.isFinite(raw.otherRealmsSort) && raw.otherRealmsSort !== 0) {
        out.otherRealmsSort = raw.otherRealmsSort;
    }
    if (Array.isArray(raw.detailSectionOrder)) {
        out.detailSectionOrder = sanitizeStringArray(raw.detailSectionOrder);
    }
    if (typeof raw.scanConcurrency === 'number' && Number.isInteger(raw.scanConcurrency) && raw.scanConcurrency >= 1 && raw.scanConcurrency <= 12) {
        out.scanConcurrency = raw.scanConcurrency;
    }
    if (typeof raw.scanHistory === 'boolean') {
        out.scanHistory = raw.scanHistory;
    }
    if (typeof raw.scanCommodities === 'boolean') {
        out.scanCommodities = raw.scanCommodities;
    }
    if (typeof raw.scanClean === 'boolean') {
        out.scanClean = raw.scanClean;
    }
    if (typeof raw.autoScanNotify === 'boolean') {
        out.autoScanNotify = raw.autoScanNotify;
    }
    if (isPlainObject(raw.products)) {
        out.products.mainline = sanitizeProductSettings(raw.products.mainline);
        out.products.forever = sanitizeProductSettings(raw.products.forever);
    }
    return out;
}

function hasAnyValues(s: UserSettings): boolean {
    if (s.updatedAt > 0) {
        return true;
    }
    const {version: _v, updatedAt: _u, products, ...rest} = s;
    if (Object.values(rest).some(v => v !== undefined)) {
        return true;
    }
    return Object.keys(products.mainline).length > 0 || Object.keys(products.forever).length > 0;
}

function readLegacyLocalStorage(): UserSettings {
    const out = createEmptySettings();
    try {
        const prod = localStorage.getItem('product');
        if (prod === Types.Product.Mainline || prod === Types.Product.Forever) {
            out.product = prod;
        }
        const locale = localStorage.getItem('locale');
        if (locale) {
            out.locale = locale;
        }
        if (localStorage.getItem('show-region-median')) {
            out.showRegionMedian = true;
        }
        const catSortRaw = localStorage.getItem('category-sort');
        if (catSortRaw) {
            const parsed = JSON.parse(catSortRaw);
            if (isPlainObject(parsed)) {
                const sortMap: Record<number, number> = {};
                for (const [k, v] of Object.entries(parsed)) {
                    const keyNum = parseInt(k, 10);
                    const valNum = typeof v === 'number' ? v : parseInt(String(v), 10);
                    if (Number.isFinite(keyNum) && Number.isFinite(valNum) && valNum !== 0) {
                        sortMap[keyNum] = valNum;
                    }
                }
                if (Object.keys(sortMap).length > 0) {
                    out.categorySort = sortMap;
                }
            }
        }
        const otherSortRaw = parseInt(localStorage.getItem('other-realms-sort') || '', 10);
        if (Number.isFinite(otherSortRaw) && otherSortRaw !== 0) {
            out.otherRealmsSort = otherSortRaw;
        }
        const sectionOrderRaw = localStorage.getItem('detail-section-order');
        if (sectionOrderRaw) {
            const parts = sectionOrderRaw.split(',').filter(Boolean);
            if (parts.length) {
                out.detailSectionOrder = parts;
            }
        }

        const realmMainline = parseInt(localStorage.getItem('realm-mainline') || localStorage.getItem('realm') || '0', 10);
        if (realmMainline > 0) {
            out.products.mainline.realmId = realmMainline;
        }
        const realmForever = parseInt(localStorage.getItem('realm-forever') || '0', 10);
        if (realmForever > 0) {
            out.products.forever.realmId = realmForever;
        }

        const favMainline = localStorage.getItem('favorites');
        if (favMainline) {
            out.products.mainline.favorites = favMainline.split(',').filter(Boolean);
        }
        const favForever = localStorage.getItem('favorites-forever');
        if (favForever) {
            out.products.forever.favorites = favForever.split(',').filter(Boolean);
        }

        for (const [prodKey, storageKey] of [
            [Types.Product.Mainline, 'scan-categories'],
            [Types.Product.Forever, 'scan-categories-forever'],
        ] as const) {
            const raw = localStorage.getItem(storageKey);
            if (raw === 'all') {
                out.products[prodKey].scanCategories = 'all';
            } else if (raw) {
                try {
                    const parsed = JSON.parse(raw);
                    if (Array.isArray(parsed)) {
                        out.products[prodKey].scanCategories = parsed.map(v => String(v));
                    }
                } catch {
                    // Ignore malformed legacy entry
                }
            }
        }
    } catch {
        // Ignore storage errors
    }
    return out;
}

function mergeProductSettings(primary: ProductSettings, secondary: ProductSettings): ProductSettings {
    const merged: ProductSettings = {
        ...secondary,
        ...primary,
    };
    if (primary.autoScan || secondary.autoScan) {
        merged.autoScan = {
            ...secondary.autoScan,
            ...primary.autoScan,
        };
    }
    if (primary.neutralFlip || secondary.neutralFlip) {
        merged.neutralFlip = {
            ...secondary.neutralFlip,
            ...primary.neutralFlip,
        };
    }
    return merged;
}

function mergeSettings(primary: UserSettings, secondary: UserSettings): UserSettings {
    return {
        ...secondary,
        ...primary,
        version: 1,
        updatedAt: Math.max(primary.updatedAt || 0, secondary.updatedAt || 0),
        products: {
            mainline: mergeProductSettings(primary.products.mainline, secondary.products.mainline),
            forever: mergeProductSettings(primary.products.forever, secondary.products.forever),
        },
    };
}

function writeLocalStorage(snapshot: UserSettings) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
        // Mirror legacy keys so existing modules/bookmarks stay consistent
        if (snapshot.product) {
            localStorage.setItem('product', snapshot.product);
        }
        if (snapshot.locale) {
            localStorage.setItem('locale', snapshot.locale);
        }
        if (snapshot.showRegionMedian) {
            localStorage.setItem('show-region-median', '1');
        } else if (snapshot.showRegionMedian === false) {
            localStorage.removeItem('show-region-median');
        }
        if (snapshot.categorySort) {
            localStorage.setItem('category-sort', JSON.stringify(snapshot.categorySort));
        }
        if (snapshot.otherRealmsSort) {
            localStorage.setItem('other-realms-sort', String(snapshot.otherRealmsSort));
        }
        if (snapshot.detailSectionOrder?.length) {
            localStorage.setItem('detail-section-order', snapshot.detailSectionOrder.join(','));
        }
        if (snapshot.products.mainline.realmId) {
            localStorage.setItem('realm-mainline', String(snapshot.products.mainline.realmId));
            localStorage.setItem('realm', String(snapshot.products.mainline.realmId));
        }
        if (snapshot.products.forever.realmId) {
            localStorage.setItem('realm-forever', String(snapshot.products.forever.realmId));
        }
        if (snapshot.products.mainline.favorites !== undefined) {
            if (snapshot.products.mainline.favorites.length) {
                localStorage.setItem('favorites', snapshot.products.mainline.favorites.join(','));
            } else {
                localStorage.removeItem('favorites');
            }
        }
        if (snapshot.products.forever.favorites !== undefined) {
            if (snapshot.products.forever.favorites.length) {
                localStorage.setItem('favorites-forever', snapshot.products.forever.favorites.join(','));
            } else {
                localStorage.removeItem('favorites-forever');
            }
        }
        if (snapshot.products.mainline.scanCategories !== undefined) {
            localStorage.setItem(
                'scan-categories',
                snapshot.products.mainline.scanCategories === 'all'
                    ? 'all'
                    : JSON.stringify(snapshot.products.mainline.scanCategories)
            );
        }
        if (snapshot.products.forever.scanCategories !== undefined) {
            localStorage.setItem(
                'scan-categories-forever',
                snapshot.products.forever.scanCategories === 'all'
                    ? 'all'
                    : JSON.stringify(snapshot.products.forever.scanCategories)
            );
        }
    } catch {
        // Ignore storage quota/privacy errors
    }
}

function sendRemoteSave(keepalive = false): Promise<void> {
    if (!remoteDirty) {
        return Promise.resolve();
    }
    remoteDirty = false;
    const body = JSON.stringify(state);
    return fetch('/api/settings', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body,
        keepalive,
    }).then(() => undefined).catch(() => {
        // Backend unreachable; localStorage still holds the latest state.
    });
}

function scheduleRemoteSave() {
    remoteDirty = true;
    if (remoteSaveTimer !== undefined) {
        window.clearTimeout(remoteSaveTimer);
    }
    remoteSaveTimer = window.setTimeout(() => {
        remoteSaveTimer = undefined;
        sendRemoteSave(false);
    }, REMOTE_SAVE_DEBOUNCE_MS);
}

function scheduleLocalSave(debounceLocal: boolean) {
    if (!debounceLocal) {
        if (localSaveTimer !== undefined) {
            window.clearTimeout(localSaveTimer);
            localSaveTimer = undefined;
        }
        writeLocalStorage(state);
        return;
    }
    if (localSaveTimer !== undefined) {
        window.clearTimeout(localSaveTimer);
    }
    localSaveTimer = window.setTimeout(() => {
        localSaveTimer = undefined;
        writeLocalStorage(state);
    }, LOCAL_INPUT_DEBOUNCE_MS);
}

function flushPending(keepalive = false): Promise<void> {
    if (localSaveTimer !== undefined) {
        window.clearTimeout(localSaveTimer);
        localSaveTimer = undefined;
        writeLocalStorage(state);
    }
    if (remoteSaveTimer !== undefined) {
        window.clearTimeout(remoteSaveTimer);
        remoteSaveTimer = undefined;
    }
    return sendRemoteSave(keepalive);
}

const Settings = {
    async init(): Promise<void> {
        if (initialized) {
            return;
        }
        initialized = true;

        let localStored: UserSettings | null = null;
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                localStored = sanitizeSettings(JSON.parse(raw));
            }
        } catch {
            // Ignore corrupt localStorage
        }
        const legacy = readLegacyLocalStorage();
        const localCombined = localStored ? mergeSettings(localStored, legacy) : legacy;

        let remote: UserSettings | null = null;
        try {
            const response = await fetch('/api/settings', {cache: 'no-store'});
            if (response.ok) {
                const parsed = sanitizeSettings(await response.json());
                if (parsed && hasAnyValues(parsed)) {
                    remote = parsed;
                }
            }
        } catch {
            // Offline or backend without /api/settings; localStorage still works.
        }

        let shouldSyncRemote = false;
        if (remote && localStored) {
            if ((remote.updatedAt || 0) >= (localStored.updatedAt || 0)) {
                state = mergeSettings(remote, localCombined);
            } else {
                state = mergeSettings(localCombined, remote);
                shouldSyncRemote = true;
            }
        } else if (remote) {
            state = mergeSettings(remote, legacy);
        } else if (hasAnyValues(localCombined)) {
            state = localCombined;
            if (!state.updatedAt) {
                state.updatedAt = Date.now();
            }
            shouldSyncRemote = true;
        } else {
            state = createEmptySettings();
        }

        if (hasAnyValues(state)) {
            writeLocalStorage(state);
        }
        if (shouldSyncRemote) {
            scheduleRemoteSave();
        }

        window.addEventListener('pagehide', () => flushPending(true));
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                flushPending(true);
            }
        });
    },

    get(): Readonly<UserSettings> {
        return state;
    },

    getProduct(product: Types.Product): Readonly<ProductSettings> {
        return state.products[product];
    },

    update(
        patch: Partial<Omit<UserSettings, 'version' | 'updatedAt' | 'products'>>,
        options?: {debounceLocal?: boolean},
    ) {
        state = {
            ...state,
            ...patch,
            version: 1,
            updatedAt: Date.now(),
        };
        scheduleLocalSave(!!options?.debounceLocal);
        scheduleRemoteSave();
    },

    updateProduct(
        product: Types.Product,
        patch: Partial<ProductSettings>,
        options?: {debounceLocal?: boolean},
    ) {
        state = {
            ...state,
            version: 1,
            updatedAt: Date.now(),
            products: {
                ...state.products,
                [product]: {
                    ...state.products[product],
                    ...patch,
                },
            },
        };
        scheduleLocalSave(!!options?.debounceLocal);
        scheduleRemoteSave();
    },

    flush() {
        void flushPending(false);
    },

    flushAsync(): Promise<void> {
        return flushPending(false);
    },

    setApplyingHash(value: boolean) {
        applyingHash = value;
    },

    isApplyingHash(): boolean {
        return applyingHash;
    },
};

export default Settings;
