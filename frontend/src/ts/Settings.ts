import * as Types from "./Types";

export type ScanModeSetting = 'all' | 'current' | 'unscanned' | 'stale' | 'manual';
export type AutoScanMode = 'off' | 'notify' | 'scan';
export type AutoScanSentinels = 'current' | 'all';

export const AUTO_SCAN_INTERVALS = [5, 10, 15, 30, 60] as const;

export type AutoScanSettings = {
    mode?: AutoScanMode;
    intervalMin?: number;
    sentinels?: AutoScanSentinels;
};

export type ResolvedAutoScanSettings = {
    mode: AutoScanMode;
    intervalMin: number;
    sentinels: AutoScanSentinels;
};

export function getDefaultAutoScanSettings(): ResolvedAutoScanSettings {
    return {
        mode: 'notify',
        intervalMin: 15,
        sentinels: 'current',
    };
}

export function resolveAutoScanSettings(raw?: AutoScanSettings): ResolvedAutoScanSettings {
    const def = getDefaultAutoScanSettings();
    if (!raw) {
        return def;
    }
    return {
        mode: (raw.mode === 'off' || raw.mode === 'notify' || raw.mode === 'scan') ? raw.mode : def.mode,
        intervalMin: (typeof raw.intervalMin === 'number' && (AUTO_SCAN_INTERVALS as readonly number[]).includes(raw.intervalMin))
            ? raw.intervalMin
            : def.intervalMin,
        sentinels: (raw.sentinels === 'current' || raw.sentinels === 'all') ? raw.sentinels : def.sentinels,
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

export type ProductSettings = {
    realmId?: number;
    favorites?: string[];
    categoryHash?: string;
    levelMin?: string;
    levelMax?: string;
    era?: string;
    vendorProfitMin?: string;
    deals?: DealsFilterSettings;
    dealsCollapsed?: string[];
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
    if (raw.sentinels === 'current' || raw.sentinels === 'all') {
        out.sentinels = raw.sentinels;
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
    const deals = sanitizeDealsSettings(raw.deals);
    if (deals) {
        out.deals = deals;
    }
    if (Array.isArray(raw.dealsCollapsed)) {
        out.dealsCollapsed = sanitizeStringArray(raw.dealsCollapsed) ?? [];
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
