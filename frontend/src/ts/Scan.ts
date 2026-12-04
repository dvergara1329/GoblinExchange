import {
    createElement as ce,
    createText as ct,
    emptyElement as ee,
    querySelector as qs
} from "./utils";
import {MS_HOUR, MS_MINUTE, MS_SEC} from "./constants";

import Auctions from "./Auctions";
import Categories from "./Categories";
import Realms from "./Realms";
import ScanState, {AutoScanPendingUpdate, AutoScanStatus, ClearProgress, FINISHED_PHASES, ScanCoverage, ScanProgress, ScanStatus} from "./ScanState";
import Search from "./Search";
import Settings, {
    ACTIVE_FOREVER_RULESET_SLUGS,
    AUTO_SCAN_DEFAULT_LEAD_MIN,
    AUTO_SCAN_DEFAULT_MAX_WINDOW_MIN,
    AUTO_SCAN_INTERVALS,
    AUTO_SCAN_MAX_PROBE_SEC,
    AUTO_SCAN_MIN_PROBE_SEC,
    AutoScanMode,
    AutoScanSentinels,
    FOREVER_RULESET_DEFS,
    ForeverRulesetSlug,
    getDefaultAutoScanSettings,
    ResolvedAutoScanSettings,
    resolveAutoScanSettings,
} from "./Settings";
import * as Types from "./Types";

const COMMODITY_REALM_ID = 0x7F00;
const THREAD_OPTIONS = [1, 2, 3, 4, 5, 6, 8, 12];
const DEFAULT_THREADS = 6;
const STALE_AFTER = MS_HOUR;
const POLL_ACTIVE = 1750;
const POLL_IDLE_OPEN = 10 * MS_SEC;
const POLL_IDLE_AUTO = 15 * MS_SEC;
const POLL_HIDDEN_BUSY = 5 * MS_SEC;
const POLL_HIDDEN_AUTO = 15 * MS_SEC;
const POLL_ERROR_RETRY = 10 * MS_SEC;
const ELAPSED_TICK_MS = 1000;
const ETA_EMA_ALPHA = 0.28;
const LAST_NOTIFIED_STORAGE_KEY = 'goblin-last-notified-update';

type ScanCategoryDef = {
    classId: number;
    slug: string;
    name: string;
};

const FALLBACK_CATEGORIES_MAINLINE: ScanCategoryDef[] = [
    {classId: 17, slug: 'pets', name: 'Battle Pets'},
    {classId: 4, slug: 'armor', name: 'Armor'},
    {classId: 2, slug: 'weapons', name: 'Weapons'},
    {classId: 20, slug: 'housing', name: 'Housing / Decor'},
    {classId: 7, slug: 'tradegoods', name: 'Trade Goods'},
    {classId: 0, slug: 'consumables', name: 'Consumables'},
    {classId: 3, slug: 'gems', name: 'Gems'},
    {classId: 9, slug: 'recipes', name: 'Recipes'},
    {classId: 1, slug: 'containers', name: 'Containers'},
    {classId: 8, slug: 'enhancements', name: 'Item Enhancements'},
    {classId: 19, slug: 'profession', name: 'Profession'},
    {classId: 16, slug: 'glyphs', name: 'Glyphs'},
    {classId: 12, slug: 'quest', name: 'Quest'},
    {classId: 15, slug: 'miscellaneous', name: 'Miscellaneous'},
];

const FALLBACK_CATEGORIES_FOREVER: ScanCategoryDef[] = [
    {classId: 2, slug: 'weapons', name: 'Weapons'},
    {classId: 4, slug: 'armor', name: 'Armor'},
    {classId: 1, slug: 'containers', name: 'Containers'},
    {classId: 11, slug: 'quiver', name: 'Quiver'},
    {classId: 6, slug: 'projectile', name: 'Projectile'},
    {classId: 0, slug: 'consumables', name: 'Consumables'},
    {classId: 7, slug: 'tradegoods', name: 'Trade Goods'},
    {classId: 9, slug: 'recipes', name: 'Recipes'},
    {classId: 12, slug: 'quest', name: 'Quest'},
    {classId: 15, slug: 'miscellaneous', name: 'Miscellaneous'},
];

const SLUG_BY_CLASS: Record<number, string> = {};
const FALLBACK_NAME_BY_SLUG: Record<string, string> = {};
[...FALLBACK_CATEGORIES_MAINLINE, ...FALLBACK_CATEGORIES_FOREVER].forEach(cat => {
    SLUG_BY_CLASS[cat.classId] = cat.slug;
    if (!FALLBACK_NAME_BY_SLUG[cat.slug]) {
        FALLBACK_NAME_BY_SLUG[cat.slug] = cat.name;
    }
});

function activeProduct(): Types.Product {
    return Realms.getCurrentProduct();
}

function isForever(): boolean {
    return activeProduct() === Types.Product.Forever;
}

function activeRegion(): Types.Region {
    return isForever() ? 'usf' : 'us';
}

function hasRegionalCommodities(): boolean {
    return Auctions.hasRegionalCommodities(activeRegion());
}

function classIdToSlug(classId: number): string {
    return SLUG_BY_CLASS[classId] ?? String(classId);
}

function getAvailableCategories(): ScanCategoryDef[] {
    const live = Categories.getTopLevelCategories();
    if (!live.length) {
        return isForever() ? FALLBACK_CATEGORIES_FOREVER : FALLBACK_CATEGORIES_MAINLINE;
    }

    return live.map(cat => ({
        classId: cat.classId,
        slug: classIdToSlug(cat.classId),
        name: cat.name,
    }));
}

type Mode = 'all'|'current'|'unscanned'|'stale'|'manual';
type PanelTab = 'manual'|'auto';

const AUTO_MODES: {mode: AutoScanMode, label: string}[] = [
    {mode: 'off', label: 'Off (do not check automatically)'},
    {mode: 'notify', label: 'Notify only when new data is available'},
    {mode: 'scan', label: 'Notify and scan automatically'},
];

const MODES: {mode: Mode, label: () => string}[] = [
    {mode: 'all', label: () => {
        if (isForever()) {
            const active = activeConnectedRealms().length;
            const total = connectedRealms().length;
            return total > active
                ? `All active houses (${active}; skips Hardcore)`
                : `All houses (${total})`;
        }
        return `All realms (${connectedRealms().length})`;
    }},
    {mode: 'current', label: () => {
        const realm = Realms.getCurrentRealm();
        if (isForever()) {
            return realm ? `Current house only (${realm.name})` : 'Current house only (select a house above)';
        }
        return realm ? `Current realm only (${realm.name})` : 'Current realm only (select a realm in the top-left)';
    }},
    {mode: 'unscanned', label: () => 'Never scanned only'},
    {mode: 'stale', label: () => 'Never scanned or older than 1 hour'},
    {mode: 'manual', label: () => 'Manual selection'},
];

type ModuleVars = {
    status: ScanStatus|undefined;
    wasRunning: boolean;
    wasClearing: boolean;
    clearStarting: boolean;
    lastHandledClearFinishedAt: number|null;
    tab: PanelTab;
    mode: Mode;
    autoScan: ResolvedAutoScanSettings;
    probingRegions: Set<string>;
    hasInitialPoll: boolean;
    lastNotifiedUpdateKey: Record<string, string>;
    lastNotifiedAutoScanAt: number;
    autoNotifyTestFeedback: string;
    selected: Set<number>;
    commodities: boolean;
    history: boolean;
    clean: boolean;
    categoriesAll: boolean;
    categoriesTouched: boolean;
    selectedCategories: Set<string>;
    categoriesSignature: string;
    categoryChecks: Map<string, HTMLInputElement>;
    concurrency: number;
    concurrencyCustom: boolean;
    filter: string;
    built: boolean;
    pollTimer: number|undefined;
    elapsedTimer: number|undefined;
    pollInFlight: boolean;
    pollQueued: boolean;
    pollNextDelayMs: number|null;
    pollConsecutiveErrors: number;
    pollError: string;
    lastPollOkAt: number|null;
    watchTooltipVisible: boolean;
    etaScanStartedAt: number|null;
    etaLastDone: number;
    etaSmoothedMs: number|null;
    etaAnchorAt: number;
    resultMessage: string;
    error: string;
    rows: Map<number, {row: HTMLElement, checkbox: HTMLInputElement, time: HTMLElement, search: string}>;
    refs: {
        title: HTMLElement,
        lastRun: HTMLElement,
        tabManualBtn: HTMLButtonElement,
        tabAutoBtn: HTMLButtonElement,
        tabAutoDot: HTMLElement,
        tabManual: HTMLElement,
        tabAuto: HTMLElement,
        modeLabels: Map<Mode, HTMLElement>,
        manualBox: HTMLElement,
        realmList: HTMLElement,
        categoryList: HTMLElement,
        categoriesHint: HTMLElement,
        lastCategoriesText: HTMLElement,
        catOnlyPets: HTMLElement,
        commoditiesLabel: HTMLElement,
        foreverCommoditiesNote: HTMLElement,
        missingDataNotice: HTMLElement,
        clean: HTMLInputElement,
        cleanWarning: HTMLElement,
        summary: HTMLElement,
        start: HTMLButtonElement,
        clear: HTMLButtonElement,
        cancel: HTMLButtonElement,
        bar: HTMLElement,
        barFill: HTMLElement,
        spinner: HTMLElement,
        progressRow: HTMLElement,
        progressText: HTMLElement,
        progressMeta: HTMLElement,
        resultText: HTMLElement,
        errorText: HTMLElement,
        history: HTMLInputElement,
        commodities: HTMLInputElement,
        filter: HTMLInputElement,
        selectCurrent: HTMLElement,
        threads: HTMLSelectElement,
        threadsLabel: HTMLElement,
        barRow: HTMLElement,
        note: HTMLElement,
        autoModeInputs: Map<AutoScanMode, HTMLInputElement>,
        autoInterval: HTMLSelectElement,
        autoExpectedMinute: HTMLInputElement,
        autoLeadMinutes: HTMLInputElement,
        autoMaxWindowMin: HTMLInputElement,
        autoProbeMin: HTMLInputElement,
        autoProbeSec: HTMLInputElement,
        autoWindowHint: HTMLElement,
        autoValidationMsg: HTMLElement,
        autoSentinelInputs: Map<AutoScanSentinels, HTMLInputElement>,
        autoSentinelCurrentText: HTMLElement,
        autoSentinelAllText: HTMLElement,
        autoRulesetsOptionWrap: HTMLElement,
        autoRulesetChecks: Map<ForeverRulesetSlug, HTMLInputElement>,
        autoRulesetsHint: HTMLElement,
        autoNotifyPermBadge: HTMLElement,
        autoNotifyPermBtn: HTMLButtonElement,
        autoNotifyPermHelp: HTMLElement,
        autoNotifyCheck: HTMLInputElement,
        autoNotifySoundCheck: HTMLInputElement,
        autoNotifyVolume: HTMLInputElement,
        autoNotifyVolumeValue: HTMLElement,
        autoNotifyTestBtn: HTMLButtonElement,
        autoNotifyFeedback: HTMLElement,
        autoEnvOverride: HTMLElement,
        autoStatusLine: HTMLElement,
        autoErrorLine: HTMLElement,
        autoPendingBox: HTMLElement,
        autoPendingText: HTMLElement,
        autoScanNowBtn: HTMLButtonElement,
        autoProbeBtn: HTMLButtonElement,
    }|undefined;
};

const my: ModuleVars = {
    status: undefined,
    wasRunning: false,
    wasClearing: false,
    clearStarting: false,
    lastHandledClearFinishedAt: null,
    tab: 'manual',
    mode: 'all',
    autoScan: getDefaultAutoScanSettings(),
    probingRegions: new Set(),
    hasInitialPoll: false,
    lastNotifiedUpdateKey: loadNotifiedUpdates(),
    lastNotifiedAutoScanAt: 0,
    autoNotifyTestFeedback: '',
    selected: new Set(),
    commodities: false,
    history: false,
    clean: false,
    categoriesAll: true,
    categoriesTouched: false,
    selectedCategories: new Set(),
    categoriesSignature: '',
    categoryChecks: new Map(),
    concurrency: DEFAULT_THREADS,
    concurrencyCustom: false,
    filter: '',
    built: false,
    pollTimer: undefined,
    elapsedTimer: undefined,
    pollInFlight: false,
    pollQueued: false,
    pollNextDelayMs: null,
    pollConsecutiveErrors: 0,
    pollError: '',
    lastPollOkAt: null,
    watchTooltipVisible: false,
    etaScanStartedAt: null,
    etaLastDone: 0,
    etaSmoothedMs: null,
    etaAnchorAt: 0,
    resultMessage: '',
    error: '',
    rows: new Map(),
    refs: undefined,
};

const connectedRealms = () => Realms.getRegionConnectedRealms(activeRegion());
const activeConnectedRealms = () => connectedRealms().filter(cr => !cr.canonical.upcoming);

function unitSingular(): string {
    return isForever() ? 'house' : 'realm';
}

function unitPlural(): string {
    return isForever() ? 'houses' : 'realms';
}

function formatBytes(bytes: number): string {
    const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
    if (safe < 1024) {
        return `${Math.round(safe)} B`;
    }
    if (safe < 1024 * 1024) {
        return `${(safe / 1024).toFixed(1)} KB`;
    }
    if (safe < 1024 * 1024 * 1024) {
        return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
    }

    return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(ms: number, roundApprox = false): string {
    let totalSec = Math.max(0, Math.round(ms / MS_SEC));
    if (roundApprox && totalSec >= 60) {
        totalSec = Math.max(5, Math.round(totalSec / 5) * 5);
    }
    if (totalSec < 60) {
        return `${totalSec}s`;
    }
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    if (hours > 0) {
        return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }

    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function formatClearDuration(ms: number): string {
    const safe = Math.max(0, ms);
    if (safe < 10 * MS_SEC) {
        return `${(Math.max(100, safe) / MS_SEC).toFixed(1)}s`;
    }

    return formatDuration(safe);
}

let audioCtx: AudioContext|null = null;

function getAudioContext(): AudioContext|null {
    if (typeof window === 'undefined') {
        return null;
    }
    const Ctor = window.AudioContext || (window as unknown as {webkitAudioContext?: typeof AudioContext}).webkitAudioContext;
    if (!Ctor) {
        return null;
    }
    if (!audioCtx) {
        try {
            audioCtx = new Ctor();
        } catch {
            return null;
        }
    }

    return audioCtx;
}

function unlockAudioContext() {
    const ctx = getAudioContext();
    if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
    }
}

function playNotificationBeep(volumePercent: number): boolean {
    const clamped = Math.max(0, Math.min(100, Number.isFinite(volumePercent) ? volumePercent : 0));
    if (clamped <= 0) {
        return false;
    }
    const ctx = getAudioContext();
    if (!ctx) {
        return false;
    }
    try {
        if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }
        const now = ctx.currentTime;
        const peakGain = (clamped / 100) * 0.35;
        const playTone = (freq: number, startOffset: number, duration: number) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + startOffset);
            gain.gain.setValueAtTime(0.0001, now + startOffset);
            gain.gain.linearRampToValueAtTime(peakGain, now + startOffset + 0.012);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + startOffset);
            osc.stop(now + startOffset + duration + 0.02);
        };
        playTone(880, 0, 0.12);
        playTone(1174.66, 0.13, 0.19);
        return true;
    } catch {
        return false;
    }
}

function loadNotifiedUpdates(): Record<string, string> {
    if (typeof localStorage === 'undefined') {
        return {};
    }
    try {
        const raw = localStorage.getItem(LAST_NOTIFIED_STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const out: Record<string, string> = {};
                for (const [k, v] of Object.entries(parsed)) {
                    if (typeof v === 'string' && v) {
                        out[k] = v;
                    }
                }
                return out;
            }
        }
    } catch {
        // Ignore storage restrictions.
    }

    return {};
}

function saveNotifiedUpdates(map: Record<string, string>) {
    if (typeof localStorage === 'undefined') {
        return;
    }
    try {
        localStorage.setItem(LAST_NOTIFIED_STORAGE_KEY, JSON.stringify(map));
    } catch {
        // Ignore storage restrictions.
    }
}

function getPendingUpdateKey(pending: AutoScanPendingUpdate): string {
    const houses = [...pending.houses].sort((a, b) => a - b).join(',');
    return pending.snapshot
        ? `${pending.region}|snap:${pending.snapshot}|h:${houses}`
        : `${pending.region}|at:${pending.at}|h:${houses}`;
}

type NotifPermState = 'granted'|'denied'|'default'|'unsupported';

function getNotificationPermissionState(): NotifPermState {
    if (typeof window === 'undefined' || !('Notification' in window)) {
        return 'unsupported';
    }
    const perm = Notification.permission;
    if (perm === 'granted' || perm === 'denied') {
        return perm;
    }

    return 'default';
}

function fireNativeNotification(title: string, body: string, tag?: string): boolean {
    if (getNotificationPermissionState() !== 'granted') {
        return false;
    }
    try {
        const notif = new Notification(title, {
            body,
            icon: 'images/favicon/favicon-32x32.png',
            tag,
            silent: false,
        });
        notif.onclick = () => {
            try {
                window.focus();
            } catch {
                // Ignore focus restrictions.
            }
            try {
                notif.close();
            } catch {
                // Ignore close errors.
            }
        };
        return true;
    } catch {
        return false;
    }
}

function realmLabelById(id: number|null|undefined, regionOverride?: string): string {
    if (!id) {
        return '';
    }
    if (id === COMMODITY_REALM_ID) {
        return 'Commodities (US)';
    }
    const realm = Realms.getRealm(id);
    if (realm) {
        const cr = Realms.getConnectedRealm(realm);
        if (cr) {
            return Realms.getConnectedRealmNames(cr).name;
        }
        return realm.name;
    }
    const targetRegion: Types.Region = regionOverride === 'usf'
        ? 'usf'
        : (regionOverride === 'us' ? 'us' : activeRegion());
    const list = Realms.getRegionConnectedRealms(targetRegion);
    const cr = list.find(item => item.id === id);
    if (!cr) {
        return `${targetRegion === 'usf' ? 'house' : 'realm'} #${id}`;
    }

    return Realms.getConnectedRealmNames(cr).name;
}

function resetEta() {
    my.etaScanStartedAt = null;
    my.etaLastDone = 0;
    my.etaSmoothedMs = null;
    my.etaAnchorAt = 0;
}

function updateSmoothedEta(scan: ScanProgress|null|undefined) {
    if (!scan || !isRunning() || scan.phase !== 'realms' || !scan.total) {
        if (!scan || !isRunning() || scan.phase === 'starting' || scan.phase === 'deals') {
            resetEta();
        }

        return;
    }

    if (my.etaScanStartedAt !== scan.startedAt) {
        my.etaScanStartedAt = scan.startedAt;
        my.etaLastDone = 0;
        my.etaSmoothedMs = null;
        my.etaAnchorAt = 0;
    }

    const minSamples = scan.total <= 3 ? 1 : 2;
    if (scan.done < minSamples || scan.done >= scan.total) {
        if (scan.done >= scan.total) {
            my.etaSmoothedMs = null;
        }

        return;
    }

    if (scan.done === my.etaLastDone && my.etaSmoothedMs !== null) {
        return;
    }

    const now = Date.now();
    const remaining = Math.max(0, scan.total - scan.done);
    const elapsedRealmsMs = Math.max(500, now - (scan.realmsStartedAt || scan.startedAt));
    const wallPerRealm = elapsedRealmsMs / scan.done;
    const conc = Math.max(1, scan.concurrency || my.concurrency || 1);
    const avgPerRealm = scan.avgRealmMs ? (scan.avgRealmMs / conc) : wallPerRealm;
    const blendedRateMs = scan.done < 5
        ? (0.5 * wallPerRealm + 0.5 * avgPerRealm)
        : (0.75 * wallPerRealm + 0.25 * avgPerRealm);
    const rawEtaMs = Math.max(MS_SEC, remaining * blendedRateMs);

    if (my.etaSmoothedMs === null) {
        my.etaSmoothedMs = rawEtaMs;
    } else {
        const projectedPrev = Math.max(MS_SEC, my.etaSmoothedMs - Math.max(0, now - my.etaAnchorAt));
        my.etaSmoothedMs = projectedPrev * (1 - ETA_EMA_ALPHA) + rawEtaMs * ETA_EMA_ALPHA;
    }
    my.etaAnchorAt = now;
    my.etaLastDone = scan.done;
}

function getDisplayedEtaMs(scan: ScanProgress|null|undefined): number|null {
    if (!scan || !isRunning() || scan.phase !== 'realms' || my.etaSmoothedMs === null || scan.done >= scan.total) {
        return null;
    }
    const drifted = my.etaSmoothedMs - Math.max(0, Date.now() - my.etaAnchorAt);

    return Math.max(MS_SEC, drifted);
}

function loadScanSettings(product: Types.Product) {
    const s = Settings.get();
    const ps = Settings.getProduct(product);
    my.history = s.scanHistory ?? false;
    my.commodities = s.scanCommodities ?? false;
    my.clean = s.scanClean ?? false;
    if (s.scanConcurrency != null && THREAD_OPTIONS.includes(s.scanConcurrency)) {
        my.concurrency = s.scanConcurrency;
        my.concurrencyCustom = true;
    }
    my.mode = ps.scanMode ?? 'all';
    my.selected = new Set(ps.scanManualRealms ?? []);
    my.autoScan = resolveAutoScanSettings(ps.autoScan, product);
}

async function persistAutoScan(patch: Partial<ResolvedAutoScanSettings>) {
    const product = activeProduct();
    my.autoScan = resolveAutoScanSettings({...my.autoScan, ...patch}, product);
    Settings.updateProduct(product, {
        autoScan: {
            mode: my.autoScan.mode,
            intervalMin: my.autoScan.intervalMin,
            sentinels: my.autoScan.sentinels,
            rulesets: [...my.autoScan.rulesets],
            expectedMinute: my.autoScan.expectedMinute,
            leadMinutes: my.autoScan.leadMinutes,
            probeIntervalSec: my.autoScan.probeIntervalSec,
            maxWindowMin: my.autoScan.maxWindowMin,
            notifyBrowser: my.autoScan.notifyBrowser,
            notifySound: my.autoScan.notifySound,
            notifyVolume: my.autoScan.notifyVolume,
        },
    });
    const regionCode = activeRegion();
    const existingAuto = my.status?.autoByRegion?.[regionCode];
    if (existingAuto && !(existingAuto.envOverrideMinutes && existingAuto.envOverrideMinutes > 0)) {
        existingAuto.mode = my.autoScan.mode;
        existingAuto.intervalMin = my.autoScan.intervalMin;
        existingAuto.sentinels = my.autoScan.sentinels;
        existingAuto.rulesets = [...my.autoScan.rulesets];
        existingAuto.expectedMinute = my.autoScan.expectedMinute;
        existingAuto.leadMinutes = my.autoScan.leadMinutes;
        existingAuto.probeIntervalSec = my.autoScan.probeIntervalSec;
        existingAuto.maxWindowMin = my.autoScan.maxWindowMin;
    }
    renderPanel();
    renderWatchIndicator();
    try {
        await Settings.flushAsync();
    } catch {
        // Ignore transient network errors; next poll will reconcile.
    }
    await poll();
}

function saveManualRealms() {
    Settings.updateProduct(activeProduct(), {
        scanManualRealms: [...my.selected],
    });
}

function loadStoredCategories(available: ScanCategoryDef[]) {
    const validSlugs = new Set(available.map(c => c.slug));
    const stored = Settings.getProduct(activeProduct()).scanCategories ?? 'all';
    if (stored === 'all') {
        my.categoriesAll = true;
        my.selectedCategories = new Set(validSlugs);
        return;
    }
    const kept = stored.map(v => String(v)).filter(slug => validSlugs.has(slug));
    my.selectedCategories = new Set(kept);
    my.categoriesAll = kept.length === validSlugs.size && validSlugs.size > 0;
}

function saveStoredCategories(available: ScanCategoryDef[]) {
    my.categoriesTouched = true;
    my.categoriesAll = available.length > 0 && available.every(c => my.selectedCategories.has(c.slug));
    Settings.updateProduct(activeProduct(), {
        scanCategories: my.categoriesAll ? 'all' : [...my.selectedCategories],
    });
}

function getCategoryPayload(): 'all'|string[] {
    const available = getAvailableCategories();
    if (available.length > 0 && available.every(c => my.selectedCategories.has(c.slug))) {
        return 'all';
    }

    return available.filter(c => my.selectedCategories.has(c.slug)).map(c => c.slug);
}

function formatCategoryList(spec: 'all'|string[]|null|undefined): string {
    if (!spec) {
        return '';
    }
    if (spec === 'all') {
        return 'all categories';
    }
    if (!spec.length) {
        return '';
    }
    const nameBySlug = new Map<string, string>();
    getAvailableCategories().forEach(c => nameBySlug.set(c.slug, c.name));

    return spec.map(slug => nameBySlug.get(slug) ?? FALLBACK_NAME_BY_SLUG[slug] ?? slug).join(', ');
}

function syncCategoryList() {
    const refs = my.refs;
    if (!refs) {
        return;
    }
    const available = getAvailableCategories();
    const signature = activeProduct() + '|' + available.map(c => `${c.slug}:${c.name}`).join('|');
    if (signature === my.categoriesSignature) {
        return;
    }
    my.categoriesSignature = signature;

    if (!my.categoriesTouched) {
        loadStoredCategories(available);
    } else if (my.categoriesAll) {
        my.selectedCategories = new Set(available.map(c => c.slug));
    }

    ee(refs.categoryList);
    my.categoryChecks.clear();

    available.forEach(cat => {
        const input = ce('input', {type: 'checkbox'});
        input.checked = my.selectedCategories.has(cat.slug);
        input.addEventListener('change', () => {
            if (input.checked) {
                my.selectedCategories.add(cat.slug);
            } else {
                my.selectedCategories.delete(cat.slug);
            }
            saveStoredCategories(getAvailableCategories());
            renderPanel();
        });
        const label = ce('label', {className: 'scan-category', title: cat.name}, input);
        label.appendChild(ce('span', {}, ct(cat.name)));
        refs.categoryList.appendChild(label);
        my.categoryChecks.set(cat.slug, input);
    });
}

function rebuildRealmList() {
    const refs = my.refs;
    if (!refs) {
        return;
    }
    ee(refs.realmList);
    my.rows.clear();
    const savedManual = new Set(Settings.getProduct(activeProduct()).scanManualRealms ?? []);
    const validIds = new Set<number>();

    connectedRealms().forEach(cr => {
        validIds.add(cr.id);
        const {name: crName, names} = Realms.getConnectedRealmNames(cr);
        const checkbox = ce('input', {type: 'checkbox'});
        checkbox.checked = savedManual.has(cr.id);
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) {
                my.selected.add(cr.id);
            } else {
                my.selected.delete(cr.id);
            }
            saveManualRealms();
            renderPanel();
        });
        const time = ce('span', {className: 'scan-realm-time'});
        const nameEle = ce('span', {className: 'scan-realm-name'}, ct(crName));
        if (names.length > 1) {
            nameEle.appendChild(ce('small', {}, ct(' + ' + names.slice(1).join(', '))));
        }
        nameEle.title = names.join(', ');
        const row = ce('label', {className: 'scan-realm'}, checkbox);
        row.appendChild(nameEle);
        row.appendChild(time);
        refs.realmList.appendChild(row);
        my.rows.set(cr.id, {row, checkbox, time, search: names.join(' ').toLocaleLowerCase()});
    });

    my.selected = new Set([...savedManual].filter(id => validIds.has(id)));
}

const getButton = () => qs('.main .search-bar button.scan') as HTMLButtonElement|null;
const getPanel = () => qs('.main .scan-panel') as HTMLElement|null;
const getStrip = () => qs('.main .scan-strip') as HTMLElement|null;
const getWatchPill = () => qs('.main .search-bar .watch-status-pill') as HTMLButtonElement|null;

function isPanelOpen(): boolean {
    const panel = getPanel();

    return !!panel && panel.style.display !== 'none';
}

const localDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
});

const localShortFormatter = new Intl.DateTimeFormat(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
});

const localTimeFormatter = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
});

const localExactTimeFormatter = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
});

function formatLocalDateTime(timestamp: number): string {
    return localDateTimeFormatter.format(new Date(timestamp));
}

function formatLocalShort(timestamp: number): string {
    return localShortFormatter.format(new Date(timestamp));
}

function formatLocalTime(timestamp: number): string {
    return localTimeFormatter.format(new Date(timestamp));
}

function formatLocalExactTime(timestamp: number): string {
    return localExactTimeFormatter.format(new Date(timestamp));
}

function padTwo(n: number): string {
    return String(((n % 60) + 60) % 60).padStart(2, '0');
}

function formatProbeStepLabel(totalSec: number): string {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins > 0 && secs > 0) {
        return `${mins}m ${secs}s`;
    }
    if (mins > 0) {
        return `${mins} min`;
    }
    return `${secs}s`;
}

function ago(timestamp: number): string {
    const delta = Math.max(0, Date.now() - timestamp);
    if (delta < MS_MINUTE) {
        return 'less than 1 min ago';
    }
    if (delta < 2 * MS_HOUR) {
        return `${Math.round(delta / MS_MINUTE)} min ago`;
    }
    if (delta < 48 * MS_HOUR) {
        return `${Math.round(delta / MS_HOUR)}h ago`;
    }

    return `${Math.round(delta / (24 * MS_HOUR))} days ago`;
}

function coverage(): ScanCoverage|undefined {
    const region = activeRegion();
    return my.status?.coverageByRegion?.[region] ?? (my.status?.region === region ? my.status?.coverage : undefined);
}

function autoStatus(): AutoScanStatus|undefined {
    const region = activeRegion();
    return my.status?.autoByRegion?.[region] ?? (my.status?.region === region ? my.status?.auto : undefined);
}

function getPendingUpdate(): AutoScanPendingUpdate|null {
    const pending = autoStatus()?.pendingUpdate;
    if (!pending || !Array.isArray(pending.houses) || pending.houses.length === 0) {
        return null;
    }
    if (pending.region !== activeRegion()) {
        return null;
    }

    return pending;
}

function describePendingHouses(pending: AutoScanPendingUpdate, regionOverride?: string): string {
    const region = regionOverride ?? pending.region;
    const names = pending.houses.slice(0, 2).map(id => realmLabelById(id, region)).filter(Boolean);
    if (names.length === 0) {
        const isF = region === 'usf';
        return `${pending.houses.length} ${pending.houses.length === 1 ? (isF ? 'house' : 'realm') : (isF ? 'houses' : 'realms')}`;
    }
    if (pending.houses.length > 2) {
        return `${names.join(', ')} +${pending.houses.length - 2}`;
    }

    return names.join(', ');
}

function isAutoActiveAnyRegion(): boolean {
    const byReg = my.status?.autoByRegion;
    if (byReg) {
        return Object.values(byReg).some(a => a && (a.mode !== 'off' || (a.minutes ?? 0) > 0));
    }
    const auto = my.status?.auto;
    if (auto) {
        return auto.mode !== 'off' || (auto.minutes ?? 0) > 0;
    }
    const retailCfg = resolveAutoScanSettings(Settings.getProduct(Types.Product.Mainline).autoScan, Types.Product.Mainline);
    const foreverCfg = resolveAutoScanSettings(Settings.getProduct(Types.Product.Forever).autoScan, Types.Product.Forever);
    return retailCfg.mode !== 'off' || foreverCfg.mode !== 'off';
}

async function startPendingScan() {
    const pending = getPendingUpdate();
    if (!pending || !pending.houses.length || isBusy() || !isProductBackendAvailable()) {
        return;
    }
    my.error = '';
    my.resultMessage = '';
    resetEta();
    try {
        await ScanState.start(
            pending.region,
            pending.houses,
            false,
            my.concurrency,
            my.history,
            getCategoryPayload(),
            false,
        );
    } catch (e) {
        my.error = e instanceof Error ? e.message : String(e);
    }
    await poll();
}

function maybeNotifyBrowser(status: ScanStatus, wasRunning: boolean) {
    const regions: Array<{region: 'us'|'usf'; product: Types.Product; label: string}> = [
        {region: 'us', product: Types.Product.Mainline, label: 'Retail'},
        {region: 'usf', product: Types.Product.Forever, label: 'WoW Forever'},
    ];

    for (const {region, product, label: productLabel} of regions) {
        const auto = status.autoByRegion?.[region] ?? (status.region === region ? status.auto : undefined);
        const pending = auto?.pendingUpdate;
        if (pending && pending.houses.length > 0) {
            const key = getPendingUpdateKey(pending);
            if (my.lastNotifiedUpdateKey[region] !== key) {
                my.lastNotifiedUpdateKey[region] = key;
                saveNotifiedUpdates(my.lastNotifiedUpdateKey);
                const cfg = resolveAutoScanSettings(Settings.getProduct(product).autoScan, product);
                const houseLabel = describePendingHouses(pending, region);
                if (cfg.notifyBrowser) {
                    fireNativeNotification(
                        `Goblin Exchange (${productLabel}) — New data`,
                        `Blizzard published new data for ${houseLabel}.`,
                        `goblin-update-${region}`,
                    );
                }
                if (cfg.notifySound && cfg.notifyVolume > 0) {
                    playNotificationBeep(cfg.notifyVolume);
                }
            }
        }
    }

    if (status.scan && status.scan.triggeredBy === 'auto' && !status.running) {
        const finishedAt = status.scan.finishedAt ?? 0;
        if (!my.hasInitialPoll && !wasRunning) {
            if (finishedAt) {
                my.lastNotifiedAutoScanAt = finishedAt;
            }
        } else if (finishedAt && my.lastNotifiedAutoScanAt !== finishedAt) {
            my.lastNotifiedAutoScanAt = finishedAt;
            const scanProduct = status.scan.region === 'usf' ? Types.Product.Forever : Types.Product.Mainline;
            const productLabel = scanProduct === Types.Product.Forever ? 'WoW Forever' : 'Retail';
            const cfg = resolveAutoScanSettings(Settings.getProduct(scanProduct).autoScan, scanProduct);
            if (cfg.notifyBrowser) {
                fireNativeNotification(
                    `Goblin Exchange (${productLabel}) — Auto scan`,
                    finalMessage(status.scan),
                    `goblin-autoscan-${status.scan.region || 'us'}`,
                );
            }
            if (cfg.notifySound && cfg.notifyVolume > 0) {
                playNotificationBeep(cfg.notifyVolume);
            }
        }
    }

    my.hasInitialPoll = true;
}

function isProductBackendAvailable(): boolean {
    const prodInfo = my.status?.products?.[activeProduct()];
    return prodInfo ? prodInfo.available : true;
}

function isRunning(): boolean {
    return !!my.status?.running;
}

function isClearing(): boolean {
    return my.clearStarting || !!my.status?.clearing;
}

function isBusy(): boolean {
    return isRunning() || isClearing();
}

/**
 * Connected realm IDs that the current selection mode would scan, or 'all'.
 */
function targetIds(): number[]|'all' {
    const cov = coverage();
    const all = connectedRealms();
    const active = activeConnectedRealms();
    switch (my.mode) {
        case 'all':
            return 'all';
        case 'current': {
            const realm = Realms.getCurrentRealm();

            return realm ? [realm.connectedId] : [];
        }
        case 'unscanned':
            return active.filter(cr => !cov?.realms[cr.id]).map(cr => cr.id);
        case 'stale':
            return active.filter(cr => {
                const at = cov?.realms[cr.id]?.at;

                return !at || Date.now() - at > STALE_AFTER;
            }).map(cr => cr.id);
        case 'manual':
            return [...my.selected].filter(id => all.some(cr => cr.id === id));
    }
}

function targetCount(): number {
    const ids = targetIds();

    return ids === 'all' ? activeConnectedRealms().length : ids.length;
}

function getClearTarget(): {realms: 'all'|number[]; commodities: boolean; savedRealms: number; hasCommodities: boolean} {
    const cov = coverage();
    const hasCommSaved = hasRegionalCommodities() && !!cov?.commodities;
    if (my.mode === 'all') {
        return {
            realms: 'all',
            commodities: hasRegionalCommodities(),
            savedRealms: cov?.scanned ?? 0,
            hasCommodities: hasCommSaved,
        };
    }
    const ids = targetIds();
    const selectedIds = Array.isArray(ids) ? ids : [];
    const savedIds = selectedIds.filter(id => !!cov?.realms[id]);

    return {
        realms: savedIds,
        commodities: hasRegionalCommodities() && my.commodities && hasCommSaved,
        savedRealms: savedIds.length,
        hasCommodities: hasRegionalCommodities() && my.commodities && hasCommSaved,
    };
}

function lastGlobalScanAt(cov: ScanCoverage|undefined): number|null {
    if (!cov) {
        return null;
    }
    if (cov.lastScanAt) {
        return cov.lastScanAt;
    }
    const fallback = Math.max(cov.newest || 0, cov.commodities?.at || 0);

    return fallback > 0 ? fallback : null;
}

function scanSummaryText(): string {
    const cov = coverage();
    if (!cov) {
        return '';
    }
    const clientTag = isForever() ? '[WoW Forever] ' : '';
    const lastAt = lastGlobalScanAt(cov);
    if (!cov.scanned && !cov.commodities) {
        return `${clientTag}No data yet: click Scan to scan ${unitPlural()}.`;
    }

    const lastCats = formatCategoryList(cov.lastCategories);
    const catsSuffix = lastCats && cov.lastCategories !== 'all' ? ` (last pass: ${lastCats})` : '';
    const lastPart = lastAt ? ` Last scan: ${formatLocalDateTime(lastAt)} (${ago(lastAt)})` : '';

    return `${clientTag}Scanned data: ${cov.scanned} of ${cov.total} ${unitPlural()}.${lastPart}${catsSuffix}.`;
}

function realmTimeInfo(id: number): {text: string; title: string} {
    const scan: ScanProgress|null|undefined = my.status?.scan;
    const live = scan && !FINISHED_PHASES.includes(scan.phase) ? scan.realms[id] : undefined;
    if (live) {
        switch (live.state) {
            case 'pending':
                return {text: 'queued', title: 'Pending scan'};
            case 'running':
                return live.step === 'processing'
                    ? {text: 'processing...', title: 'Processing downloaded auctions'}
                    : {text: 'downloading...', title: 'Downloading auctions from Battle.net'};
            case 'done':
                if (live.outcome === 'error') {
                    return {text: 'error', title: live.detail || 'Error during scan'};
                }
                break;
        }
    }
    const rec = coverage()?.realms[id];
    const realm = Realms.getRealm(id);
    if (!rec?.at) {
        if (realm?.upcoming) {
            return {text: 'not yet released', title: 'Hardcore does not have published auctions yet.'};
        }
        return {text: 'never scanned', title: `This ${unitSingular()} has no saved data yet.`};
    }
    const parts = [`Scanned: ${formatLocalDateTime(rec.at)}`];
    if (rec.snapshot) {
        parts.push(`Blizzard snapshot: ${formatLocalDateTime(rec.snapshot)}`);
    }

    return {
        text: `${formatLocalShort(rec.at)} (${ago(rec.at)})`,
        title: parts.join(' | '),
    };
}

function describeActiveScanStage(scan: ScanProgress): {
    pct: number;
    indeterminate: boolean;
    stageLine: string;
    metaLine: string;
    stripLine: string;
} {
    const elapsedMs = Math.max(0, Date.now() - scan.startedAt);
    const elapsedLabel = formatDuration(elapsedMs);
    const scanIsForever = scan.region === 'usf';
    const uSing = scanIsForever ? 'house' : 'realm';
    const uPlur = scanIsForever ? 'houses' : 'realms';

    if (scan.stage === 'cleaning' || (scan.phase === 'starting' && scan.cleanProgress)) {
        const cp = scan.cleanProgress;
        if (cp && cp.total > 0) {
            const pct = Math.min(100, Math.round(cp.done / cp.total * 100));
            const shown = Math.min(cp.total, cp.done + (cp.done < cp.total ? 1 : 0));
            const realmName = realmLabelById(cp.currentId);
            const realmPart = realmName ? ` (${realmName})` : '';
            const stageLine = cp.stage === 'updating-state'
                ? 'Updating global state before scanning...'
                : `Clearing old data: ${uSing} ${shown} of ${cp.total} (${pct}%)${realmPart}...`;
            const metaLine = `Files: ${cp.filesRemoved.toLocaleString()} · Freed: ${formatBytes(cp.bytesFreed)} · Elapsed: ${elapsedLabel}`;

            return {
                pct: cp.stage === 'updating-state' ? 100 : pct,
                indeterminate: cp.stage === 'updating-state',
                stageLine,
                metaLine,
                stripLine: `${stageLine} `,
            };
        }

        return {
            pct: 100,
            indeterminate: true,
            stageLine: scan.message || 'Clearing old data...',
            metaLine: `Elapsed: ${elapsedLabel}`,
            stripLine: 'Clearing old data... ',
        };
    }

    if (scan.phase === 'starting' || scan.stage === 'authenticating') {
        const stageLine = scan.stage === 'authenticating'
            ? 'Authenticating with Battle.net...'
            : (scan.message || 'Preparing scan...');

        return {
            pct: 100,
            indeterminate: true,
            stageLine,
            metaLine: `Elapsed: ${elapsedLabel}`,
            stripLine: `${stageLine} `,
        };
    }

    if (scan.phase === 'deals' || scan.stage === 'rebuilding') {
        const stageLine = 'Rebuilding region and deals index...';
        const metaLine = `${scanIsForever ? 'Houses' : 'Realms'} processed: ${scan.done}/${scan.total} · Elapsed: ${elapsedLabel}`;

        return {
            pct: 100,
            indeterminate: true,
            stageLine,
            metaLine,
            stripLine: `${stageLine} (${elapsedLabel}). `,
        };
    }

    const pct = scan.total ? Math.min(100, Math.round(scan.done / scan.total * 100)) : 0;
    const downloading: string[] = [];
    const processing: string[] = [];
    for (const id of scan.current || []) {
        const state = scan.realms[id];
        const label = realmLabelById(id);
        if (state?.step === 'processing') {
            processing.push(label);
        } else {
            downloading.push(label);
        }
    }
    const activityParts: string[] = [];
    if (downloading.length) {
        const extra = downloading.length > 2 ? ` +${downloading.length - 2}` : '';
        activityParts.push(`downloading ${downloading.slice(0, 2).join(', ')}${extra}`);
    }
    if (processing.length) {
        const extra = processing.length > 2 ? ` +${processing.length - 2}` : '';
        activityParts.push(`processing ${processing.slice(0, 2).join(', ')}${extra}`);
    }

    let stageLine = `Scanning: ${scan.done} of ${scan.total} ${uPlur} (${pct}%)`;
    if (scan.cancelled) {
        stageLine += ' — cancelling, finishing in-flight tasks...';
    } else if (activityParts.length) {
        stageLine += ` — ${activityParts.join(' · ')}`;
    }

    const etaMs = getDisplayedEtaMs(scan);
    const metaParts = [`Elapsed: ${elapsedLabel}`];
    if (!scan.cancelled) {
        if (etaMs !== null) {
            metaParts.push(`Est. remaining: ~${formatDuration(etaMs, true)}`);
        } else if (scan.total > 0 && scan.done < scan.total) {
            metaParts.push('Estimating remaining time...');
        }
    }
    if (scan.concurrency) {
        metaParts.push(`${scan.concurrency} ${scan.concurrency === 1 ? 'thread' : 'threads'}`);
    }

    const stripEta = etaMs !== null ? ` · ~${formatDuration(etaMs, true)} left` : '';
    const stripLine = `Scanning ${scan.done}/${scan.total} (${pct}%)${stripEta}. `;

    return {
        pct,
        indeterminate: false,
        stageLine,
        metaLine: metaParts.join(' · '),
        stripLine,
    };
}

function describeActiveClear(clear: ClearProgress): {
    pct: number;
    indeterminate: boolean;
    stageLine: string;
    metaLine: string;
    stripLine: string;
} {
    const elapsedMs = Math.max(0, Date.now() - clear.startedAt);
    const elapsedLabel = formatDuration(elapsedMs);
    const freedLabel = formatBytes(clear.bytesFreed);
    const uSing = clear.region === 'usf' ? 'house' : 'realm';

    if (clear.stage === 'rebuilding-deals' || clear.phase === 'rebuilding') {
        const stageLine = 'Rebuilding region and deals index...';
        const metaLine = `Files removed: ${clear.filesRemoved.toLocaleString()} · Freed: ${freedLabel} · Elapsed: ${elapsedLabel}`;

        return {
            pct: 100,
            indeterminate: true,
            stageLine,
            metaLine,
            stripLine: `Clearing data: rebuilding region/deals (${elapsedLabel})... `,
        };
    }

    if (clear.stage === 'updating-state') {
        const stageLine = 'Updating index and global state...';
        const metaLine = `Files removed: ${clear.filesRemoved.toLocaleString()} · Freed: ${freedLabel} · Elapsed: ${elapsedLabel}`;

        return {
            pct: 100,
            indeterminate: true,
            stageLine,
            metaLine,
            stripLine: `Clearing data: updating global state (${elapsedLabel})... `,
        };
    }

    if (clear.total > 0) {
        const pct = Math.min(100, Math.round(clear.done / clear.total * 100));
        const shown = Math.min(clear.total, clear.done + (clear.done < clear.total ? 1 : 0));
        const realmName = realmLabelById(clear.currentId);
        const realmPart = realmName ? ` (${realmName})` : '';
        const stageLine = `Clearing data: ${uSing} ${shown} of ${clear.total} (${pct}%)${realmPart}...`;
        const metaLine = `Files removed: ${clear.filesRemoved.toLocaleString()} · Freed: ${freedLabel} · Elapsed: ${elapsedLabel}`;

        return {
            pct,
            indeterminate: false,
            stageLine,
            metaLine,
            stripLine: `Clearing data: ${uSing} ${shown} of ${clear.total} (${pct}%) · ${freedLabel} freed. `,
        };
    }

    return {
        pct: 100,
        indeterminate: true,
        stageLine: clear.message || 'Clearing saved data...',
        metaLine: `Elapsed: ${elapsedLabel}`,
        stripLine: `Clearing saved data (${elapsedLabel})... `,
    };
}

function formatClearFinishedMessage(clear: ClearProgress): string {
    const durationMs = Math.max(0, (clear.finishedAt ?? Date.now()) - clear.startedAt);
    const durLabel = formatClearDuration(durationMs);
    if (clear.removedIds.length === 0) {
        return `No saved files to clear (state updated in ${durLabel}).`;
    }
    const count = clear.removedIds.length;
    const isF = clear.region === 'usf';
    const noun = count === 1 ? (isF ? 'house' : 'realm') : (isF ? 'houses' : 'realms');
    const freed = formatBytes(clear.bytesFreed);

    return `Data cleared: ${count} ${noun}, ${freed} freed, in ${durLabel}.`;
}

function renderStrip() {
    const strip = getStrip();
    const cov = coverage();
    if (!strip || !cov) {
        return;
    }
    strip.style.display = '';
    ee(strip);

    const scan = my.status?.scan;
    const clear = my.status?.clear;
    const pending = getPendingUpdate();
    const busy = isBusy();

    if (isClearing()) {
        strip.dataset.running = '1';
        delete strip.dataset.pending;
        strip.appendChild(ce('span', {className: 'scan-spinner scan-spinner-inline'}));
        if (clear) {
            strip.appendChild(ct(' ' + describeActiveClear(clear).stripLine));
        } else {
            strip.appendChild(ct(' Clearing saved data... '));
        }
    } else if (isRunning() && scan) {
        strip.dataset.running = '1';
        delete strip.dataset.pending;
        strip.appendChild(ce('span', {className: 'scan-spinner scan-spinner-inline'}));
        strip.appendChild(ct(' ' + describeActiveScanStage(scan).stripLine));
    } else {
        delete strip.dataset.running;
        if (pending && isProductBackendAvailable()) {
            strip.dataset.pending = '1';
            const badge = ce('span', {
                className: 'scan-new-badge',
                title: `New data detected for ${describePendingHouses(pending)} (${formatLocalTime(pending.at)})`,
            }, ct('New data'));
            strip.appendChild(badge);
            strip.appendChild(ct(` (${describePendingHouses(pending)}) `));
            const nowBtn = ce('button', {
                type: 'button',
                className: 'scan-strip-now',
                disabled: busy,
            }, ct('Scan now'));
            nowBtn.addEventListener('click', event => {
                event.stopPropagation();
                startPendingScan();
            });
            strip.appendChild(nowBtn);
            strip.appendChild(ct(' · '));
        } else {
            delete strip.dataset.pending;
        }
    }
    strip.appendChild(ct(scanSummaryText() + ' '));
    strip.appendChild(ce('b', {}, ct(
        isForever()
            ? 'Arbitrage Mode compares all already-scanned WoW Forever houses/rulesets.'
            : 'Arbitrage Mode only compares already-scanned realms.'
    )));
}

type WatchIndicatorState = 'off'|'notify'|'scan'|'mixed'|'warning';

type ProductWatchSnapshot = {
    product: Types.Product;
    region: Types.Region;
    name: string;
    shortTag: string;
    isCurrentClient: boolean;
    mode: AutoScanMode;
    active: boolean;
    probing: boolean;
    envOverrideMinutes: number;
    pendingUpdate: AutoScanPendingUpdate|null;
    lastProbeAt: number|null;
    lastProbeOutcome: AutoScanStatus['lastProbeOutcome'];
    lastChangeAt: number|null;
    lastError: string|null;
    nextAt: number|null;
    credentialsConfigured: boolean|undefined;
    expectedMinute: number|null;
    leadMinutes: number;
    maxWindowMin: number;
    intervalMin: number;
    sentinels: AutoScanSentinels;
    rulesets: string[];
    notifyBrowser: boolean;
    notifySound: boolean;
    notifyVolume: number;
    hasProbeError: boolean;
    hasNotifDeniedWarning: boolean;
    coverageScanned: number|undefined;
};

let watchTooltipEl: HTMLDivElement|null = null;
let watchTooltipListenersBound = false;

function getProductWatchSnapshot(product: Types.Product): ProductWatchSnapshot {
    const region: Types.Region = product === Types.Product.Forever ? 'usf' : 'us';
    const isCurrentClient = activeProduct() === product;
    const cfg = isCurrentClient
        ? my.autoScan
        : resolveAutoScanSettings(Settings.getProduct(product).autoScan, product);
    const auto = my.status?.autoByRegion?.[region]
        ?? (my.status?.region === region ? my.status?.auto : undefined);
    const cov = my.status?.coverageByRegion?.[region]
        ?? (my.status?.region === region ? my.status?.coverage : undefined);

    const envOverrideMinutes = auto?.envOverrideMinutes ?? 0;
    const mode: AutoScanMode = envOverrideMinutes > 0
        ? 'scan'
        : (auto?.mode ?? cfg.mode);
    const active = mode !== 'off';
    const probing = !!auto?.probing || my.probingRegions.has(region);
    const pendingRaw = auto?.pendingUpdate;
    const pendingUpdate = pendingRaw && Array.isArray(pendingRaw.houses) && pendingRaw.houses.length > 0
        ? pendingRaw
        : null;
    const lastError = auto?.lastError ?? null;
    const hasProbeError = active && (auto?.lastProbeOutcome === 'error' || !!lastError);
    const permState = getNotificationPermissionState();
    const hasNotifDeniedWarning = active
        && permState === 'denied'
        && (mode === 'notify' || cfg.notifyBrowser);
    const lastChangeAt = pendingUpdate?.at ?? auto?.lastChangeAt ?? null;

    return {
        product,
        region,
        name: product === Types.Product.Forever ? 'WoW Forever' : 'Retail',
        shortTag: product === Types.Product.Forever ? 'F' : 'R',
        isCurrentClient,
        mode,
        active,
        probing,
        envOverrideMinutes,
        pendingUpdate,
        lastProbeAt: auto?.lastProbeAt ?? null,
        lastProbeOutcome: auto?.lastProbeOutcome ?? null,
        lastChangeAt,
        lastError,
        nextAt: auto?.nextAt ?? null,
        credentialsConfigured: auto?.credentialsConfigured,
        expectedMinute: auto?.expectedMinute ?? cfg.expectedMinute,
        leadMinutes: auto?.leadMinutes ?? cfg.leadMinutes,
        maxWindowMin: auto?.maxWindowMin ?? cfg.maxWindowMin,
        intervalMin: auto?.intervalMin ?? cfg.intervalMin,
        sentinels: (auto?.sentinels ?? cfg.sentinels) as AutoScanSentinels,
        rulesets: auto?.rulesets ?? cfg.rulesets,
        notifyBrowser: cfg.notifyBrowser,
        notifySound: cfg.notifySound,
        notifyVolume: cfg.notifyVolume,
        hasProbeError,
        hasNotifDeniedWarning,
        coverageScanned: cov?.scanned,
    };
}

function formatWatchModeLabel(mode: AutoScanMode): string {
    switch (mode) {
        case 'scan':
            return 'Auto-scan';
        case 'notify':
            return 'Notify only';
        default:
            return 'Off';
    }
}

function formatWatchSentinelLabel(snap: ProductWatchSnapshot): string {
    if (!snap.active) {
        return '—';
    }
    const forever = snap.product === Types.Product.Forever;
    if (snap.sentinels === 'all') {
        return forever ? 'All scanned houses' : 'All scanned realms';
    }
    if (snap.sentinels === 'rulesets' && forever) {
        if (!snap.rulesets.length) {
            return 'No rulesets selected';
        }
        const labels = snap.rulesets.map(slug => FOREVER_RULESET_DEFS.find(d => d.slug === slug)?.label ?? slug.toUpperCase());
        return `Rulesets: ${labels.join(', ')}`;
    }
    return forever ? 'Current house' : 'Current realm';
}

function formatWatchWindowLabel(snap: ProductWatchSnapshot): string {
    if (!snap.active) {
        return 'Paused / Off';
    }
    if (snap.credentialsConfigured === false || snap.lastProbeOutcome === 'no-credentials') {
        return 'Waiting for credentials';
    }
    if (snap.lastProbeOutcome === 'no-data' || snap.coverageScanned === 0) {
        return 'Run an initial scan';
    }
    if (snap.expectedMinute !== null) {
        const from = padTwo(snap.expectedMinute - snap.leadMinutes);
        const to = padTwo(snap.expectedMinute + snap.maxWindowMin);
        const range = `:${from}–:${to}`;
        return snap.nextAt ? `${range} (next ${formatLocalExactTime(snap.nextAt)})` : range;
    }
    if (snap.nextAt) {
        return `${formatLocalExactTime(snap.nextAt)} (adaptive, max ${snap.intervalMin}m)`;
    }
    return `Every ${snap.intervalMin} min`;
}

function formatPollingStateLabel(): {text: string; kind: 'live'|'bg'|'error'|'idle'} {
    if (my.pollConsecutiveErrors > 0) {
        return {
            text: `Polling failed · retrying every ${Math.round(POLL_ERROR_RETRY / MS_SEC)}s`,
            kind: 'error',
        };
    }
    if (my.pollInFlight) {
        return {text: 'Checking status…', kind: 'live'};
    }
    if (my.pollTimer !== undefined && my.pollNextDelayMs !== null) {
        const sec = Math.max(1, Math.round(my.pollNextDelayMs / MS_SEC));
        if (document.hidden) {
            return {text: `Background polling · every ${sec}s`, kind: 'bg'};
        }
        return {text: `Live polling · every ${sec}s`, kind: 'live'};
    }
    return {text: 'Standby (off)', kind: 'idle'};
}

function computeWatchSummary() {
    const retail = getProductWatchSnapshot(Types.Product.Mainline);
    const forever = getProductWatchSnapshot(Types.Product.Forever);
    const products = [retail, forever];
    const watched = products.filter(p => p.active);
    const permState = getNotificationPermissionState();

    const warnings: string[] = [];
    if (my.pollConsecutiveErrors > 0) {
        warnings.push(my.pollError || 'Unable to reach local scan server.');
    }
    for (const p of watched) {
        if (p.hasProbeError) {
            warnings.push(`${p.name} probe failed: ${p.lastError || 'check error'}.`);
        }
    }
    if (watched.some(p => p.hasNotifDeniedWarning)) {
        warnings.push('Browser notifications are blocked (permission denied).');
    }

    let state: WatchIndicatorState = 'off';
    let label = 'Watch off';

    if (warnings.length > 0) {
        state = 'warning';
        if (my.pollConsecutiveErrors > 0) {
            label = 'Poll error';
        } else if (watched.some(p => p.hasProbeError)) {
            label = 'Watch error';
        } else {
            label = 'Alerts blocked';
        }
    } else if (watched.length > 0) {
        const hasScan = watched.some(p => p.mode === 'scan');
        const hasNotify = watched.some(p => p.mode === 'notify');
        if (hasScan && hasNotify) {
            state = 'mixed';
            label = 'Watching';
        } else if (hasScan) {
            state = 'scan';
            label = 'Auto-scan';
        } else {
            state = 'notify';
            label = 'Notify only';
        }
    }

    const watching = watched.length > 0 && my.pollConsecutiveErrors === 0;
    const isMixedModes = watched.length === 2 && watched[0].mode !== watched[1].mode;

    return {
        retail,
        forever,
        products,
        watched,
        permState,
        warnings,
        state,
        label,
        watching,
        isMixedModes,
    };
}

function ensureWatchTooltipEl(): HTMLDivElement {
    if (!watchTooltipEl) {
        watchTooltipEl = ce('div', {
            id: 'watch-status-tooltip',
            className: 'watch-status-tooltip',
        }) as HTMLDivElement;
        watchTooltipEl.setAttribute('role', 'tooltip');
        document.body.appendChild(watchTooltipEl);
    }
    if (!watchTooltipListenersBound) {
        watchTooltipListenersBound = true;
        window.addEventListener('scroll', hideWatchTooltip, true);
        window.addEventListener('resize', () => {
            if (my.watchTooltipVisible) {
                positionWatchTooltip();
            }
        });
    }
    return watchTooltipEl;
}

function positionWatchTooltip() {
    const pill = getWatchPill();
    if (!watchTooltipEl || !pill) {
        return;
    }
    const rect = pill.getBoundingClientRect();
    const margin = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tipRect = watchTooltipEl.getBoundingClientRect();

    let left = rect.right - tipRect.width;
    if (left < margin) {
        left = Math.max(margin, rect.left);
    }
    if (left + tipRect.width > vw - margin) {
        left = Math.max(margin, vw - tipRect.width - margin);
    }

    let top = rect.bottom + 8;
    if (top + tipRect.height > vh - margin) {
        top = Math.max(margin, rect.top - tipRect.height - 8);
    }

    watchTooltipEl.style.left = `${Math.round(left)}px`;
    watchTooltipEl.style.top = `${Math.round(top)}px`;
}

function renderWatchTooltipContent() {
    const tip = ensureWatchTooltipEl();
    const summary = computeWatchSummary();
    const pollInfo = formatPollingStateLabel();

    ee(tip);

    const header = ce('div', {className: 'watch-tip-head'});
    header.appendChild(ce('span', {className: 'watch-tip-title'}, ct('Auto-Watch Status')));
    header.appendChild(ce('span', {
        className: `watch-tip-poll watch-tip-poll-${pollInfo.kind}`,
    }, ct(pollInfo.text)));
    tip.appendChild(header);

    const summaryLine = ce('div', {className: 'watch-tip-summary'});
    const watchedNames = summary.watched.length
        ? summary.watched.map(p => `${p.name} (${formatWatchModeLabel(p.mode)})`).join(' · ')
        : 'Paused / Off (neither client watching)';
    summaryLine.appendChild(ce('span', {className: 'watch-tip-k'}, ct('Watching')));
    summaryLine.appendChild(ce('span', {className: 'watch-tip-v'}, ct(watchedNames)));
    tip.appendChild(summaryLine);

    if (summary.warnings.length > 0) {
        const warnBox = ce('div', {className: 'watch-tip-warn'});
        summary.warnings.forEach(msg => {
            warnBox.appendChild(ce('div', {className: 'watch-tip-warn-line'}, ct(msg)));
        });
        tip.appendChild(warnBox);
    }

    const cards = ce('div', {className: 'watch-tip-products'});
    for (const snap of summary.products) {
        const card = ce('div', {
            className: 'watch-tip-product' + (snap.isCurrentClient ? ' current' : ''),
        });
        card.dataset.mode = snap.mode;
        if (snap.hasProbeError || snap.hasNotifDeniedWarning) {
            card.dataset.warn = '1';
        }

        const pHead = ce('div', {className: 'watch-tip-prod-head'});
        const pTitle = ce('span', {className: 'watch-tip-prod-name'}, ct(snap.name));
        if (snap.isCurrentClient) {
            pTitle.appendChild(ce('span', {className: 'watch-tip-active-tag'}, ct('Active')));
        }
        pHead.appendChild(pTitle);

        const modeText = snap.envOverrideMinutes > 0
            ? `Auto-scan (${snap.envOverrideMinutes}m env)`
            : formatWatchModeLabel(snap.mode);
        const pMode = ce('span', {className: 'watch-tip-mode-badge'}, ct(modeText));
        pMode.dataset.mode = snap.mode;
        pHead.appendChild(pMode);
        card.appendChild(pHead);

        const addRow = (k: string, v: string, highlight = false) => {
            const row = ce('div', {className: 'watch-tip-row'});
            row.appendChild(ce('span', {className: 'watch-tip-k'}, ct(k)));
            row.appendChild(ce('span', {className: 'watch-tip-v' + (highlight ? ' highlight' : '')}, ct(v)));
            card.appendChild(row);
        };

        if (snap.active) {
            addRow('Scope', formatWatchSentinelLabel(snap));
        }

        const lastCheckText = snap.probing
            ? 'Checking now…'
            : (snap.lastProbeAt ? `${formatLocalTime(snap.lastProbeAt)} (${ago(snap.lastProbeAt)})` : 'Never');
        addRow('Last check', lastCheckText);
        addRow('Next window', formatWatchWindowLabel(snap));

        let lastChangeText = 'None yet';
        if (snap.pendingUpdate) {
            lastChangeText = `${formatLocalTime(snap.pendingUpdate.at)} (${ago(snap.pendingUpdate.at)}) · New data`;
        } else if (snap.lastChangeAt) {
            lastChangeText = `${formatLocalTime(snap.lastChangeAt)} (${ago(snap.lastChangeAt)})`;
        }
        addRow('Last change', lastChangeText, !!snap.pendingUpdate);

        cards.appendChild(card);
    }
    tip.appendChild(cards);

    const activeSnap = activeProduct() === Types.Product.Forever ? summary.forever : summary.retail;
    const footer = ce('div', {className: 'watch-tip-alerts'});
    let permText = 'Pending';
    if (summary.permState === 'granted') {
        permText = activeSnap.notifyBrowser ? 'Allowed (on)' : 'Allowed (muted in Auto)';
    } else if (summary.permState === 'denied') {
        permText = 'Blocked (denied)';
    } else if (summary.permState === 'unsupported') {
        permText = 'Unsupported';
    }
    const permRow = ce('div', {className: 'watch-tip-row'});
    permRow.appendChild(ce('span', {className: 'watch-tip-k'}, ct('Notifications')));
    permRow.appendChild(ce('span', {
        className: 'watch-tip-v' + (summary.permState === 'denied' ? ' warn' : ''),
    }, ct(permText)));
    footer.appendChild(permRow);

    const soundText = activeSnap.notifySound
        ? `On (${activeSnap.notifyVolume}% volume)`
        : 'Off';
    const soundRow = ce('div', {className: 'watch-tip-row'});
    soundRow.appendChild(ce('span', {className: 'watch-tip-k'}, ct('Sound')));
    soundRow.appendChild(ce('span', {className: 'watch-tip-v'}, ct(soundText)));
    footer.appendChild(soundRow);
    tip.appendChild(footer);

    tip.appendChild(ce('div', {className: 'watch-tip-hint'}, ct('Click to open Auto settings')));
}

function showWatchTooltip() {
    if (isPanelOpen()) {
        return;
    }
    my.watchTooltipVisible = true;
    renderWatchTooltipContent();
    const tip = ensureWatchTooltipEl();
    tip.classList.add('visible');
    positionWatchTooltip();
}

function hideWatchTooltip() {
    my.watchTooltipVisible = false;
    if (watchTooltipEl) {
        watchTooltipEl.classList.remove('visible');
    }
}

function renderWatchIndicator() {
    const pill = getWatchPill();
    if (!pill) {
        return;
    }
    const summary = computeWatchSummary();
    pill.dataset.state = summary.state;
    if (summary.watching) {
        pill.dataset.watching = '1';
    } else {
        delete pill.dataset.watching;
    }
    if (my.pollInFlight || my.pollTimer !== undefined) {
        pill.dataset.polling = document.hidden ? 'background' : 'live';
    } else {
        delete pill.dataset.polling;
    }
    pill.setAttribute('aria-expanded', isPanelOpen() && my.tab === 'auto' ? 'true' : 'false');

    const labelEl = pill.querySelector('.watch-label') as HTMLElement|null;
    const productsEl = pill.querySelector('.watch-products') as HTMLElement|null;
    if (labelEl) {
        labelEl.textContent = summary.label;
    }
    if (productsEl) {
        ee(productsEl);
        if (summary.watched.length > 0) {
            for (const snap of summary.watched) {
                const chipText = summary.isMixedModes
                    ? `${snap.shortTag}: ${snap.mode === 'scan' ? 'Auto' : 'Notify'}`
                    : snap.name;
                const chip = ce('span', {className: 'watch-prod-chip'}, ct(chipText));
                chip.dataset.product = snap.product;
                chip.dataset.mode = snap.mode;
                if (snap.pendingUpdate) {
                    chip.dataset.pending = '1';
                }
                if (snap.hasProbeError || snap.hasNotifDeniedWarning) {
                    chip.dataset.warn = '1';
                }
                productsEl.appendChild(chip);
            }
        }
    }

    const watchedAria = summary.watched.length
        ? summary.watched.map(p => `${p.name} ${formatWatchModeLabel(p.mode)}`).join(', ')
        : 'Off';
    pill.setAttribute('aria-label', `Auto-watch status: ${summary.label} (${watchedAria}). Click to open Auto settings.`);

    if (my.watchTooltipVisible) {
        renderWatchTooltipContent();
        positionWatchTooltip();
    }
}

function renderButton() {
    const button = getButton();
    if (!button) {
        return;
    }
    const scan = my.status?.scan;
    const clear = my.status?.clear;
    const pending = getPendingUpdate();
    const wrap = button.parentElement;

    ee(button);
    if (isClearing()) {
        button.textContent = clear && clear.total > 0 ? `Clearing ${clear.done}/${clear.total}` : 'Clearing...';
        button.dataset.running = '1';
        delete button.dataset.pending;
        if (wrap) {
            delete wrap.dataset.pending;
        }
    } else if (isRunning() && scan) {
        button.textContent = scan.total > 0 ? `Scan ${scan.done}/${scan.total}` : 'Scan...';
        button.dataset.running = '1';
        delete button.dataset.pending;
        if (wrap) {
            delete wrap.dataset.pending;
        }
    } else {
        delete button.dataset.running;
        button.appendChild(ct('Scan'));
        if (pending && isProductBackendAvailable()) {
            button.dataset.pending = '1';
            if (wrap) {
                wrap.dataset.pending = '1';
            }
            button.appendChild(ce('span', {className: 'scan-btn-badge'}, ct('New data')));
            button.title = `New data detected for ${describePendingHouses(pending)} (${formatLocalTime(pending.at)})`;
        } else {
            delete button.dataset.pending;
            if (wrap) {
                delete wrap.dataset.pending;
            }
            button.title = 'Scan auctions from Battle.net';
        }
    }
}

function renderAutoTab(
    busy: boolean,
    sameRegionBusy: boolean,
    backendAvailable: boolean,
    forever: boolean,
    cov: ScanCoverage|undefined,
) {
    const refs = my.refs;
    if (!refs) {
        return;
    }
    const regionCode = activeRegion();
    const auto = autoStatus();
    const pending = getPendingUpdate();
    const probingHere = !!auto?.probing || my.probingRegions.has(regionCode);
    const controlsDisabled = sameRegionBusy || !backendAvailable;
    const effectiveMode: AutoScanMode = my.autoScan.mode;
    const isOff = effectiveMode === 'off';

    refs.tabAutoDot.style.display = pending && backendAvailable ? '' : 'none';

    refs.autoModeInputs.forEach((input, mode) => {
        input.checked = effectiveMode === mode;
        input.disabled = controlsDisabled;
    });

    refs.autoInterval.value = String(my.autoScan.intervalMin);
    refs.autoInterval.disabled = controlsDisabled || isOff;

    const currentRealm = Realms.getCurrentRealm();
    const currentLabel = currentRealm ? Realms.getConnectedRealmNames(Realms.getConnectedRealm(currentRealm) ?? {id: currentRealm.connectedId, canonical: currentRealm, realms: [currentRealm]}).name : '';
    refs.autoSentinelCurrentText.textContent = forever
        ? (currentLabel ? `My current house (${currentLabel})` : 'My current house')
        : (currentLabel ? `My current realm (${currentLabel})` : 'My current realm');
    refs.autoSentinelAllText.textContent = forever
        ? 'All scanned houses'
        : 'All scanned realms';

    refs.autoSentinelInputs.forEach((input, sentinel) => {
        input.checked = my.autoScan.sentinels === sentinel;
        input.disabled = controlsDisabled || isOff;
        if (sentinel === 'rulesets') {
            const label = input.parentElement;
            if (label) {
                label.style.display = forever ? '' : 'none';
            }
        }
    });

    const rulesetsActive = forever && my.autoScan.sentinels === 'rulesets';
    refs.autoRulesetsOptionWrap.style.display = forever ? '' : 'none';
    refs.autoRulesetChecks.forEach((check, slug) => {
        check.checked = my.autoScan.rulesets.includes(slug);
        check.disabled = controlsDisabled || isOff || !rulesetsActive;
    });
    refs.autoRulesetsHint.textContent = !rulesetsActive
        ? 'Select "Selected rulesets only" to enable selection.'
        : (my.autoScan.rulesets.length === 0 ? 'No rulesets selected: no houses will be watched.' : '');

    const setNumber = (input: HTMLInputElement, value: string) => {
        if (document.activeElement !== input) {
            input.value = value;
        }
        input.disabled = controlsDisabled || isOff;
    };
    setNumber(refs.autoExpectedMinute, my.autoScan.expectedMinute === null ? '' : String(my.autoScan.expectedMinute));
    setNumber(refs.autoLeadMinutes, String(my.autoScan.leadMinutes));
    setNumber(refs.autoMaxWindowMin, String(my.autoScan.maxWindowMin));
    setNumber(refs.autoProbeMin, String(Math.floor(my.autoScan.probeIntervalSec / 60)));
    setNumber(refs.autoProbeSec, String(my.autoScan.probeIntervalSec % 60));
    refs.autoLeadMinutes.disabled = refs.autoLeadMinutes.disabled || my.autoScan.expectedMinute === null;
    refs.autoMaxWindowMin.disabled = refs.autoMaxWindowMin.disabled || my.autoScan.expectedMinute === null;
    refs.autoProbeMin.disabled = refs.autoProbeMin.disabled || my.autoScan.expectedMinute === null;
    refs.autoProbeSec.disabled = refs.autoProbeSec.disabled || my.autoScan.expectedMinute === null;
    if (my.autoScan.expectedMinute === null) {
        refs.autoWindowHint.textContent = 'No expected minute: uses learned timing (adaptive interval with the maximum as fallback).';
    } else {
        const m = my.autoScan.expectedMinute;
        const from = padTwo(m - my.autoScan.leadMinutes);
        const to = padTwo(m + my.autoScan.maxWindowMin);
        refs.autoWindowHint.textContent = `Will probe every ${formatProbeStepLabel(my.autoScan.probeIntervalSec)} between :${from} and :${to} of each hour (expected :${padTwo(m)}), until a change is detected.`;
    }

    const permState = getNotificationPermissionState();
    refs.autoNotifyPermBadge.dataset.state = permState;
    switch (permState) {
        case 'granted':
            refs.autoNotifyPermBadge.textContent = 'Allowed';
            break;
        case 'denied':
            refs.autoNotifyPermBadge.textContent = 'Blocked';
            break;
        case 'default':
            refs.autoNotifyPermBadge.textContent = 'Pending';
            break;
        default:
            refs.autoNotifyPermBadge.textContent = 'Unsupported';
            break;
    }
    refs.autoNotifyPermBtn.style.display = permState === 'default' ? '' : 'none';
    refs.autoNotifyPermHelp.style.display = (permState === 'denied' || permState === 'unsupported') ? '' : 'none';
    refs.autoNotifyPermHelp.textContent = permState === 'denied'
        ? 'Notifications are blocked in the browser. Enable them from the lock / site settings icon in the address bar.'
        : (permState === 'unsupported' ? 'This browser does not support native notifications; you can use the fallback sound.' : '');

    refs.autoNotifyCheck.checked = my.autoScan.notifyBrowser && permState !== 'denied' && permState !== 'unsupported';
    refs.autoNotifyCheck.disabled = permState === 'denied' || permState === 'unsupported';
    refs.autoNotifySoundCheck.checked = my.autoScan.notifySound;
    if (document.activeElement !== refs.autoNotifyVolume) {
        refs.autoNotifyVolume.value = String(my.autoScan.notifyVolume);
    }
    refs.autoNotifyVolume.disabled = !my.autoScan.notifySound;
    refs.autoNotifyVolumeValue.textContent = `${my.autoScan.notifyVolume}%`;
    refs.autoNotifyFeedback.style.display = my.autoNotifyTestFeedback ? '' : 'none';
    refs.autoNotifyFeedback.textContent = my.autoNotifyTestFeedback;

    if (auto?.envOverrideMinutes && auto.envOverrideMinutes > 0) {
        refs.autoEnvOverride.style.display = '';
        refs.autoEnvOverride.textContent = `Environment override active: AUTO_SCAN_MINUTES=${auto.envOverrideMinutes} min.`;
    } else {
        refs.autoEnvOverride.style.display = 'none';
        refs.autoEnvOverride.textContent = '';
    }

    if (pending && backendAvailable) {
        refs.autoPendingBox.style.display = '';
        refs.autoPendingText.textContent = `New data detected for ${describePendingHouses(pending)} (${formatLocalTime(pending.at)}).`;
        refs.autoScanNowBtn.disabled = busy;
    } else {
        refs.autoPendingBox.style.display = 'none';
    }

    const lastDataAt = lastGlobalScanAt(cov);
    if (!backendAvailable) {
        refs.autoStatusLine.textContent = 'Game data is missing for this client.';
    } else if (probingHere) {
        refs.autoStatusLine.textContent = 'Checking Battle.net for updates...';
    } else if (effectiveMode === 'off' && !(auto?.envOverrideMinutes && auto.envOverrideMinutes > 0)) {
        refs.autoStatusLine.textContent = 'Automatic detection is disabled.';
    } else {
        const probeText = auto?.lastProbeAt
            ? `${formatLocalTime(auto.lastProbeAt)} (${ago(auto.lastProbeAt)})`
            : 'never';
        let nextText = '—';
        if (auto?.nextAt) {
            nextText = formatLocalExactTime(auto.nextAt);
        } else if (auto && auto.credentialsConfigured === false) {
            nextText = 'missing credentials';
        } else if (auto?.lastProbeOutcome === 'no-data' || (cov && cov.scanned === 0)) {
            nextText = 'run an initial scan';
        }
        const dataText = lastDataAt ? ago(lastDataAt) : 'no data';
        refs.autoStatusLine.textContent = `Last check: ${probeText} — Next: ${nextText} — Data: ${dataText}`;
    }

    if (auto?.lastError) {
        refs.autoErrorLine.style.display = '';
        refs.autoErrorLine.textContent = `Last check error: ${auto.lastError}`;
    } else {
        refs.autoErrorLine.style.display = 'none';
        refs.autoErrorLine.textContent = '';
    }

    refs.autoProbeBtn.disabled = controlsDisabled || probingHere || (cov !== undefined && cov.scanned === 0);
    refs.autoProbeBtn.textContent = probingHere ? 'Checking...' : 'Check now';
}

function renderPanel() {
    const refs = my.refs;
    if (!refs || !my.built) {
        return;
    }
    const running = isRunning();
    const clearing = isClearing();
    const busy = isBusy();
    const scan = my.status?.scan ?? undefined;
    const clear = my.status?.clear ?? undefined;
    const cov = coverage();
    const forever = isForever();
    const regionalComm = hasRegionalCommodities();
    const backendAvailable = isProductBackendAvailable();
    const regionCode = activeRegion();

    refs.title.textContent = forever
        ? 'Scan Auctions (US — WoW Forever)'
        : 'Scan Auctions (US — Retail)';
    refs.tabManualBtn.classList.toggle('active', my.tab === 'manual');
    refs.tabAutoBtn.classList.toggle('active', my.tab === 'auto');
    refs.tabManual.style.display = my.tab === 'manual' ? '' : 'none';
    refs.tabAuto.style.display = my.tab === 'auto' ? '' : 'none';

    refs.filter.placeholder = forever ? 'Search ruleset or faction...' : 'Search realm...';
    refs.selectCurrent.textContent = forever ? 'My house' : 'My realm';

    refs.catOnlyPets.style.display = forever ? 'none' : '';
    refs.commoditiesLabel.style.display = regionalComm ? '' : 'none';
    refs.foreverCommoditiesNote.style.display = regionalComm ? 'none' : '';

    if (!backendAvailable) {
        refs.missingDataNotice.style.display = '';
        refs.missingDataNotice.textContent = forever
            ? 'Missing WoW Forever game data (backend/game/forever/items.all.json). Copy the generated Forever data to enable scanning.'
            : 'Missing Retail game data (backend/game/mainline/items.all.json).';
    } else {
        refs.missingDataNotice.style.display = 'none';
        refs.missingDataNotice.textContent = '';
    }

    const lastAt = lastGlobalScanAt(cov);
    if (cov && lastAt) {
        let text = `Last scan: ${formatLocalDateTime(lastAt)} (${ago(lastAt)}) — ${cov.scanned}/${cov.total} ${unitPlural()}`;
        if (regionalComm && cov.commodities?.at) {
            text += `; commodities: ${formatLocalShort(cov.commodities.at)}`;
        }
        refs.lastRun.textContent = text;
        refs.lastRun.title = (regionalComm && cov.commodities?.at)
            ? `Commodities: ${formatLocalDateTime(cov.commodities.at)}`
            : formatLocalDateTime(lastAt);
    } else if (cov) {
        refs.lastRun.textContent = 'Last scan: never (no saved data).';
        refs.lastRun.title = '';
    } else {
        refs.lastRun.textContent = '';
        refs.lastRun.title = '';
    }

    my.refs?.modeLabels.forEach((label, mode) => {
        const def = MODES.find(m => m.mode === mode);
        if (def) {
            label.textContent = def.label();
        }
        const input = label.parentElement?.querySelector('input');
        if (input) {
            input.disabled = busy || (mode === 'current' && !Realms.getCurrentRealm());
            input.checked = my.mode === mode;
        }
    });

    syncCategoryList();

    refs.manualBox.style.display = my.mode === 'manual' ? '' : 'none';
    refs.history.disabled = busy;
    refs.history.checked = my.history;
    refs.commodities.disabled = busy;
    refs.commodities.checked = regionalComm && my.commodities;
    refs.clean.disabled = busy;
    refs.clean.checked = my.clean;
    refs.threads.disabled = busy;
    refs.threads.value = String(my.concurrency);
    if (my.status?.defaults) {
        refs.threads.title = `How many ${unitPlural()} are processed in parallel (default ${my.status.defaults.concurrency} based on ${my.status.defaults.cpus} CPU cores, max 6). If Battle.net rate-limits, the scanner lowers this automatically.`;
    }

    my.categoryChecks.forEach((input, slug) => {
        input.disabled = busy;
        input.checked = my.selectedCategories.has(slug);
    });

    const catPayload = getCategoryPayload();
    const isFilteredCategories = catPayload !== 'all';

    refs.categoriesHint.textContent = my.clean
        ? `With "Clear old data" enabled, unchecked categories will be empty in the scanned ${unitPlural()}.`
        : `Unchecked categories keep previously scanned data for the ${unitSingular()}.`;

    if (my.clean) {
        let warn = `state.bin and per-item .bin files will be deleted for the selected ${unitPlural()}` +
            (regionalComm && my.commodities ? ' and commodities (32512)' : '') +
            ` before scanning, and region-${regionCode}.bin and deals-${regionCode}.bin will be rebuilt without affecting the other client. The search item catalog remains untouched.`;
        if (isFilteredCategories) {
            warn += ` Warning: you have a category filter active; unselected categories will be empty in those ${unitPlural()}.`;
        }
        refs.cleanWarning.style.display = '';
        refs.cleanWarning.textContent = warn;
    } else {
        refs.cleanWarning.style.display = 'none';
        refs.cleanWarning.textContent = '';
    }

    const lastCatsSpec = cov?.lastCategories ?? (scan?.region === regionCode ? scan.categories : null) ?? null;
    const lastCatsLabel = formatCategoryList(lastCatsSpec);
    refs.lastCategoriesText.style.display = lastCatsLabel ? '' : 'none';
    refs.lastCategoriesText.textContent = lastCatsLabel ? `Last pass: ${lastCatsLabel}.` : '';

    my.rows.forEach((rec, id) => {
        const info = realmTimeInfo(id);
        rec.time.textContent = info.text;
        rec.time.title = info.title;
        rec.checkbox.disabled = busy;
        rec.checkbox.checked = my.selected.has(id);
        const hidden = my.filter !== '' && !rec.search.includes(my.filter);
        rec.row.style.display = hidden ? 'none' : '';
        const live = scan && !FINISHED_PHASES.includes(scan.phase) ? scan.realms[id] : undefined;
        rec.row.dataset.state = live?.state ?? '';
    });

    const count = targetCount();
    const noCategories = Array.isArray(catPayload) && catPayload.length === 0;
    const modeNote = my.history ? 'with per-item history' : 'fast mode';
    const catNote = catPayload === 'all' ? 'all categories' : `${catPayload.length} cat.`;
    const cleanNote = my.clean ? ', clearing old data' : '';
    const threadsNote = ` (${modeNote}, ${catNote}${cleanNote}, ${my.concurrency} ${my.concurrency === 1 ? 'thread' : 'threads'})`;
    if (noCategories) {
        refs.summary.textContent = 'Select at least one category to scan.';
    } else {
        const commSuffix = regionalComm && my.commodities ? ' and commodities' : '';
        const manualUnit = my.selected.size === 1 ? unitSingular() : unitPlural();
        const targetUnit = count === 1 ? unitSingular() : unitPlural();
        refs.summary.textContent = my.mode === 'manual' ?
            `${my.selected.size} ${manualUnit} selected${threadsNote}.` :
            `Will scan ${count} ${targetUnit}${commSuffix}${threadsNote}.`;
    }
    const effectiveCommodities = regionalComm && my.commodities;
    refs.start.disabled = busy || !backendAvailable || noCategories || (count === 0 && !effectiveCommodities);
    refs.start.textContent = running ? 'Scanning...' : 'Scan';

    const clearTarget = getClearTarget();
    const hasAnythingToClear = clearTarget.savedRealms > 0 || clearTarget.hasCommodities;
    const nounOne = unitSingular();
    const nounMany = unitPlural();
    const clearScopeText = clearTarget.realms === 'all'
        ? `all saved ${forever ? 'WoW Forever' : 'Retail'} data (${clearTarget.savedRealms} ${clearTarget.savedRealms === 1 ? nounOne : nounMany}${clearTarget.hasCommodities ? ' + commodities' : ''})`
        : `${clearTarget.savedRealms} selected ${clearTarget.savedRealms === 1 ? nounOne : nounMany}${clearTarget.hasCommodities ? ' + commodities' : ''} only`;
    let clearButtonLabel = 'Clear saved data';
    if (clearing) {
        clearButtonLabel = 'Clearing...';
    } else if (hasAnythingToClear) {
        if (clearTarget.realms === 'all') {
            if (clearTarget.savedRealms > 0) {
                clearButtonLabel = `Clear saved data (all: ${clearTarget.savedRealms}${clearTarget.hasCommodities ? ' + comm.' : ''})`;
            } else {
                clearButtonLabel = 'Clear saved data (commodities)';
            }
        } else if (clearTarget.savedRealms > 0) {
            const noun = clearTarget.savedRealms === 1 ? nounOne : nounMany;
            clearButtonLabel = clearTarget.hasCommodities
                ? `Clear saved data (${clearTarget.savedRealms} sel. + comm.)`
                : `Clear saved data (${clearTarget.savedRealms} ${noun})`;
        } else {
            clearButtonLabel = 'Clear saved data (commodities)';
        }
    }
    refs.clear.disabled = busy || !hasAnythingToClear;
    refs.clear.textContent = clearButtonLabel;
    refs.clear.title = hasAnythingToClear
        ? `Deletes immediately without scanning: ${clearScopeText}. Does not affect the other WoW client. The item catalog remains untouched.`
        : 'Deletes saved data immediately without scanning (no saved data in the current scope).';

    refs.cancel.style.display = running ? '' : 'none';
    refs.cancel.disabled = !!scan?.cancelled;
    refs.cancel.textContent = scan?.cancelled ? 'Cancelling...' : 'Cancel';

    const showActiveClear = clearing;
    const showActiveScan = !clearing && running && !!scan;
    const showFinishedScan = !busy && !!scan && FINISHED_PHASES.includes(scan.phase) && (!scan.region || scan.region === regionCode);
    const showProgress = showActiveClear || showActiveScan || showFinishedScan;

    refs.bar.style.display = showProgress ? '' : 'none';
    refs.threadsLabel.style.display = my.tab === 'manual' ? '' : 'none';
    refs.barRow.style.display = (my.tab === 'manual' || showProgress) ? '' : 'none';
    refs.progressRow.style.display = showProgress ? '' : 'none';
    refs.spinner.style.display = (showActiveClear || showActiveScan) ? '' : 'none';
    refs.barFill.classList.remove('indeterminate');
    refs.barFill.classList.remove('clearing');

    if (showActiveClear) {
        refs.barFill.classList.add('clearing');
        if (clear) {
            const view = describeActiveClear(clear);
            refs.barFill.style.width = `${view.pct}%`;
            if (view.indeterminate) {
                refs.barFill.classList.add('indeterminate');
            }
            refs.progressText.textContent = view.stageLine;
            refs.progressMeta.textContent = view.metaLine;
            refs.progressMeta.style.display = view.metaLine ? '' : 'none';
        } else {
            refs.barFill.style.width = '100%';
            refs.barFill.classList.add('indeterminate');
            refs.progressText.textContent = 'Starting saved data cleanup...';
            refs.progressMeta.textContent = '';
            refs.progressMeta.style.display = 'none';
        }
    } else if (showActiveScan && scan) {
        const view = describeActiveScanStage(scan);
        refs.barFill.style.width = `${view.pct}%`;
        if (view.indeterminate) {
            refs.barFill.classList.add('indeterminate');
        }
        refs.progressText.textContent = view.stageLine;
        refs.progressMeta.textContent = view.metaLine;
        refs.progressMeta.style.display = view.metaLine ? '' : 'none';
    } else if (showFinishedScan && scan) {
        const pct = scan.total ? Math.round(scan.done / scan.total * 100) : 100;
        refs.barFill.style.width = `${pct}%`;
        refs.progressText.textContent = finalMessage(scan);
        refs.progressMeta.textContent = '';
        refs.progressMeta.style.display = 'none';
    }

    refs.note.textContent = forever
        ? 'In WoW Forever each house downloads both its auctions and commodities. Arbitrage Mode compares all scanned houses/rulesets. Unchanged = Blizzard has not published new data yet.'
        : 'Arbitrage Mode (and per-realm search) only uses already-scanned realms. Scan more realms to expand comparisons. Unchanged = Blizzard has not published new data yet.';

    refs.resultText.style.display = my.resultMessage ? '' : 'none';
    refs.resultText.textContent = my.resultMessage || '';
    refs.errorText.textContent = my.error || '';

    const sameRegionBusy = (running && scan?.region === regionCode) || (clearing && clear?.region === regionCode);
    renderAutoTab(busy, sameRegionBusy, backendAvailable, forever, cov);
}

function finalMessage(scan: ScanProgress): string {
    const results = Object.values(scan.realms).filter(r => r.state === 'done');
    const errors = results.filter(r => r.outcome === 'error').length;
    const unchanged = results.filter(r => r.outcome === 'unchanged').length;
    const durationMs = scan.finishedAt ? Math.max(0, scan.finishedAt - scan.startedAt) : 0;
    const catLabel = formatCategoryList(scan.categories);
    const catTag = catLabel ? ` [${catLabel}]` : '';
    const scannedCount = results.length - errors;
    const unit = scan.region === 'usf'
        ? (scannedCount === 1 ? 'house' : 'houses')
        : (scannedCount === 1 ? 'realm' : 'realms');
    const base = `${scannedCount} ${unit} scanned` +
        (unchanged ? ` (${unchanged} unchanged: already up to date)` : '') +
        (errors ? `, ${errors} with error` : '') + ` in ${formatDuration(durationMs)}${catTag}.`;
    const prefix = scan.triggeredBy === 'auto' ? 'Auto scan' : 'Scan';

    switch (scan.phase) {
        case 'cancelled':
            return `${prefix} cancelled. ${base}` + (scan.message ? ` ${scan.message}` : '');
        case 'error':
            return scan.message || 'Scan failed.';
        default:
            return `${prefix} completed. ${base}` + (scan.message ? ` ${scan.message}` : '');
    }
}

function renderAll() {
    renderWatchIndicator();
    renderButton();
    renderStrip();
    renderPanel();
}

function syncElapsedTimer() {
    if (isBusy() && !document.hidden) {
        if (my.elapsedTimer === undefined) {
            my.elapsedTimer = window.setInterval(() => {
                if (!isBusy() || document.hidden) {
                    window.clearInterval(my.elapsedTimer);
                    my.elapsedTimer = undefined;
                    return;
                }
                renderAll();
            }, ELAPSED_TICK_MS);
        }
    } else if (my.elapsedTimer !== undefined) {
        window.clearInterval(my.elapsedTimer);
        my.elapsedTimer = undefined;
    }
}

function scheduleNextPoll(delayOverride?: number) {
    window.clearTimeout(my.pollTimer);
    my.pollTimer = undefined;
    my.pollNextDelayMs = null;

    if (document.hidden) {
        if (isBusy()) {
            my.pollNextDelayMs = delayOverride ?? POLL_HIDDEN_BUSY;
            my.pollTimer = window.setTimeout(poll, my.pollNextDelayMs);
        } else if (isAutoActiveAnyRegion() || my.pollConsecutiveErrors > 0) {
            my.pollNextDelayMs = delayOverride ?? POLL_HIDDEN_AUTO;
            my.pollTimer = window.setTimeout(poll, my.pollNextDelayMs);
        }
        renderWatchIndicator();
        return;
    }

    if (delayOverride !== undefined) {
        my.pollNextDelayMs = delayOverride;
        my.pollTimer = window.setTimeout(poll, my.pollNextDelayMs);
        renderWatchIndicator();
        return;
    }

    if (isBusy()) {
        my.pollNextDelayMs = POLL_ACTIVE;
        my.pollTimer = window.setTimeout(poll, my.pollNextDelayMs);
    } else if (isPanelOpen()) {
        my.pollNextDelayMs = POLL_IDLE_OPEN;
        my.pollTimer = window.setTimeout(poll, my.pollNextDelayMs);
    } else if (isAutoActiveAnyRegion()) {
        my.pollNextDelayMs = POLL_IDLE_AUTO;
        my.pollTimer = window.setTimeout(poll, my.pollNextDelayMs);
    }
    renderWatchIndicator();
}

function buildPanel() {
    const panel = getPanel();
    if (!panel || my.built) {
        return;
    }
    my.built = true;

    const modeLabels = new Map<Mode, HTMLElement>();
    const modeList = ce('div', {className: 'scan-modes'});
    MODES.forEach(({mode}) => {
        const input = ce('input', {type: 'radio', name: 'scan-mode', value: mode});
        input.addEventListener('change', () => {
            my.mode = mode;
            Settings.updateProduct(activeProduct(), {scanMode: mode});
            renderPanel();
        });
        const text = ce('span');
        modeLabels.set(mode, text);
        const label = ce('label', {}, input);
        label.appendChild(text);
        modeList.appendChild(label);
    });

    const filter = ce('input', {type: 'text', placeholder: 'Search realm...', className: 'scan-filter'});
    filter.addEventListener('input', () => {
        my.filter = filter.value.trim().toLocaleLowerCase();
        renderPanel();
    });
    const selectVisible = ce('a', {className: 'scan-link'}, ct('Select visible'));
    selectVisible.addEventListener('click', () => {
        my.rows.forEach((rec, id) => {
            if (rec.row.style.display !== 'none') {
                my.selected.add(id);
            }
        });
        saveManualRealms();
        renderPanel();
    });
    const selectNone = ce('a', {className: 'scan-link'}, ct('Unselect all'));
    selectNone.addEventListener('click', () => {
        my.selected.clear();
        saveManualRealms();
        renderPanel();
    });
    const selectCurrent = ce('a', {className: 'scan-link'}, ct('My realm'));
    selectCurrent.addEventListener('click', () => {
        const realm = Realms.getCurrentRealm();
        if (realm) {
            my.selected.add(realm.connectedId);
            saveManualRealms();
            renderPanel();
        }
    });

    const realmList = ce('div', {className: 'scan-realm-list'});

    const manualBox = ce('div', {className: 'scan-manual'});
    const tools = ce('div', {className: 'scan-tools'}, filter);
    tools.appendChild(selectVisible);
    tools.appendChild(selectNone);
    tools.appendChild(selectCurrent);
    manualBox.appendChild(tools);
    manualBox.appendChild(realmList);

    const optionsBox = ce('div', {className: 'scan-options'});
    optionsBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('What to scan')));

    const currentState = ce('input', {type: 'checkbox', checked: true, disabled: true});
    const currentStateLabel = ce('label', {
        className: 'scan-option scan-option-locked',
        title: 'Always enabled: updates current prices and quantities for each house for search, region medians, and Arbitrage Mode.',
    }, currentState);
    currentStateLabel.appendChild(ct(' Current state (prices for search and arbitrage)'));

    const history = ce('input', {type: 'checkbox'});
    history.addEventListener('change', () => {
        my.history = history.checked;
        Settings.update({scanHistory: my.history});
        renderPanel();
    });
    const historyLabel = ce('label', {
        className: 'scan-option',
        title: 'Writes one file per item with all individual auctions and price history for charts. Very disk-intensive (thousands of files per realm).',
    }, history);
    historyLabel.appendChild(ct(' Save per-item history (slow)'));

    const commodities = ce('input', {type: 'checkbox'});
    commodities.addEventListener('change', () => {
        my.commodities = commodities.checked;
        Settings.update({scanCommodities: my.commodities});
        renderPanel();
    });
    const commoditiesLabel = ce('label', {
        className: 'scan-option',
        title: 'Materials and other stackable items are published once for the entire region. The download is large and slow; not needed for pets or gear.',
    }, commodities);
    commoditiesLabel.appendChild(ct(' Include commodities (stackable materials; large download)'));

    const foreverCommoditiesNote = ce('div', {className: 'scan-option-help'}, ct(
        'In WoW Forever each house downloads its commodities automatically alongside its auctions.'
    ));
    foreverCommoditiesNote.style.display = 'none';

    const clean = ce('input', {type: 'checkbox'});
    clean.addEventListener('change', () => {
        my.clean = clean.checked;
        Settings.update({scanClean: my.clean});
        renderPanel();
    });
    const cleanLabel = ce('label', {
        className: 'scan-option scan-option-danger',
        title: 'Does not delete anything now: only clears previous data for the selected houses right before starting a new scan. To delete right now without scanning, use "Clear saved data".',
    }, clean);
    cleanLabel.appendChild(ct(' Clear old data before scanning'));
    const cleanHelp = ce('div', {className: 'scan-option-help'}, ct(
        'Only when clicking Scan: clears previously saved data for the selected scope right before downloading.'
    ));
    const cleanWarning = ce('div', {className: 'scan-clean-warning'});
    cleanWarning.style.display = 'none';

    const categoriesHeader = ce('div', {className: 'scan-categories-header'});
    categoriesHeader.appendChild(ce('span', {className: 'scan-categories-title'}, ct('Categories')));
    const catAll = ce('a', {className: 'scan-link'}, ct('All'));
    catAll.addEventListener('click', () => {
        if (isBusy()) {
            return;
        }
        const available = getAvailableCategories();
        my.selectedCategories = new Set(available.map(c => c.slug));
        saveStoredCategories(available);
        renderPanel();
    });
    const catNone = ce('a', {className: 'scan-link'}, ct('None'));
    catNone.addEventListener('click', () => {
        if (isBusy()) {
            return;
        }
        my.selectedCategories.clear();
        saveStoredCategories(getAvailableCategories());
        renderPanel();
    });
    const catOnlyPets = ce('a', {className: 'scan-link'}, ct('Pets only'));
    catOnlyPets.addEventListener('click', () => {
        if (isBusy()) {
            return;
        }
        my.selectedCategories = new Set(['pets']);
        saveStoredCategories(getAvailableCategories());
        renderPanel();
    });
    const catLinks = ce('span', {className: 'scan-categories-links'}, catAll);
    catLinks.appendChild(catNone);
    catLinks.appendChild(catOnlyPets);
    categoriesHeader.appendChild(catLinks);

    const categoryList = ce('div', {className: 'scan-category-list'});
    const categoriesHint = ce('div', {className: 'scan-categories-hint'}, ct(
        'Unchecked categories keep previously scanned data.'
    ));
    const lastCategoriesText = ce('div', {className: 'scan-last-categories'});

    optionsBox.appendChild(currentStateLabel);
    optionsBox.appendChild(historyLabel);
    optionsBox.appendChild(commoditiesLabel);
    optionsBox.appendChild(foreverCommoditiesNote);
    optionsBox.appendChild(cleanLabel);
    optionsBox.appendChild(cleanHelp);
    optionsBox.appendChild(cleanWarning);
    optionsBox.appendChild(categoriesHeader);
    optionsBox.appendChild(categoryList);
    optionsBox.appendChild(categoriesHint);
    optionsBox.appendChild(lastCategoriesText);

    const missingDataNotice = ce('div', {className: 'scan-clean-warning'});
    missingDataNotice.style.display = 'none';

    const summary = ce('div', {className: 'scan-summary'});

    const start = ce('button', {className: 'scan-start'}, ct('Scan'));
    start.addEventListener('click', async () => {
        my.error = '';
        my.resultMessage = '';
        resetEta();
        const region = activeRegion();
        const ids = targetIds();
        const catPayload = getCategoryPayload();
        const sendCommodities = hasRegionalCommodities() && my.commodities;
        if (my.clean) {
            const count = targetCount();
            const scopeText = ids === 'all'
                ? `all ${unitPlural()} (${count})`
                : `${count} selected ${count === 1 ? unitSingular() : unitPlural()}`;
            const commText = sendCommodities ? ' and commodities (32512)' : '';
            const catWarn = catPayload !== 'all'
                ? `\n\nWARNING: you have a category filter active. Clearing old data will leave unselected categories empty in those ${unitPlural()}.`
                : '';
            const confirmed = window.confirm(
                `Saved data for ${scopeText}${commText} (state.bin and per-item .bin files) will be deleted before scanning, and region-${region}.bin and deals-${region}.bin will be rebuilt without affecting the other client.\n\nThe search item catalog remains untouched.${catWarn}\n\nDo you want to continue?`
            );
            if (!confirmed) {
                return;
            }
        }
        try {
            await ScanState.start(region, ids, sendCommodities, my.concurrency, my.history, catPayload, my.clean);
        } catch (e) {
            my.error = e instanceof Error ? e.message : String(e);
        }
        await poll();
    });

    const clear = ce('button', {className: 'scan-clear'}, ct('Clear saved data'));
    clear.addEventListener('click', async () => {
        if (isBusy()) {
            return;
        }
        const region = activeRegion();
        const target = getClearTarget();
        if (target.savedRealms === 0 && !target.hasCommodities) {
            return;
        }
        const clientLabel = isForever() ? 'WoW Forever' : 'Retail';
        const scopeDesc = target.realms === 'all'
            ? `ALL saved ${clientLabel} data (${target.savedRealms} ${target.savedRealms === 1 ? unitSingular() : unitPlural()}${target.hasCommodities ? ' + commodities' : ''})`
            : `ONLY the saved data for ${target.savedRealms} selected ${target.savedRealms === 1 ? unitSingular() : unitPlural()}${target.hasCommodities ? ' and commodities (32512)' : ''}`;
        const confirmed = window.confirm(
            `You are about to delete right now (without scanning) ${scopeDesc} inside backend/data (state.bin and per-item .bin files) and rebuild region-${region}.bin and deals-${region}.bin.\n\nData for the other WoW client and the search item catalog remain untouched.\n\nThis action cannot be undone. Continue?`
        );
        if (!confirmed) {
            return;
        }
        my.error = '';
        my.resultMessage = '';
        my.clearStarting = true;
        renderAll();
        syncElapsedTimer();
        try {
            const res = await ScanState.clear(region, target.realms, target.commodities);
            if (my.status) {
                my.status.clearing = res.clearing;
                my.status.clear = res.clear;
            }
            my.wasClearing = true;
            my.clearStarting = false;
            renderAll();
            syncElapsedTimer();
            scheduleNextPoll(400);
        } catch (e) {
            my.clearStarting = false;
            my.error = e instanceof Error ? e.message : String(e);
            renderAll();
            syncElapsedTimer();
            await poll();
        }
    });

    const cancel = ce('button', {className: 'scan-cancel'}, ct('Cancel'));
    cancel.addEventListener('click', async () => {
        my.error = '';
        try {
            await ScanState.cancel();
        } catch (e) {
            my.error = e instanceof Error ? e.message : String(e);
        }
        await poll();
    });
    const close = ce('button', {className: 'scan-close'}, ct('Close'));
    close.addEventListener('click', () => togglePanel(false));
    const actions = ce('div', {className: 'scan-actions'}, start);
    actions.appendChild(clear);
    actions.appendChild(cancel);
    actions.appendChild(close);

    const threads = ce('select', {
        className: 'scan-threads-select',
        title: 'How many realms are downloaded in parallel. If Battle.net rate-limits, the scanner lowers this automatically.',
    });
    THREAD_OPTIONS.forEach(count => {
        threads.appendChild(ce('option', {value: String(count)}, ct(String(count))));
    });
    threads.value = String(my.concurrency);
    threads.addEventListener('change', () => {
        const parsed = parseInt(threads.value, 10);
        if (THREAD_OPTIONS.includes(parsed)) {
            my.concurrency = parsed;
            my.concurrencyCustom = true;
            Settings.update({scanConcurrency: parsed});
            renderPanel();
        }
    });
    const threadsLabel = ce('label', {className: 'scan-threads'}, ct('Threads'));
    threadsLabel.appendChild(threads);

    const barFill = ce('div', {className: 'scan-bar-fill'});
    const bar = ce('div', {className: 'scan-bar'}, barFill);
    bar.style.display = 'none';
    const barRow = ce('div', {className: 'scan-bar-row'}, threadsLabel);
    barRow.appendChild(bar);

    const spinner = ce('span', {className: 'scan-spinner'});
    spinner.style.display = 'none';
    const progressText = ce('div', {className: 'scan-progress-text'});
    const progressMeta = ce('div', {className: 'scan-progress-meta'});
    const progressLines = ce('div', {className: 'scan-progress-lines'}, progressText);
    progressLines.appendChild(progressMeta);
    const progressRow = ce('div', {className: 'scan-progress-row'}, spinner);
    progressRow.appendChild(progressLines);
    progressRow.style.display = 'none';

    const resultText = ce('div', {className: 'scan-result'});
    const errorText = ce('div', {className: 'scan-error'});

    const note = ce('div', {className: 'scan-note'});

    const lastRun = ce('div', {className: 'scan-last-run'});
    const title = ce('h3', {}, ct('Scan Auctions (US)'));

    const tabManualBtn = ce('button', {type: 'button', className: 'scan-tab-btn active'}, ct('Scan'));
    tabManualBtn.addEventListener('click', () => {
        my.tab = 'manual';
        renderPanel();
        renderWatchIndicator();
    });
    const tabAutoDot = ce('span', {className: 'scan-tab-dot'});
    tabAutoDot.style.display = 'none';
    const tabAutoBtn = ce('button', {type: 'button', className: 'scan-tab-btn'}, ct('Auto'));
    tabAutoBtn.appendChild(tabAutoDot);
    tabAutoBtn.addEventListener('click', () => {
        my.tab = 'auto';
        renderPanel();
        renderWatchIndicator();
    });
    const tabsBar = ce('div', {className: 'scan-tabs'}, tabManualBtn);
    tabsBar.appendChild(tabAutoBtn);

    const tabManual = ce('div', {className: 'scan-tab scan-tab-manual'});
    tabManual.appendChild(modeList);
    tabManual.appendChild(manualBox);
    tabManual.appendChild(optionsBox);
    tabManual.appendChild(summary);
    tabManual.appendChild(actions);
    tabManual.appendChild(note);

    const tabAuto = ce('div', {className: 'scan-tab scan-tab-auto'});
    tabAuto.style.display = 'none';

    const autoEnvOverride = ce('div', {className: 'scan-auto-override'});
    autoEnvOverride.style.display = 'none';

    const autoPendingText = ce('span', {className: 'scan-auto-pending-text'});
    const autoScanNowBtn = ce('button', {type: 'button', className: 'scan-start scan-auto-now'}, ct('Scan now'));
    autoScanNowBtn.addEventListener('click', () => {
        startPendingScan();
    });
    const autoPendingBox = ce('div', {className: 'scan-auto-pending'}, autoPendingText);
    autoPendingBox.appendChild(autoScanNowBtn);
    autoPendingBox.style.display = 'none';

    const autoModeBox = ce('div', {className: 'scan-auto-group'});
    autoModeBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Behavior')));
    const autoModeInputs = new Map<AutoScanMode, HTMLInputElement>();
    const autoModeList = ce('div', {className: 'scan-modes scan-auto-modes'});
    AUTO_MODES.forEach(({mode, label}) => {
        const input = ce('input', {type: 'radio', name: 'scan-auto-mode', value: mode});
        input.addEventListener('change', () => {
            persistAutoScan({mode});
        });
        autoModeInputs.set(mode, input);
        const row = ce('label', {}, input);
        row.appendChild(ct(label));
        autoModeList.appendChild(row);
    });
    autoModeBox.appendChild(autoModeList);

    const autoInterval = ce('select', {className: 'scan-auto-select'});
    AUTO_SCAN_INTERVALS.forEach(min => {
        autoInterval.appendChild(ce('option', {value: String(min)}, ct(`Every ${min} min`)));
    });
    autoInterval.addEventListener('change', () => {
        const parsed = parseInt(autoInterval.value, 10);
        if ((AUTO_SCAN_INTERVALS as readonly number[]).includes(parsed)) {
            persistAutoScan({intervalMin: parsed as ResolvedAutoScanSettings['intervalMin']});
        }
    });
    const autoIntervalRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Maximum interval (fallback)')));
    autoIntervalRow.appendChild(autoInterval);

    const makeNumberInput = (min: number, max: number, className: string, title: string) => ce('input', {
        type: 'number',
        min: String(min),
        max: String(max),
        step: '1',
        inputMode: 'numeric',
        className: `scan-auto-number ${className}`,
        title,
    }) as HTMLInputElement;

    const autoExpectedMinute = makeNumberInput(0, 59, 'scan-auto-expected-minute', 'Minute of the hour (0-59) when Blizzard usually publishes. Empty = learned timing.');
    autoExpectedMinute.placeholder = 'auto';
    const autoLeadMinutes = makeNumberInput(0, 30, 'scan-auto-lead', 'Lead minutes: start probing X minutes before the expected minute.');
    const autoMaxWindowMin = makeNumberInput(1, 30, 'scan-auto-window', 'Maximum window in minutes after the expected minute.');
    const autoProbeMin = makeNumberInput(0, 60, 'scan-auto-probe-min', 'Probe interval (minutes).');
    const autoProbeSec = makeNumberInput(0, 59, 'scan-auto-probe-sec', 'Probe interval (seconds).');
    const autoValidationMsg = ce('div', {className: 'scan-auto-validation'});
    autoValidationMsg.style.display = 'none';
    const autoWindowHint = ce('div', {className: 'scan-auto-window-hint'});

    const showValidation = (msg: string) => {
        autoValidationMsg.textContent = msg;
        autoValidationMsg.style.display = msg ? '' : 'none';
    };

    autoExpectedMinute.addEventListener('change', () => {
        const raw = autoExpectedMinute.value.trim();
        if (raw === '') {
            showValidation('');
            persistAutoScan({expectedMinute: null});
            return;
        }
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 59) {
            showValidation('Expected minute must be between 0 and 59.');
            autoExpectedMinute.value = my.autoScan.expectedMinute === null ? '' : String(my.autoScan.expectedMinute);
            return;
        }
        showValidation('');
        persistAutoScan({expectedMinute: parsed});
    });
    autoLeadMinutes.addEventListener('change', () => {
        const parsed = Number(autoLeadMinutes.value);
        if (autoLeadMinutes.value.trim() === '' || !Number.isInteger(parsed) || parsed < 0 || parsed > 30) {
            showValidation('Lead minutes must be between 0 and 30.');
            autoLeadMinutes.value = String(my.autoScan.leadMinutes);
            return;
        }
        showValidation('');
        persistAutoScan({leadMinutes: parsed});
    });
    autoMaxWindowMin.addEventListener('change', () => {
        const parsed = Number(autoMaxWindowMin.value);
        if (autoMaxWindowMin.value.trim() === '' || !Number.isInteger(parsed) || parsed < 1 || parsed > 30) {
            showValidation('Maximum window must be between 1 and 30 minutes.');
            autoMaxWindowMin.value = String(my.autoScan.maxWindowMin);
            return;
        }
        showValidation('');
        persistAutoScan({maxWindowMin: parsed});
    });
    const onProbeIntervalChange = () => {
        const mins = autoProbeMin.value.trim() === '' ? 0 : Number(autoProbeMin.value);
        const secs = autoProbeSec.value.trim() === '' ? 0 : Number(autoProbeSec.value);
        if (!Number.isInteger(mins) || !Number.isInteger(secs) || mins < 0 || secs < 0 || secs > 59) {
            showValidation('Invalid probe interval (seconds 0-59).');
            return;
        }
        const total = mins * 60 + secs;
        if (total < AUTO_SCAN_MIN_PROBE_SEC) {
            showValidation(`Minimum probe interval is ${AUTO_SCAN_MIN_PROBE_SEC}s to avoid API rate limits.`);
            autoProbeMin.value = String(Math.floor(my.autoScan.probeIntervalSec / 60));
            autoProbeSec.value = String(my.autoScan.probeIntervalSec % 60);
            return;
        }
        if (total > AUTO_SCAN_MAX_PROBE_SEC) {
            showValidation(`Maximum probe interval is ${AUTO_SCAN_MAX_PROBE_SEC / 60} min.`);
            autoProbeMin.value = String(Math.floor(my.autoScan.probeIntervalSec / 60));
            autoProbeSec.value = String(my.autoScan.probeIntervalSec % 60);
            return;
        }
        showValidation('');
        if (total !== my.autoScan.probeIntervalSec) {
            persistAutoScan({probeIntervalSec: total});
        }
    };
    const probeInputs = ce('span', {className: 'scan-auto-probe-inputs'}, autoProbeMin);
    probeInputs.appendChild(ct(' min '));
    probeInputs.appendChild(autoProbeSec);
    probeInputs.appendChild(ct(' s'));
    // Minutes and seconds are one value: validate once focus leaves the pair (or on Enter).
    probeInputs.addEventListener('focusout', e => {
        if (!probeInputs.contains(e.relatedTarget as Node | null)) {
            onProbeIntervalChange();
        }
    });
    [autoProbeMin, autoProbeSec].forEach(input => input.addEventListener('keydown', e => {
        if ((e as KeyboardEvent).key === 'Enter') {
            onProbeIntervalChange();
        }
    }));

    const autoTimingBox = ce('div', {className: 'scan-auto-group scan-auto-timing'});
    autoTimingBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Probe window')));
    const expectedRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Expected update minute (0-59)')));
    expectedRow.appendChild(autoExpectedMinute);
    const leadRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Lead minutes (probe earlier)')));
    leadRow.appendChild(autoLeadMinutes);
    const windowRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Max window after (min)')));
    windowRow.appendChild(autoMaxWindowMin);
    const probeRow = ce('div', {className: 'scan-auto-row'}, ce('span', {}, ct('Probe every')));
    probeRow.appendChild(probeInputs);
    autoTimingBox.appendChild(expectedRow);
    autoTimingBox.appendChild(leadRow);
    autoTimingBox.appendChild(windowRow);
    autoTimingBox.appendChild(probeRow);
    autoTimingBox.appendChild(autoWindowHint);
    autoTimingBox.appendChild(autoValidationMsg);

    const autoSentinelBox = ce('div', {className: 'scan-auto-group'});
    autoSentinelBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Sentinel house')));
    const autoSentinelInputs = new Map<AutoScanSentinels, HTMLInputElement>();
    const autoSentinelList = ce('div', {className: 'scan-modes scan-auto-modes'});

    const sentinelCurrentInput = ce('input', {type: 'radio', name: 'scan-auto-sentinels', value: 'current'});
    sentinelCurrentInput.addEventListener('change', () => {
        persistAutoScan({sentinels: 'current'});
    });
    const autoSentinelCurrentText = ce('span', {}, ct('My current realm'));
    const sentinelCurrentLabel = ce('label', {}, sentinelCurrentInput);
    sentinelCurrentLabel.appendChild(autoSentinelCurrentText);
    autoSentinelInputs.set('current', sentinelCurrentInput);

    const sentinelAllInput = ce('input', {type: 'radio', name: 'scan-auto-sentinels', value: 'all'});
    sentinelAllInput.addEventListener('change', () => {
        persistAutoScan({sentinels: 'all'});
    });
    const autoSentinelAllText = ce('span', {}, ct('All scanned realms'));
    const sentinelAllLabel = ce('label', {}, sentinelAllInput);
    sentinelAllLabel.appendChild(autoSentinelAllText);
    autoSentinelInputs.set('all', sentinelAllInput);

    autoSentinelList.appendChild(sentinelCurrentLabel);
    autoSentinelList.appendChild(sentinelAllLabel);

    const sentinelRulesetsInput = ce('input', {type: 'radio', name: 'scan-auto-sentinels', value: 'rulesets'});
    sentinelRulesetsInput.addEventListener('change', () => {
        persistAutoScan({sentinels: 'rulesets'});
    });
    const sentinelRulesetsLabel = ce('label', {}, sentinelRulesetsInput);
    sentinelRulesetsLabel.appendChild(ct('Selected rulesets only'));
    autoSentinelInputs.set('rulesets', sentinelRulesetsInput);
    autoSentinelList.appendChild(sentinelRulesetsLabel);
    autoSentinelBox.appendChild(autoSentinelList);

    const autoRulesetsOptionWrap = ce('div', {className: 'scan-auto-rulesets'});
    const autoRulesetChecks = new Map<ForeverRulesetSlug, HTMLInputElement>();
    FOREVER_RULESET_DEFS.forEach(def => {
        const check = ce('input', {type: 'checkbox', value: def.slug, name: 'scan-auto-ruleset'}) as HTMLInputElement;
        const label = ce('label', {className: 'scan-auto-ruleset'}, check);
        label.appendChild(ct(def.upcoming ? `${def.label} (coming soon)` : def.label));
        if (def.upcoming) {
            check.disabled = true;
            check.checked = false;
            label.classList.add('disabled');
            label.title = 'Not yet available (Blizzard has not published Hardcore auction houses yet).';
        } else {
            const slug = def.slug as ForeverRulesetSlug;
            autoRulesetChecks.set(slug, check);
            check.addEventListener('change', () => {
                const next = new Set(my.autoScan.rulesets);
                if (check.checked) {
                    next.add(slug);
                } else {
                    next.delete(slug);
                }
                const ordered = ACTIVE_FOREVER_RULESET_SLUGS.filter(s => next.has(s));
                persistAutoScan({rulesets: [...ordered]});
            });
        }
        autoRulesetsOptionWrap.appendChild(label);
    });
    const autoRulesetsHint = ce('small', {className: 'scan-auto-rulesets-hint'});
    autoRulesetsOptionWrap.appendChild(autoRulesetsHint);
    autoSentinelBox.appendChild(autoRulesetsOptionWrap);

    const autoNotifyBox = ce('div', {className: 'scan-auto-group scan-auto-notify-box'});
    autoNotifyBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Alerts & sound')));

    const autoNotifyPermBadge = ce('span', {className: 'scan-auto-perm-badge'}, ct('Pending'));
    const autoNotifyPermBtn = ce('button', {
        type: 'button',
        className: 'scan-auto-perm-btn',
    }, ct('Allow notifications'));
    autoNotifyPermBtn.addEventListener('click', async () => {
        unlockAudioContext();
        my.autoNotifyTestFeedback = '';
        if (typeof window === 'undefined' || !('Notification' in window)) {
            renderPanel();
            return;
        }
        try {
            const perm = await Notification.requestPermission();
            if (perm === 'granted') {
                my.autoNotifyTestFeedback = 'Permission granted. Native notifications are ready.';
                await persistAutoScan({notifyBrowser: true});
            } else if (perm === 'denied') {
                my.autoNotifyTestFeedback = 'Permission blocked in the browser.';
                renderPanel();
                renderWatchIndicator();
            } else {
                my.autoNotifyTestFeedback = 'Permission still pending.';
                renderPanel();
                renderWatchIndicator();
            }
        } catch {
            renderPanel();
            renderWatchIndicator();
        }
    });
    const autoNotifyPermRow = ce('div', {className: 'scan-auto-perm-row'});
    autoNotifyPermRow.appendChild(ce('span', {className: 'scan-auto-perm-label'}, ct('Windows / browser permission:')));
    autoNotifyPermRow.appendChild(autoNotifyPermBadge);
    autoNotifyPermRow.appendChild(autoNotifyPermBtn);
    const autoNotifyPermHelp = ce('small', {className: 'scan-auto-perm-help'});
    autoNotifyPermHelp.style.display = 'none';

    const autoNotifyCheck = ce('input', {type: 'checkbox', name: 'scan-auto-notify-browser'}) as HTMLInputElement;
    autoNotifyCheck.addEventListener('change', async () => {
        unlockAudioContext();
        my.autoNotifyTestFeedback = '';
        if (autoNotifyCheck.checked && getNotificationPermissionState() === 'default') {
            try {
                const perm = await Notification.requestPermission();
                if (perm !== 'granted') {
                    autoNotifyCheck.checked = false;
                    await persistAutoScan({notifyBrowser: false});
                    return;
                }
            } catch {
                autoNotifyCheck.checked = false;
                await persistAutoScan({notifyBrowser: false});
                return;
            }
        }
        await persistAutoScan({notifyBrowser: autoNotifyCheck.checked});
    });
    const autoNotifyLabel = ce('label', {className: 'scan-auto-notify'}, autoNotifyCheck);
    autoNotifyLabel.appendChild(ct('Native notification with sound (works in background)'));

    const autoNotifySoundCheck = ce('input', {type: 'checkbox', name: 'scan-auto-notify-sound'}) as HTMLInputElement;
    autoNotifySoundCheck.addEventListener('change', () => {
        unlockAudioContext();
        my.autoNotifyTestFeedback = '';
        persistAutoScan({notifySound: autoNotifySoundCheck.checked});
    });
    const autoNotifySoundLabel = ce('label', {className: 'scan-auto-notify'}, autoNotifySoundCheck);
    autoNotifySoundLabel.appendChild(ct('Fallback sound (short browser beep)'));

    const autoNotifyVolume = ce('input', {
        type: 'range',
        name: 'scan-auto-notify-volume',
        min: '0',
        max: '100',
        step: '5',
        className: 'scan-auto-notify-volume',
    }) as HTMLInputElement;
    const autoNotifyVolumeValue = ce('span', {className: 'scan-auto-notify-volume-val'}, ct('70%'));
    autoNotifyVolume.addEventListener('input', () => {
        const val = parseInt(autoNotifyVolume.value, 10);
        if (Number.isFinite(val)) {
            autoNotifyVolumeValue.textContent = `${val}%`;
        }
    });
    autoNotifyVolume.addEventListener('change', () => {
        unlockAudioContext();
        const val = parseInt(autoNotifyVolume.value, 10);
        if (Number.isFinite(val)) {
            persistAutoScan({notifyVolume: val});
        }
    });
    const autoNotifyVolumeRow = ce('label', {className: 'scan-auto-volume-row'}, ce('span', {}, ct('Beep volume')));
    autoNotifyVolumeRow.appendChild(autoNotifyVolume);
    autoNotifyVolumeRow.appendChild(autoNotifyVolumeValue);

    const autoNotifyTestBtn = ce('button', {
        type: 'button',
        className: 'scan-auto-test-notify',
    }, ct('Test notification'));
    autoNotifyTestBtn.addEventListener('click', () => {
        unlockAudioContext();
        const perm = getNotificationPermissionState();
        const productLabel = isForever() ? 'WoW Forever' : 'Retail';
        let sentNative = false;
        if (my.autoScan.notifyBrowser && perm === 'granted') {
            sentNative = fireNativeNotification(
                `Goblin Exchange (${productLabel}) — Test`,
                'Test alert: you will receive native notifications when Blizzard publishes new data.',
                `goblin-test-${Date.now()}`,
            );
        }
        const playedSound = my.autoScan.notifySound && my.autoScan.notifyVolume > 0
            ? playNotificationBeep(my.autoScan.notifyVolume)
            : false;

        if (sentNative && playedSound) {
            my.autoNotifyTestFeedback = 'Test native notification and sound sent.';
        } else if (sentNative) {
            my.autoNotifyTestFeedback = 'Test native notification sent.';
        } else if (playedSound) {
            if (my.autoScan.notifyBrowser && perm === 'default') {
                my.autoNotifyTestFeedback = 'Sound played. Click "Allow notifications" to enable native alerts as well.';
            } else if (my.autoScan.notifyBrowser && perm === 'denied') {
                my.autoNotifyTestFeedback = 'Sound played (native notifications are blocked in the browser).';
            } else {
                my.autoNotifyTestFeedback = 'Test sound played.';
            }
        } else if (my.autoScan.notifyBrowser && perm === 'default') {
            my.autoNotifyTestFeedback = 'Permission pending: click "Allow notifications" first or enable the fallback sound.';
        } else if (my.autoScan.notifyBrowser && perm === 'denied') {
            my.autoNotifyTestFeedback = 'Notifications are blocked in the browser.';
        } else {
            my.autoNotifyTestFeedback = 'Enable native notification or fallback sound (volume > 0) to test.';
        }
        renderPanel();
    });
    const autoNotifyFeedback = ce('div', {className: 'scan-auto-notify-feedback'});
    autoNotifyFeedback.style.display = 'none';
    const autoNotifyActions = ce('div', {className: 'scan-auto-notify-actions'}, autoNotifyTestBtn);

    autoNotifyBox.appendChild(autoNotifyPermRow);
    autoNotifyBox.appendChild(autoNotifyPermHelp);
    autoNotifyBox.appendChild(autoNotifyLabel);
    autoNotifyBox.appendChild(autoNotifySoundLabel);
    autoNotifyBox.appendChild(autoNotifyVolumeRow);
    autoNotifyBox.appendChild(autoNotifyActions);
    autoNotifyBox.appendChild(autoNotifyFeedback);

    const autoStatusLine = ce('div', {className: 'scan-auto-status'});
    const autoErrorLine = ce('div', {className: 'scan-error scan-auto-error'});
    autoErrorLine.style.display = 'none';

    const autoProbeBtn = ce('button', {type: 'button', className: 'scan-start'}, ct('Check now'));
    autoProbeBtn.addEventListener('click', async () => {
        const regionCode = activeRegion();
        const sameRegionBusy = (isRunning() && my.status?.scan?.region === regionCode)
            || (isClearing() && my.status?.clear?.region === regionCode);
        if (my.probingRegions.has(regionCode) || sameRegionBusy) {
            return;
        }
        my.probingRegions.add(regionCode);
        my.error = '';
        renderPanel();
        renderWatchIndicator();
        try {
            await ScanState.probe(regionCode);
        } catch (e) {
            my.error = e instanceof Error ? e.message : String(e);
        } finally {
            my.probingRegions.delete(regionCode);
            await poll();
        }
    });
    const autoCloseBtn = ce('button', {type: 'button', className: 'scan-close'}, ct('Close'));
    autoCloseBtn.addEventListener('click', () => togglePanel(false));
    const autoActions = ce('div', {className: 'scan-actions'}, autoProbeBtn);
    autoActions.appendChild(autoCloseBtn);

    const autoNote = ce('div', {className: 'scan-note'}, ct(
        'Uses conditional probing (If-Modified-Since) on the sentinel house without downloading or parsing data if Blizzard has not published updates. Runs in the background even when the tab is closed.'
    ));

    tabAuto.appendChild(autoEnvOverride);
    tabAuto.appendChild(autoPendingBox);
    tabAuto.appendChild(autoModeBox);
    tabAuto.appendChild(autoTimingBox);
    tabAuto.appendChild(autoIntervalRow);
    tabAuto.appendChild(autoSentinelBox);
    tabAuto.appendChild(autoNotifyBox);
    tabAuto.appendChild(autoStatusLine);
    tabAuto.appendChild(autoErrorLine);
    tabAuto.appendChild(autoActions);
    tabAuto.appendChild(autoNote);

    panel.appendChild(title);
    panel.appendChild(lastRun);
    panel.appendChild(tabsBar);
    panel.appendChild(missingDataNotice);
    panel.appendChild(tabManual);
    panel.appendChild(tabAuto);
    panel.appendChild(barRow);
    panel.appendChild(progressRow);
    panel.appendChild(resultText);
    panel.appendChild(errorText);

    my.refs = {
        title, lastRun, tabManualBtn, tabAutoBtn, tabAutoDot, tabManual, tabAuto,
        modeLabels, manualBox, realmList, categoryList, categoriesHint, lastCategoriesText,
        catOnlyPets, commoditiesLabel, foreverCommoditiesNote, missingDataNotice,
        clean, cleanWarning, summary, start, clear, cancel, bar, barFill,
        spinner, progressRow, progressText, progressMeta, resultText, errorText,
        history, commodities, filter, selectCurrent, threads, threadsLabel, barRow, note,
        autoModeInputs, autoInterval, autoExpectedMinute, autoLeadMinutes, autoMaxWindowMin, autoProbeMin, autoProbeSec,
        autoWindowHint, autoValidationMsg,
        autoSentinelInputs, autoSentinelCurrentText, autoSentinelAllText,
        autoRulesetsOptionWrap, autoRulesetChecks, autoRulesetsHint,
        autoNotifyPermBadge, autoNotifyPermBtn, autoNotifyPermHelp,
        autoNotifyCheck, autoNotifySoundCheck, autoNotifyVolume, autoNotifyVolumeValue,
        autoNotifyTestBtn, autoNotifyFeedback,
        autoEnvOverride, autoStatusLine, autoErrorLine,
        autoPendingBox, autoPendingText, autoScanNowBtn, autoProbeBtn,
    };
    rebuildRealmList();
    syncCategoryList();
}

function togglePanel(open?: boolean, targetTab?: PanelTab) {
    const panel = getPanel();
    if (!panel) {
        return;
    }
    const show = open ?? panel.style.display === 'none';
    if (show) {
        hideWatchTooltip();
        if (targetTab) {
            my.tab = targetTab;
        }
        buildPanel();
        panel.style.display = '';
        renderPanel();
        renderWatchIndicator();
        poll();
    } else {
        panel.style.display = 'none';
        renderWatchIndicator();
        scheduleNextPoll();
    }
}

function onFinished(scan: ScanProgress) {
    resetEta();
    const useful = scan.clean || Object.values(scan.realms).some(r => r.state === 'done' && r.outcome !== 'error');
    if (!useful) {
        return;
    }
    Auctions.invalidateCaches();
    document.dispatchEvent(new CustomEvent('undermine:scan-finished'));
    Search.refresh().catch(e => console.error('Could not refresh search after scan', e));
}

function onClearFinished(clear: ClearProgress) {
    if (clear.finishedAt && my.lastHandledClearFinishedAt === clear.finishedAt) {
        return;
    }
    my.lastHandledClearFinishedAt = clear.finishedAt ?? Date.now();

    if (clear.phase === 'error') {
        my.error = clear.error || 'Error clearing saved data.';
        my.resultMessage = '';
    } else {
        my.error = '';
        my.resultMessage = formatClearFinishedMessage(clear);
    }
    Auctions.invalidateCaches();
    document.dispatchEvent(new CustomEvent('undermine:scan-finished'));
    Search.refresh().catch(e => console.error('Could not refresh search after clear', e));
}

async function poll() {
    if (my.pollInFlight) {
        my.pollQueued = true;
        return;
    }
    window.clearTimeout(my.pollTimer);
    my.pollTimer = undefined;
    my.pollNextDelayMs = null;
    my.pollInFlight = true;
    renderWatchIndicator();

    try {
        const status = await ScanState.getStatus(activeRegion());
        const wasRunning = my.wasRunning;
        const wasClearing = my.wasClearing;
        my.status = status;
        my.pollConsecutiveErrors = 0;
        my.pollError = '';
        my.lastPollOkAt = Date.now();
        my.wasRunning = status.running;
        my.wasClearing = !!status.clearing;
        if (my.clearStarting && !status.clearing) {
            my.clearStarting = false;
        }
        if (!my.concurrencyCustom && status.defaults?.concurrency && THREAD_OPTIONS.includes(status.defaults.concurrency)) {
            my.concurrency = status.defaults.concurrency;
        }
        updateSmoothedEta(status.scan);

        if (status.scan && wasRunning && !status.running) {
            onFinished(status.scan);
        }
        if (status.clear && wasClearing && !status.clearing) {
            onClearFinished(status.clear);
        }
        maybeNotifyBrowser(status, wasRunning);
    } catch (e) {
        my.status = undefined;
        my.wasRunning = false;
        my.wasClearing = false;
        my.clearStarting = false;
        my.pollConsecutiveErrors++;
        my.pollError = 'Could not contact the local scan server.';
        resetEta();
        const strip = getStrip();
        if (strip) {
            strip.style.display = 'none';
        }
        my.error = my.pollError;
        renderPanel();
        syncElapsedTimer();
        my.pollInFlight = false;
        scheduleNextPoll(POLL_ERROR_RETRY);
        return;
    }

    if (my.error === 'Could not contact the local scan server.') {
        my.error = '';
    }
    my.pollInFlight = false;
    renderAll();
    syncElapsedTimer();

    if (my.pollQueued) {
        my.pollQueued = false;
        if (!document.hidden || isBusy() || isAutoActiveAnyRegion()) {
            poll();
            return;
        }
    }
    scheduleNextPoll();
}

/**
 * Sets up the Scan button, panel, auto-watch indicator and status strip.
 */
export function init() {
    const button = getButton();
    if (!button) {
        return;
    }
    loadScanSettings(activeProduct());
    const unlockOnce = () => {
        unlockAudioContext();
    };
    document.addEventListener('pointerdown', unlockOnce, {once: true, passive: true});
    document.addEventListener('keydown', unlockOnce, {once: true, passive: true});
    button.addEventListener('click', event => {
        event.stopPropagation();
        togglePanel();
    });

    const watchPill = getWatchPill();
    if (watchPill) {
        watchPill.addEventListener('click', event => {
            event.stopPropagation();
            hideWatchTooltip();
            if (isPanelOpen() && my.tab === 'auto') {
                togglePanel(false);
            } else {
                togglePanel(true, 'auto');
            }
        });
        watchPill.addEventListener('mouseenter', () => showWatchTooltip());
        watchPill.addEventListener('mouseleave', () => hideWatchTooltip());
        watchPill.addEventListener('focus', () => showWatchTooltip());
        watchPill.addEventListener('blur', () => hideWatchTooltip());
    }

    if (typeof navigator !== 'undefined' && navigator.permissions && typeof navigator.permissions.query === 'function') {
        navigator.permissions.query({name: 'notifications' as PermissionName}).then(permStatus => {
            permStatus.addEventListener('change', () => {
                renderPanel();
                renderWatchIndicator();
            });
        }).catch(() => {
            // Browser does not allow querying notifications permission.
        });
    }

    getPanel()?.addEventListener('click', event => event.stopPropagation());
    getStrip()?.addEventListener('click', () => togglePanel(true));
    document.addEventListener('click', () => togglePanel(false));
    document.addEventListener('undermine:close-scan', () => togglePanel(false));
    document.addEventListener('undermine:open-scan', () => togglePanel(true));
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            hideWatchTooltip();
            togglePanel(false);
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            hideWatchTooltip();
            syncElapsedTimer();
            scheduleNextPoll();
        } else {
            syncElapsedTimer();
            renderPanel();
            renderWatchIndicator();
            if (isBusy() || isPanelOpen() || isAutoActiveAnyRegion() || my.pollConsecutiveErrors > 0) {
                poll();
            } else {
                scheduleNextPoll();
            }
        }
    });
    qs('.main .search-bar select.realm-select')?.addEventListener('change', () => {
        renderPanel();
        renderWatchIndicator();
        Settings.flushAsync().then(() => poll()).catch(() => {});
    });
    Realms.registerProductCallback(product => {
        my.categoriesTouched = false;
        my.categoriesSignature = '';
        my.resultMessage = '';
        my.error = '';
        my.filter = '';
        my.autoNotifyTestFeedback = '';
        loadScanSettings(product);
        if (my.refs) {
            my.refs.filter.value = '';
            rebuildRealmList();
            syncCategoryList();
        }
        renderAll();
        poll();
    });

    renderWatchIndicator();
    poll();
}
