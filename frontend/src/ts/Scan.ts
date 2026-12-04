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
    {classId: 17, slug: 'pets', name: 'Mascotas de duelo'},
    {classId: 4, slug: 'armor', name: 'Armadura'},
    {classId: 2, slug: 'weapons', name: 'Armas'},
    {classId: 20, slug: 'housing', name: 'Vivienda / Decoracion'},
    {classId: 7, slug: 'tradegoods', name: 'Objetos comerciables'},
    {classId: 0, slug: 'consumables', name: 'Consumibles'},
    {classId: 3, slug: 'gems', name: 'Gemas'},
    {classId: 9, slug: 'recipes', name: 'Recetas'},
    {classId: 1, slug: 'containers', name: 'Contenedores'},
    {classId: 8, slug: 'enhancements', name: 'Mejoras de objeto'},
    {classId: 19, slug: 'profession', name: 'Profesion'},
    {classId: 16, slug: 'glyphs', name: 'Glifos'},
    {classId: 12, slug: 'quest', name: 'Mision'},
    {classId: 15, slug: 'miscellaneous', name: 'Miscelanea'},
];

const FALLBACK_CATEGORIES_FOREVER: ScanCategoryDef[] = [
    {classId: 2, slug: 'weapons', name: 'Armas'},
    {classId: 4, slug: 'armor', name: 'Armadura'},
    {classId: 1, slug: 'containers', name: 'Contenedores'},
    {classId: 11, slug: 'quiver', name: 'Carcajes'},
    {classId: 6, slug: 'projectile', name: 'Proyectiles'},
    {classId: 0, slug: 'consumables', name: 'Consumibles'},
    {classId: 7, slug: 'tradegoods', name: 'Objetos comerciables'},
    {classId: 9, slug: 'recipes', name: 'Recetas'},
    {classId: 12, slug: 'quest', name: 'Mision'},
    {classId: 15, slug: 'miscellaneous', name: 'Miscelanea'},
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
    {mode: 'off', label: 'Off (no comprobar automaticamente)'},
    {mode: 'notify', label: 'Solo avisar cuando haya datos nuevos'},
    {mode: 'scan', label: 'Avisar y escanear automaticamente'},
];

const MODES: {mode: Mode, label: () => string}[] = [
    {mode: 'all', label: () => {
        if (isForever()) {
            const active = activeConnectedRealms().length;
            const total = connectedRealms().length;
            return total > active
                ? `Todos los mercados activos (${active}; omite Hardcore)`
                : `Todos los mercados (${total})`;
        }
        return `Todos los reinos (${connectedRealms().length})`;
    }},
    {mode: 'current', label: () => {
        const realm = Realms.getCurrentRealm();
        if (isForever()) {
            return realm ? `Solo mi mercado actual (${realm.name})` : 'Solo mi mercado actual (elige un mercado arriba)';
        }
        return realm ? `Solo mi reino actual (${realm.name})` : 'Solo mi reino actual (elige un reino arriba a la izquierda)';
    }},
    {mode: 'unscanned', label: () => 'Solo los que nunca se han escaneado'},
    {mode: 'stale', label: () => 'Los que nunca se escanearon o tienen mas de 1 hora'},
    {mode: 'manual', label: () => 'Seleccion manual'},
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
    return isForever() ? 'mercado' : 'reino';
}

function unitPlural(): string {
    return isForever() ? 'mercados' : 'reinos';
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
        return `${targetRegion === 'usf' ? 'mercado' : 'reino'} #${id}`;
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
    renderPanel();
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
        return 'todas las categorias';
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
        return 'hace menos de 1 min';
    }
    if (delta < 2 * MS_HOUR) {
        return `hace ${Math.round(delta / MS_MINUTE)} min`;
    }
    if (delta < 48 * MS_HOUR) {
        return `hace ${Math.round(delta / MS_HOUR)} h`;
    }

    return `hace ${Math.round(delta / (24 * MS_HOUR))} dias`;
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
        return `${pending.houses.length} ${pending.houses.length === 1 ? (isF ? 'mercado' : 'reino') : (isF ? 'mercados' : 'reinos')}`;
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
    return !!auto && (auto.mode !== 'off' || (auto.minutes ?? 0) > 0);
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
                        `Goblin Exchange (${productLabel}) — Datos nuevos`,
                        `Blizzard publicó datos nuevos en ${houseLabel}.`,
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
                    `Goblin Exchange (${productLabel}) — Escaneo automático`,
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
        return `${clientTag}Todavia no hay datos: pulsa Scan para escanear ${unitPlural()}.`;
    }

    const lastCats = formatCategoryList(cov.lastCategories);
    const catsSuffix = lastCats && cov.lastCategories !== 'all' ? ` (ultima pasada: ${lastCats})` : '';
    const lastPart = lastAt ? ` Ultimo escaneo: ${formatLocalDateTime(lastAt)} (${ago(lastAt)})` : '';

    return `${clientTag}Datos escaneados: ${cov.scanned} de ${cov.total} ${unitPlural()}.${lastPart}${catsSuffix}.`;
}

function realmTimeInfo(id: number): {text: string; title: string} {
    const scan: ScanProgress|null|undefined = my.status?.scan;
    const live = scan && !FINISHED_PHASES.includes(scan.phase) ? scan.realms[id] : undefined;
    if (live) {
        switch (live.state) {
            case 'pending':
                return {text: 'en cola', title: 'Pendiente de escaneo'};
            case 'running':
                return live.step === 'processing'
                    ? {text: 'procesando...', title: 'Procesando subastas descargadas'}
                    : {text: 'descargando...', title: 'Descargando subastas de Battle.net'};
            case 'done':
                if (live.outcome === 'error') {
                    return {text: 'error', title: live.detail || 'Error durante el escaneo'};
                }
                break;
        }
    }
    const rec = coverage()?.realms[id];
    const realm = Realms.getRealm(id);
    if (!rec?.at) {
        if (realm?.upcoming) {
            return {text: 'aún sin salir', title: 'Hardcore aún no tiene subastas publicadas.'};
        }
        return {text: 'nunca escaneado', title: `Este ${unitSingular()} aun no tiene datos guardados.`};
    }
    const parts = [`Escaneado: ${formatLocalDateTime(rec.at)}`];
    if (rec.snapshot) {
        parts.push(`Snapshot Blizzard: ${formatLocalDateTime(rec.snapshot)}`);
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
    const uSing = scanIsForever ? 'mercado' : 'reino';
    const uPlur = scanIsForever ? 'mercados' : 'reinos';

    if (scan.stage === 'cleaning' || (scan.phase === 'starting' && scan.cleanProgress)) {
        const cp = scan.cleanProgress;
        if (cp && cp.total > 0) {
            const pct = Math.min(100, Math.round(cp.done / cp.total * 100));
            const shown = Math.min(cp.total, cp.done + (cp.done < cp.total ? 1 : 0));
            const realmName = realmLabelById(cp.currentId);
            const realmPart = realmName ? ` (${realmName})` : '';
            const stageLine = cp.stage === 'updating-state'
                ? 'Actualizando estado global antes de escanear...'
                : `Borrando datos antiguos: ${uSing} ${shown} de ${cp.total} (${pct}%)${realmPart}...`;
            const metaLine = `Archivos: ${cp.filesRemoved.toLocaleString()} · Liberado: ${formatBytes(cp.bytesFreed)} · Transcurrido: ${elapsedLabel}`;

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
            stageLine: scan.message || 'Borrando datos antiguos...',
            metaLine: `Transcurrido: ${elapsedLabel}`,
            stripLine: 'Borrando datos antiguos... ',
        };
    }

    if (scan.phase === 'starting' || scan.stage === 'authenticating') {
        const stageLine = scan.stage === 'authenticating'
            ? 'Autenticando con Battle.net...'
            : (scan.message || 'Preparando escaneo...');

        return {
            pct: 100,
            indeterminate: true,
            stageLine,
            metaLine: `Transcurrido: ${elapsedLabel}`,
            stripLine: `${stageLine} `,
        };
    }

    if (scan.phase === 'deals' || scan.stage === 'rebuilding') {
        const stageLine = 'Reconstruyendo region y ofertas (deals)...';
        const metaLine = `${scanIsForever ? 'Mercados' : 'Reinos'} procesados: ${scan.done}/${scan.total} · Transcurrido: ${elapsedLabel}`;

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
        activityParts.push(`descargando ${downloading.slice(0, 2).join(', ')}${extra}`);
    }
    if (processing.length) {
        const extra = processing.length > 2 ? ` +${processing.length - 2}` : '';
        activityParts.push(`procesando ${processing.slice(0, 2).join(', ')}${extra}`);
    }

    let stageLine = `Escaneando: ${scan.done} de ${scan.total} ${uPlur} (${pct}%)`;
    if (scan.cancelled) {
        stageLine += ' — cancelando, terminando en curso...';
    } else if (activityParts.length) {
        stageLine += ` — ${activityParts.join(' · ')}`;
    }

    const etaMs = getDisplayedEtaMs(scan);
    const metaParts = [`Transcurrido: ${elapsedLabel}`];
    if (!scan.cancelled) {
        if (etaMs !== null) {
            metaParts.push(`Restante aprox.: ~${formatDuration(etaMs, true)}`);
        } else if (scan.total > 0 && scan.done < scan.total) {
            metaParts.push('Calculando tiempo restante...');
        }
    }
    if (scan.concurrency) {
        metaParts.push(`${scan.concurrency} hilo(s)`);
    }

    const stripEta = etaMs !== null ? ` · ~${formatDuration(etaMs, true)} restante` : '';
    const stripLine = `Escaneando ${scan.done}/${scan.total} (${pct}%)${stripEta}. `;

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
    const uSing = clear.region === 'usf' ? 'mercado' : 'reino';

    if (clear.stage === 'rebuilding-deals' || clear.phase === 'rebuilding') {
        const stageLine = 'Reconstruyendo region y ofertas (deals)...';
        const metaLine = `Archivos eliminados: ${clear.filesRemoved.toLocaleString()} · Liberado: ${freedLabel} · Transcurrido: ${elapsedLabel}`;

        return {
            pct: 100,
            indeterminate: true,
            stageLine,
            metaLine,
            stripLine: `Borrando datos: reconstruyendo region/deals (${elapsedLabel})... `,
        };
    }

    if (clear.stage === 'updating-state') {
        const stageLine = 'Actualizando indice y estado global...';
        const metaLine = `Archivos eliminados: ${clear.filesRemoved.toLocaleString()} · Liberado: ${freedLabel} · Transcurrido: ${elapsedLabel}`;

        return {
            pct: 100,
            indeterminate: true,
            stageLine,
            metaLine,
            stripLine: `Borrando datos: actualizando estado global (${elapsedLabel})... `,
        };
    }

    if (clear.total > 0) {
        const pct = Math.min(100, Math.round(clear.done / clear.total * 100));
        const shown = Math.min(clear.total, clear.done + (clear.done < clear.total ? 1 : 0));
        const realmName = realmLabelById(clear.currentId);
        const realmPart = realmName ? ` (${realmName})` : '';
        const stageLine = `Borrando datos: ${uSing} ${shown} de ${clear.total} (${pct}%)${realmPart}...`;
        const metaLine = `Archivos eliminados: ${clear.filesRemoved.toLocaleString()} · Liberado: ${freedLabel} · Transcurrido: ${elapsedLabel}`;

        return {
            pct,
            indeterminate: false,
            stageLine,
            metaLine,
            stripLine: `Borrando datos: ${uSing} ${shown} de ${clear.total} (${pct}%) · ${freedLabel} liberados. `,
        };
    }

    return {
        pct: 100,
        indeterminate: true,
        stageLine: clear.message || 'Borrando datos guardados...',
        metaLine: `Transcurrido: ${elapsedLabel}`,
        stripLine: `Borrando datos guardados (${elapsedLabel})... `,
    };
}

function formatClearFinishedMessage(clear: ClearProgress): string {
    const durationMs = Math.max(0, (clear.finishedAt ?? Date.now()) - clear.startedAt);
    const durLabel = formatClearDuration(durationMs);
    if (clear.removedIds.length === 0) {
        return `No habia archivos guardados que borrar (estado actualizado en ${durLabel}).`;
    }
    const count = clear.removedIds.length;
    const isF = clear.region === 'usf';
    const noun = count === 1 ? (isF ? 'mercado' : 'reino') : (isF ? 'mercados' : 'reinos');
    const freed = formatBytes(clear.bytesFreed);

    return `Datos borrados: ${count} ${noun}, ${freed} liberados, en ${durLabel}.`;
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
            strip.appendChild(ct(' Borrando datos guardados... '));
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
                title: `Datos nuevos detectados en ${describePendingHouses(pending)} (${formatLocalTime(pending.at)})`,
            }, ct('Datos nuevos'));
            strip.appendChild(badge);
            strip.appendChild(ct(` (${describePendingHouses(pending)}) `));
            const nowBtn = ce('button', {
                type: 'button',
                className: 'scan-strip-now',
                disabled: busy,
            }, ct('Escanear ahora'));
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
            ? 'El Arbitrage Mode compara todos los mercados/rulesets ya escaneados de WoW Forever.'
            : 'El Arbitrage Mode solo compara los reinos ya escaneados.'
    )));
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
        button.textContent = clear && clear.total > 0 ? `Borrando ${clear.done}/${clear.total}` : 'Borrando...';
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
            button.appendChild(ce('span', {className: 'scan-btn-badge'}, ct('Datos nuevos')));
            button.title = `Datos nuevos detectados en ${describePendingHouses(pending)} (${formatLocalTime(pending.at)})`;
        } else {
            delete button.dataset.pending;
            if (wrap) {
                delete wrap.dataset.pending;
            }
            button.title = 'Escanear subastas desde Battle.net';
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
        ? (currentLabel ? `Mi mercado actual (${currentLabel})` : 'Mi mercado actual')
        : (currentLabel ? `Mi reino actual (${currentLabel})` : 'Mi reino actual');
    refs.autoSentinelAllText.textContent = forever
        ? 'Todos los mercados escaneados'
        : 'Todos los reinos escaneados';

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
        ? 'Elige "Solo los rulesets elegidos" para activar la seleccion.'
        : (my.autoScan.rulesets.length === 0 ? 'Ningun ruleset elegido: no se vigilara ningun mercado.' : '');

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
        refs.autoWindowHint.textContent = 'Sin minuto esperado: se usa el comportamiento aprendido (intervalo adaptativo con el maximo como respaldo).';
    } else {
        const m = my.autoScan.expectedMinute;
        const from = padTwo(m - my.autoScan.leadMinutes);
        const to = padTwo(m + my.autoScan.maxWindowMin);
        refs.autoWindowHint.textContent = `Sondeara cada ${formatProbeStepLabel(my.autoScan.probeIntervalSec)} entre los minutos :${from} y :${to} de cada hora (esperado :${padTwo(m)}), hasta detectar el cambio.`;
    }

    const permState = getNotificationPermissionState();
    refs.autoNotifyPermBadge.dataset.state = permState;
    switch (permState) {
        case 'granted':
            refs.autoNotifyPermBadge.textContent = 'Permitido';
            break;
        case 'denied':
            refs.autoNotifyPermBadge.textContent = 'Bloqueado';
            break;
        case 'default':
            refs.autoNotifyPermBadge.textContent = 'Pendiente';
            break;
        default:
            refs.autoNotifyPermBadge.textContent = 'No soportado';
            break;
    }
    refs.autoNotifyPermBtn.style.display = permState === 'default' ? '' : 'none';
    refs.autoNotifyPermHelp.style.display = (permState === 'denied' || permState === 'unsupported') ? '' : 'none';
    refs.autoNotifyPermHelp.textContent = permState === 'denied'
        ? 'Notificaciones bloqueadas en el navegador. Habilítalas desde el icono de candado/ajustes del sitio en la barra de direcciones.'
        : (permState === 'unsupported' ? 'Este navegador no soporta la API de notificaciones nativas; puedes usar el sonido de respaldo.' : '');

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
        refs.autoEnvOverride.textContent = `Override activo por variable de entorno AUTO_SCAN_MINUTES=${auto.envOverrideMinutes} min.`;
    } else {
        refs.autoEnvOverride.style.display = 'none';
        refs.autoEnvOverride.textContent = '';
    }

    if (pending && backendAvailable) {
        refs.autoPendingBox.style.display = '';
        refs.autoPendingText.textContent = `Datos nuevos detectados en ${describePendingHouses(pending)} (${formatLocalTime(pending.at)}).`;
        refs.autoScanNowBtn.disabled = busy;
    } else {
        refs.autoPendingBox.style.display = 'none';
    }

    const lastDataAt = lastGlobalScanAt(cov);
    if (!backendAvailable) {
        refs.autoStatusLine.textContent = 'Faltan los datos del juego para este cliente.';
    } else if (probingHere) {
        refs.autoStatusLine.textContent = 'Comprobando cambios en Battle.net...';
    } else if (effectiveMode === 'off' && !(auto?.envOverrideMinutes && auto.envOverrideMinutes > 0)) {
        refs.autoStatusLine.textContent = 'Deteccion automatica desactivada.';
    } else {
        const probeText = auto?.lastProbeAt
            ? `${formatLocalTime(auto.lastProbeAt)} (${ago(auto.lastProbeAt)})`
            : 'nunca';
        let nextText = '—';
        if (auto?.nextAt) {
            nextText = formatLocalExactTime(auto.nextAt);
        } else if (auto && auto.credentialsConfigured === false) {
            nextText = 'faltan credenciales';
        } else if (auto?.lastProbeOutcome === 'no-data' || (cov && cov.scanned === 0)) {
            nextText = 'haz un primer escaneo';
        }
        const dataText = lastDataAt ? ago(lastDataAt) : 'sin datos';
        refs.autoStatusLine.textContent = `Último sondeo: ${probeText} — Próximo: ${nextText} — Datos: ${dataText}`;
    }

    if (auto?.lastError) {
        refs.autoErrorLine.style.display = '';
        refs.autoErrorLine.textContent = `Ultimo error de sondeo: ${auto.lastError}`;
    } else {
        refs.autoErrorLine.style.display = 'none';
        refs.autoErrorLine.textContent = '';
    }

    refs.autoProbeBtn.disabled = controlsDisabled || probingHere || (cov !== undefined && cov.scanned === 0);
    refs.autoProbeBtn.textContent = probingHere ? 'Comprobando...' : 'Comprobar ahora';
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
        ? 'Escanear subastas (US — WoW Forever)'
        : 'Escanear subastas (US — Retail)';
    refs.tabManualBtn.classList.toggle('active', my.tab === 'manual');
    refs.tabAutoBtn.classList.toggle('active', my.tab === 'auto');
    refs.tabManual.style.display = my.tab === 'manual' ? '' : 'none';
    refs.tabAuto.style.display = my.tab === 'auto' ? '' : 'none';

    refs.filter.placeholder = forever ? 'Buscar ruleset o faccion...' : 'Buscar reino...';
    refs.selectCurrent.textContent = forever ? 'Mi mercado' : 'Mi reino';

    refs.catOnlyPets.style.display = forever ? 'none' : '';
    refs.commoditiesLabel.style.display = regionalComm ? '' : 'none';
    refs.foreverCommoditiesNote.style.display = regionalComm ? 'none' : '';

    if (!backendAvailable) {
        refs.missingDataNotice.style.display = '';
        refs.missingDataNotice.textContent = forever
            ? 'Faltan los datos del juego de WoW Forever (backend/game/forever/items.all.json). Copia los datos generados de Forever para habilitar el escaneo.'
            : 'Faltan los datos del juego de Retail (backend/game/mainline/items.all.json).';
    } else {
        refs.missingDataNotice.style.display = 'none';
        refs.missingDataNotice.textContent = '';
    }

    const lastAt = lastGlobalScanAt(cov);
    if (cov && lastAt) {
        let text = `Ultimo escaneo: ${formatLocalDateTime(lastAt)} (${ago(lastAt)}) — ${cov.scanned}/${cov.total} ${unitPlural()}`;
        if (regionalComm && cov.commodities?.at) {
            text += `; commodities: ${formatLocalShort(cov.commodities.at)}`;
        }
        refs.lastRun.textContent = text;
        refs.lastRun.title = (regionalComm && cov.commodities?.at)
            ? `Commodities: ${formatLocalDateTime(cov.commodities.at)}`
            : formatLocalDateTime(lastAt);
    } else if (cov) {
        refs.lastRun.textContent = 'Ultimo escaneo: nunca (sin datos guardados).';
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
        refs.threads.title = `Cuantos ${unitPlural()} se procesan a la vez (por defecto ${my.status.defaults.concurrency} segun ${my.status.defaults.cpus} nucleos de CPU, tope 6). Si Battle.net limita, el escaner baja este numero solo.`;
    }

    my.categoryChecks.forEach((input, slug) => {
        input.disabled = busy;
        input.checked = my.selectedCategories.has(slug);
    });

    const catPayload = getCategoryPayload();
    const isFilteredCategories = catPayload !== 'all';

    refs.categoriesHint.textContent = my.clean
        ? `Con "Borrar datos antiguos" activo, las categorias desmarcadas quedaran vacias en los ${unitPlural()} escaneados.`
        : `Las categorias desmarcadas conservan los datos ya escaneados del ${unitSingular()}.`;

    if (my.clean) {
        let warn = `Se borraran state.bin y los archivos .bin por item de los ${unitPlural()} seleccionados` +
            (regionalComm && my.commodities ? ' y commodities (32512)' : '') +
            ` antes de escanear, y se reconstruiran region-${regionCode}.bin y deals-${regionCode}.bin sin afectar al otro cliente. El catalogo de items del buscador se mantiene intacto.`;
        if (isFilteredCategories) {
            warn += ` Atencion: tienes un filtro de categorias activo; las categorias no seleccionadas quedaran vacias en esos ${unitPlural()}.`;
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
    refs.lastCategoriesText.textContent = lastCatsLabel ? `Ultima pasada: ${lastCatsLabel}.` : '';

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
    const modeNote = my.history ? 'con historial por item' : 'modo rapido';
    const catNote = catPayload === 'all' ? 'todas las categorias' : `${catPayload.length} cat.`;
    const cleanNote = my.clean ? ', borrando datos antiguos' : '';
    const threadsNote = ` (${modeNote}, ${catNote}${cleanNote}, ${my.concurrency} hilos)`;
    if (noCategories) {
        refs.summary.textContent = 'Selecciona al menos una categoria para escanear.';
    } else {
        const commSuffix = regionalComm && my.commodities ? ' y las commodities' : '';
        refs.summary.textContent = my.mode === 'manual' ?
            `${my.selected.size} ${unitSingular()}(s) seleccionado(s)${threadsNote}.` :
            `Se escanearan ${count} ${unitSingular()}(s)${commSuffix}${threadsNote}.`;
    }
    const effectiveCommodities = regionalComm && my.commodities;
    refs.start.disabled = busy || !backendAvailable || noCategories || (count === 0 && !effectiveCommodities);
    refs.start.textContent = running ? 'Escaneando...' : 'Escanear';

    const clearTarget = getClearTarget();
    const hasAnythingToClear = clearTarget.savedRealms > 0 || clearTarget.hasCommodities;
    const nounOne = unitSingular();
    const nounMany = unitPlural();
    const clearScopeText = clearTarget.realms === 'all'
        ? `todos los datos guardados de ${forever ? 'WoW Forever' : 'Retail'} (${clearTarget.savedRealms} ${clearTarget.savedRealms === 1 ? nounOne : nounMany}${clearTarget.hasCommodities ? ' + commodities' : ''})`
        : `solo ${clearTarget.savedRealms} ${clearTarget.savedRealms === 1 ? nounOne : nounMany} seleccionado(s)${clearTarget.hasCommodities ? ' + commodities' : ''}`;
    let clearButtonLabel = 'Borrar datos guardados';
    if (clearing) {
        clearButtonLabel = 'Borrando...';
    } else if (hasAnythingToClear) {
        if (clearTarget.realms === 'all') {
            if (clearTarget.savedRealms > 0) {
                clearButtonLabel = `Borrar datos guardados (todos: ${clearTarget.savedRealms}${clearTarget.hasCommodities ? ' + comm.' : ''})`;
            } else {
                clearButtonLabel = 'Borrar datos guardados (commodities)';
            }
        } else if (clearTarget.savedRealms > 0) {
            const noun = clearTarget.savedRealms === 1 ? nounOne : nounMany;
            clearButtonLabel = clearTarget.hasCommodities
                ? `Borrar datos guardados (${clearTarget.savedRealms} selec. + comm.)`
                : `Borrar datos guardados (${clearTarget.savedRealms} ${noun})`;
        } else {
            clearButtonLabel = 'Borrar datos guardados (commodities)';
        }
    }
    refs.clear.disabled = busy || !hasAnythingToClear;
    refs.clear.textContent = clearButtonLabel;
    refs.clear.title = hasAnythingToClear
        ? `Borra ahora mismo sin escanear: ${clearScopeText}. No afecta al otro cliente de WoW. El catalogo de items se mantiene intacto.`
        : 'Borra datos guardados ahora mismo sin escanear (no hay datos guardados en el alcance actual).';

    refs.cancel.style.display = running ? '' : 'none';
    refs.cancel.disabled = !!scan?.cancelled;
    refs.cancel.textContent = scan?.cancelled ? 'Cancelando...' : 'Cancelar';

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
            refs.progressText.textContent = 'Iniciando borrado de datos guardados...';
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
        ? 'En WoW Forever cada mercado descarga subastas y commodities de su casa. El Arbitrage Mode compara todos los mercados/rulesets escaneados. Sin cambios = Blizzard aun no publico datos nuevos.'
        : 'El Arbitrage Mode (y la busqueda en cada reino) solo usa los reinos ya escaneados. Escanea mas reinos para ampliar la comparacion. Sin cambios = Blizzard aun no publico datos nuevos.';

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
    const unit = scan.region === 'usf' ? 'mercado(s)' : 'reino(s)';
    const base = `${results.length - errors} ${unit} escaneado(s)` +
        (unchanged ? ` (${unchanged} sin cambios: ya estaban al dia)` : '') +
        (errors ? `, ${errors} con error` : '') + ` en ${formatDuration(durationMs)}${catTag}.`;
    const prefix = scan.triggeredBy === 'auto' ? 'Escaneo automatico' : 'Escaneo';

    switch (scan.phase) {
        case 'cancelled':
            return `${prefix} cancelado. ${base}` + (scan.message ? ` ${scan.message}` : '');
        case 'error':
            return scan.message || 'El escaneo fallo.';
        default:
            return `${prefix} completado. ${base}` + (scan.message ? ` ${scan.message}` : '');
    }
}

function renderAll() {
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

    if (document.hidden) {
        if (isBusy()) {
            my.pollTimer = window.setTimeout(poll, delayOverride ?? POLL_HIDDEN_BUSY);
        } else if (isAutoActiveAnyRegion()) {
            my.pollTimer = window.setTimeout(poll, delayOverride ?? POLL_HIDDEN_AUTO);
        }
        return;
    }

    if (delayOverride !== undefined) {
        my.pollTimer = window.setTimeout(poll, delayOverride);
        return;
    }

    if (isBusy()) {
        my.pollTimer = window.setTimeout(poll, POLL_ACTIVE);
    } else if (isPanelOpen()) {
        my.pollTimer = window.setTimeout(poll, POLL_IDLE_OPEN);
    } else if (isAutoActiveAnyRegion()) {
        my.pollTimer = window.setTimeout(poll, POLL_IDLE_AUTO);
    }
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

    const filter = ce('input', {type: 'text', placeholder: 'Buscar reino...', className: 'scan-filter'});
    filter.addEventListener('input', () => {
        my.filter = filter.value.trim().toLocaleLowerCase();
        renderPanel();
    });
    const selectVisible = ce('a', {className: 'scan-link'}, ct('Marcar visibles'));
    selectVisible.addEventListener('click', () => {
        my.rows.forEach((rec, id) => {
            if (rec.row.style.display !== 'none') {
                my.selected.add(id);
            }
        });
        saveManualRealms();
        renderPanel();
    });
    const selectNone = ce('a', {className: 'scan-link'}, ct('Desmarcar todos'));
    selectNone.addEventListener('click', () => {
        my.selected.clear();
        saveManualRealms();
        renderPanel();
    });
    const selectCurrent = ce('a', {className: 'scan-link'}, ct('Mi reino'));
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
    optionsBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Que escanear')));

    const currentState = ce('input', {type: 'checkbox', checked: true, disabled: true});
    const currentStateLabel = ce('label', {
        className: 'scan-option scan-option-locked',
        title: 'Siempre activo: actualiza los precios y cantidades actuales de cada mercado para busqueda, medianas de region y Arbitrage Mode.',
    }, currentState);
    currentStateLabel.appendChild(ct(' Estado actual (precios para busqueda y arbitraje)'));

    const history = ce('input', {type: 'checkbox'});
    history.addEventListener('change', () => {
        my.history = history.checked;
        Settings.update({scanHistory: my.history});
        renderPanel();
    });
    const historyLabel = ce('label', {
        className: 'scan-option',
        title: 'Escribe un archivo por item con todas las subastas individuales y el historial de precios para graficos. Muy lento en disco (miles de archivos por reino).',
    }, history);
    historyLabel.appendChild(ct(' Guardar historial por item (lento)'));

    const commodities = ce('input', {type: 'checkbox'});
    commodities.addEventListener('change', () => {
        my.commodities = commodities.checked;
        Settings.update({scanCommodities: my.commodities});
        renderPanel();
    });
    const commoditiesLabel = ce('label', {
        className: 'scan-option',
        title: 'Materiales y otros items apilables se publican una sola vez para toda la region. La descarga es grande y lenta; no hace falta para mascotas ni equipo.',
    }, commodities);
    commoditiesLabel.appendChild(ct(' Incluir commodities (materiales apilables; descarga grande)'));

    const foreverCommoditiesNote = ce('div', {className: 'scan-option-help'}, ct(
        'En WoW Forever las commodities de cada casa se descargan automaticamente junto con sus subastas.'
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
        title: 'No borra nada ahora: solo limpia los datos previos de los mercados elegidos justo antes de iniciar un nuevo escaneo. Para borrar ahora sin escanear, usa el boton "Borrar datos guardados".',
    }, clean);
    cleanLabel.appendChild(ct(' Borrar datos antiguos antes de escanear'));
    const cleanHelp = ce('div', {className: 'scan-option-help'}, ct(
        'Solo al pulsar Escanear: limpia los datos previos elegidos justo antes de descargar.'
    ));
    const cleanWarning = ce('div', {className: 'scan-clean-warning'});
    cleanWarning.style.display = 'none';

    const categoriesHeader = ce('div', {className: 'scan-categories-header'});
    categoriesHeader.appendChild(ce('span', {className: 'scan-categories-title'}, ct('Categorias')));
    const catAll = ce('a', {className: 'scan-link'}, ct('Todas'));
    catAll.addEventListener('click', () => {
        if (isBusy()) {
            return;
        }
        const available = getAvailableCategories();
        my.selectedCategories = new Set(available.map(c => c.slug));
        saveStoredCategories(available);
        renderPanel();
    });
    const catNone = ce('a', {className: 'scan-link'}, ct('Ninguna'));
    catNone.addEventListener('click', () => {
        if (isBusy()) {
            return;
        }
        my.selectedCategories.clear();
        saveStoredCategories(getAvailableCategories());
        renderPanel();
    });
    const catOnlyPets = ce('a', {className: 'scan-link'}, ct('Solo pets'));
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
        'Las categorias desmarcadas conservan los datos ya escaneados.'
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

    const start = ce('button', {className: 'scan-start'}, ct('Escanear'));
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
                ? `todos los ${unitPlural()} (${count})`
                : `${count} ${unitSingular()}(s) seleccionado(s)`;
            const commText = sendCommodities ? ' y commodities (32512)' : '';
            const catWarn = catPayload !== 'all'
                ? `\n\nATENCION: tienes un filtro de categorias activo. Al borrar los datos antiguos, las categorias no seleccionadas quedaran vacias en esos ${unitPlural()}.`
                : '';
            const confirmed = window.confirm(
                `Se borraran los datos guardados de ${scopeText}${commText} (state.bin y archivos .bin por item) antes de escanear, y se reconstruiran region-${region}.bin y deals-${region}.bin sin afectar al otro cliente.\n\nEl catalogo de items del buscador se mantiene intacto.${catWarn}\n\nDeseas continuar?`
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

    const clear = ce('button', {className: 'scan-clear'}, ct('Borrar datos guardados'));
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
            ? `TODOS los datos guardados de ${clientLabel} (${target.savedRealms} ${target.savedRealms === 1 ? unitSingular() : unitPlural()}${target.hasCommodities ? ' + commodities' : ''})`
            : `SOLO los datos guardados de ${target.savedRealms} ${target.savedRealms === 1 ? unitSingular() : unitPlural()} seleccionado(s)${target.hasCommodities ? ' y commodities (32512)' : ''}`;
        const confirmed = window.confirm(
            `Vas a borrar ahora mismo (sin escanear) ${scopeDesc} dentro de backend/data (state.bin y archivos .bin por item) y reconstruir region-${region}.bin y deals-${region}.bin.\n\nLos datos del otro cliente de WoW y el catalogo de items del buscador se mantienen intactos.\n\nEsta accion no se puede deshacer. Continuar?`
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

    const cancel = ce('button', {className: 'scan-cancel'}, ct('Cancelar'));
    cancel.addEventListener('click', async () => {
        my.error = '';
        try {
            await ScanState.cancel();
        } catch (e) {
            my.error = e instanceof Error ? e.message : String(e);
        }
        await poll();
    });
    const close = ce('button', {className: 'scan-close'}, ct('Cerrar'));
    close.addEventListener('click', () => togglePanel(false));
    const actions = ce('div', {className: 'scan-actions'}, start);
    actions.appendChild(clear);
    actions.appendChild(cancel);
    actions.appendChild(close);

    const threads = ce('select', {
        className: 'scan-threads-select',
        title: 'Cuantos reinos se descargan a la vez. Si Battle.net limita, el escaner baja este numero solo.',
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
    const threadsLabel = ce('label', {className: 'scan-threads'}, ct('Hilos'));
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
    const title = ce('h3', {}, ct('Escanear subastas (US)'));

    const tabManualBtn = ce('button', {type: 'button', className: 'scan-tab-btn active'}, ct('Escanear'));
    tabManualBtn.addEventListener('click', () => {
        my.tab = 'manual';
        renderPanel();
    });
    const tabAutoDot = ce('span', {className: 'scan-tab-dot'});
    tabAutoDot.style.display = 'none';
    const tabAutoBtn = ce('button', {type: 'button', className: 'scan-tab-btn'}, ct('Automático'));
    tabAutoBtn.appendChild(tabAutoDot);
    tabAutoBtn.addEventListener('click', () => {
        my.tab = 'auto';
        renderPanel();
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
    const autoScanNowBtn = ce('button', {type: 'button', className: 'scan-start scan-auto-now'}, ct('Escanear ahora'));
    autoScanNowBtn.addEventListener('click', () => {
        startPendingScan();
    });
    const autoPendingBox = ce('div', {className: 'scan-auto-pending'}, autoPendingText);
    autoPendingBox.appendChild(autoScanNowBtn);
    autoPendingBox.style.display = 'none';

    const autoModeBox = ce('div', {className: 'scan-auto-group'});
    autoModeBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Comportamiento')));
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
        autoInterval.appendChild(ce('option', {value: String(min)}, ct(`Cada ${min} min`)));
    });
    autoInterval.addEventListener('change', () => {
        const parsed = parseInt(autoInterval.value, 10);
        if ((AUTO_SCAN_INTERVALS as readonly number[]).includes(parsed)) {
            persistAutoScan({intervalMin: parsed as ResolvedAutoScanSettings['intervalMin']});
        }
    });
    const autoIntervalRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Intervalo maximo (respaldo)')));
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

    const autoExpectedMinute = makeNumberInput(0, 59, 'scan-auto-expected-minute', 'Minuto de la hora (0-59) en que Blizzard suele publicar. Vacio = comportamiento aprendido.');
    autoExpectedMinute.placeholder = 'auto';
    const autoLeadMinutes = makeNumberInput(0, 30, 'scan-auto-lead', 'Minutos de ventaja: empezar a sondear X minutos antes del minuto esperado.');
    const autoMaxWindowMin = makeNumberInput(1, 30, 'scan-auto-window', 'Ventana maxima en minutos despues del minuto esperado.');
    const autoProbeMin = makeNumberInput(0, 60, 'scan-auto-probe-min', 'Intervalo de sondeo (minutos).');
    const autoProbeSec = makeNumberInput(0, 59, 'scan-auto-probe-sec', 'Intervalo de sondeo (segundos).');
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
            showValidation('El minuto esperado debe estar entre 0 y 59.');
            autoExpectedMinute.value = my.autoScan.expectedMinute === null ? '' : String(my.autoScan.expectedMinute);
            return;
        }
        showValidation('');
        persistAutoScan({expectedMinute: parsed});
    });
    autoLeadMinutes.addEventListener('change', () => {
        const parsed = Number(autoLeadMinutes.value);
        if (autoLeadMinutes.value.trim() === '' || !Number.isInteger(parsed) || parsed < 0 || parsed > 30) {
            showValidation('Los minutos de ventaja deben estar entre 0 y 30.');
            autoLeadMinutes.value = String(my.autoScan.leadMinutes);
            return;
        }
        showValidation('');
        persistAutoScan({leadMinutes: parsed});
    });
    autoMaxWindowMin.addEventListener('change', () => {
        const parsed = Number(autoMaxWindowMin.value);
        if (autoMaxWindowMin.value.trim() === '' || !Number.isInteger(parsed) || parsed < 1 || parsed > 30) {
            showValidation('La ventana maxima debe estar entre 1 y 30 minutos.');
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
            showValidation('Intervalo de sondeo invalido (segundos 0-59).');
            return;
        }
        const total = mins * 60 + secs;
        if (total < AUTO_SCAN_MIN_PROBE_SEC) {
            showValidation(`El intervalo de sondeo minimo es ${AUTO_SCAN_MIN_PROBE_SEC}s para no abusar de la API.`);
            autoProbeMin.value = String(Math.floor(my.autoScan.probeIntervalSec / 60));
            autoProbeSec.value = String(my.autoScan.probeIntervalSec % 60);
            return;
        }
        if (total > AUTO_SCAN_MAX_PROBE_SEC) {
            showValidation(`El intervalo de sondeo maximo es ${AUTO_SCAN_MAX_PROBE_SEC / 60} min.`);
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
    autoTimingBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Ventana de sondeo')));
    const expectedRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Minuto esperado de actualizacion (0-59)')));
    expectedRow.appendChild(autoExpectedMinute);
    const leadRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Minutos de ventaja (sondear antes)')));
    leadRow.appendChild(autoLeadMinutes);
    const windowRow = ce('label', {className: 'scan-auto-row'}, ce('span', {}, ct('Ventana maxima despues (min)')));
    windowRow.appendChild(autoMaxWindowMin);
    const probeRow = ce('div', {className: 'scan-auto-row'}, ce('span', {}, ct('Sondear cada')));
    probeRow.appendChild(probeInputs);
    autoTimingBox.appendChild(expectedRow);
    autoTimingBox.appendChild(leadRow);
    autoTimingBox.appendChild(windowRow);
    autoTimingBox.appendChild(probeRow);
    autoTimingBox.appendChild(autoWindowHint);
    autoTimingBox.appendChild(autoValidationMsg);

    const autoSentinelBox = ce('div', {className: 'scan-auto-group'});
    autoSentinelBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Casa centinela')));
    const autoSentinelInputs = new Map<AutoScanSentinels, HTMLInputElement>();
    const autoSentinelList = ce('div', {className: 'scan-modes scan-auto-modes'});

    const sentinelCurrentInput = ce('input', {type: 'radio', name: 'scan-auto-sentinels', value: 'current'});
    sentinelCurrentInput.addEventListener('change', () => {
        persistAutoScan({sentinels: 'current'});
    });
    const autoSentinelCurrentText = ce('span', {}, ct('Mi reino actual'));
    const sentinelCurrentLabel = ce('label', {}, sentinelCurrentInput);
    sentinelCurrentLabel.appendChild(autoSentinelCurrentText);
    autoSentinelInputs.set('current', sentinelCurrentInput);

    const sentinelAllInput = ce('input', {type: 'radio', name: 'scan-auto-sentinels', value: 'all'});
    sentinelAllInput.addEventListener('change', () => {
        persistAutoScan({sentinels: 'all'});
    });
    const autoSentinelAllText = ce('span', {}, ct('Todos los reinos escaneados'));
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
    sentinelRulesetsLabel.appendChild(ct('Solo los rulesets elegidos'));
    autoSentinelInputs.set('rulesets', sentinelRulesetsInput);
    autoSentinelList.appendChild(sentinelRulesetsLabel);
    autoSentinelBox.appendChild(autoSentinelList);

    const autoRulesetsOptionWrap = ce('div', {className: 'scan-auto-rulesets'});
    const autoRulesetChecks = new Map<ForeverRulesetSlug, HTMLInputElement>();
    FOREVER_RULESET_DEFS.forEach(def => {
        const check = ce('input', {type: 'checkbox', value: def.slug, name: 'scan-auto-ruleset'}) as HTMLInputElement;
        const label = ce('label', {className: 'scan-auto-ruleset'}, check);
        label.appendChild(ct(def.upcoming ? `${def.label} (proximamente)` : def.label));
        if (def.upcoming) {
            check.disabled = true;
            check.checked = false;
            label.classList.add('disabled');
            label.title = 'Aun no disponible (Blizzard todavia no publica casas de subastas de Hardcore).';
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
    autoNotifyBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Avisos y sonido')));

    const autoNotifyPermBadge = ce('span', {className: 'scan-auto-perm-badge'}, ct('Pendiente'));
    const autoNotifyPermBtn = ce('button', {
        type: 'button',
        className: 'scan-auto-perm-btn',
    }, ct('Permitir notificaciones'));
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
                my.autoNotifyTestFeedback = 'Permiso concedido. Las notificaciones nativas están listas.';
                await persistAutoScan({notifyBrowser: true});
            } else if (perm === 'denied') {
                my.autoNotifyTestFeedback = 'Permiso bloqueado en el navegador.';
                renderPanel();
            } else {
                my.autoNotifyTestFeedback = 'Permiso aún pendiente.';
                renderPanel();
            }
        } catch {
            renderPanel();
        }
    });
    const autoNotifyPermRow = ce('div', {className: 'scan-auto-perm-row'});
    autoNotifyPermRow.appendChild(ce('span', {className: 'scan-auto-perm-label'}, ct('Permiso de Windows / navegador:')));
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
    autoNotifyLabel.appendChild(ct('Notificación nativa con sonido (funciona en segundo plano)'));

    const autoNotifySoundCheck = ce('input', {type: 'checkbox', name: 'scan-auto-notify-sound'}) as HTMLInputElement;
    autoNotifySoundCheck.addEventListener('change', () => {
        unlockAudioContext();
        my.autoNotifyTestFeedback = '';
        persistAutoScan({notifySound: autoNotifySoundCheck.checked});
    });
    const autoNotifySoundLabel = ce('label', {className: 'scan-auto-notify'}, autoNotifySoundCheck);
    autoNotifySoundLabel.appendChild(ct('Sonido de respaldo (beep corto en navegador)'));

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
    const autoNotifyVolumeRow = ce('label', {className: 'scan-auto-volume-row'}, ce('span', {}, ct('Volumen del beep')));
    autoNotifyVolumeRow.appendChild(autoNotifyVolume);
    autoNotifyVolumeRow.appendChild(autoNotifyVolumeValue);

    const autoNotifyTestBtn = ce('button', {
        type: 'button',
        className: 'scan-auto-test-notify',
    }, ct('Probar notificación'));
    autoNotifyTestBtn.addEventListener('click', () => {
        unlockAudioContext();
        const perm = getNotificationPermissionState();
        const productLabel = isForever() ? 'WoW Forever' : 'Retail';
        let sentNative = false;
        if (my.autoScan.notifyBrowser && perm === 'granted') {
            sentNative = fireNativeNotification(
                `Goblin Exchange (${productLabel}) — Prueba`,
                'Aviso de prueba: recibirás notificaciones nativas cuando Blizzard publique datos nuevos.',
                `goblin-test-${Date.now()}`,
            );
        }
        const playedSound = my.autoScan.notifySound && my.autoScan.notifyVolume > 0
            ? playNotificationBeep(my.autoScan.notifyVolume)
            : false;

        if (sentNative && playedSound) {
            my.autoNotifyTestFeedback = 'Notificación nativa y sonido de prueba enviados.';
        } else if (sentNative) {
            my.autoNotifyTestFeedback = 'Notificación nativa de prueba enviada.';
        } else if (playedSound) {
            if (my.autoScan.notifyBrowser && perm === 'default') {
                my.autoNotifyTestFeedback = 'Sonido reproducido. Pulsa "Permitir notificaciones" para activar también el aviso nativo.';
            } else if (my.autoScan.notifyBrowser && perm === 'denied') {
                my.autoNotifyTestFeedback = 'Sonido reproducido (notificaciones nativas bloqueadas en el navegador).';
            } else {
                my.autoNotifyTestFeedback = 'Sonido de prueba reproducido.';
            }
        } else if (my.autoScan.notifyBrowser && perm === 'default') {
            my.autoNotifyTestFeedback = 'Permiso pendiente: pulsa "Permitir notificaciones" primero o activa el sonido de respaldo.';
        } else if (my.autoScan.notifyBrowser && perm === 'denied') {
            my.autoNotifyTestFeedback = 'Las notificaciones están bloqueadas en el navegador.';
        } else {
            my.autoNotifyTestFeedback = 'Activa la notificación nativa o el sonido de respaldo (volumen > 0) para probar.';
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

    const autoProbeBtn = ce('button', {type: 'button', className: 'scan-start'}, ct('Comprobar ahora'));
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
        try {
            await ScanState.probe(regionCode);
        } catch (e) {
            my.error = e instanceof Error ? e.message : String(e);
        } finally {
            my.probingRegions.delete(regionCode);
            await poll();
        }
    });
    const autoCloseBtn = ce('button', {type: 'button', className: 'scan-close'}, ct('Cerrar'));
    autoCloseBtn.addEventListener('click', () => togglePanel(false));
    const autoActions = ce('div', {className: 'scan-actions'}, autoProbeBtn);
    autoActions.appendChild(autoCloseBtn);

    const autoNote = ce('div', {className: 'scan-note'}, ct(
        'Usa sondeo condicional (If-Modified-Since) sobre la casa centinela sin descargar ni parsear los datos si Blizzard no publico cambios. Funciona en segundo plano incluso con la pestana cerrada.'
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

function togglePanel(open?: boolean) {
    const panel = getPanel();
    if (!panel) {
        return;
    }
    const show = open ?? panel.style.display === 'none';
    if (show) {
        buildPanel();
        panel.style.display = '';
        renderPanel();
        poll();
    } else {
        panel.style.display = 'none';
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
        my.error = clear.error || 'Error al borrar los datos guardados.';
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
    my.pollInFlight = true;

    try {
        const status = await ScanState.getStatus(activeRegion());
        const wasRunning = my.wasRunning;
        const wasClearing = my.wasClearing;
        my.status = status;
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
        resetEta();
        const strip = getStrip();
        if (strip) {
            strip.style.display = 'none';
        }
        my.error = 'No se pudo contactar con el servidor local de escaneo.';
        renderPanel();
        syncElapsedTimer();
        my.pollInFlight = false;
        scheduleNextPoll(POLL_ERROR_RETRY);
        return;
    }

    if (my.error === 'No se pudo contactar con el servidor local de escaneo.') {
        my.error = '';
    }
    renderAll();
    syncElapsedTimer();

    my.pollInFlight = false;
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
 * Sets up the Scan button, panel and status strip.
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
    getPanel()?.addEventListener('click', event => event.stopPropagation());
    getStrip()?.addEventListener('click', () => togglePanel(true));
    document.addEventListener('click', () => togglePanel(false));
    document.addEventListener('undermine:close-scan', () => togglePanel(false));
    document.addEventListener('undermine:open-scan', () => togglePanel(true));
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            togglePanel(false);
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            syncElapsedTimer();
            scheduleNextPoll();
        } else {
            syncElapsedTimer();
            renderPanel();
            if (isBusy() || isPanelOpen() || isAutoActiveAnyRegion()) {
                poll();
            } else {
                scheduleNextPoll();
            }
        }
    });
    qs('.main .search-bar select.realm-select')?.addEventListener('change', () => {
        renderPanel();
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

    poll();
}
