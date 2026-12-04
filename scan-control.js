const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const {promisify} = require('util');
const {fork} = require('child_process');
const {getCpuCount, getDefaultConcurrency, mapPool} = require('./backend/src/pool');
const BNet = require('./backend/src/battlenet');
const Categories = require('./backend/src/categories');
const CleanData = require('./backend/src/cleanData');
const CommodityRealm = require('./backend/src/commodityRealm');
const Constants = require('./backend/src/constants');
const DealState = require('./backend/src/dealState');
const RealmState = require('./backend/src/realmState');
const RegionState = require('./backend/src/regionState');
const {
    MIN_PROBE_INTERVAL_SEC,
    MAX_PROBE_INTERVAL_SEC,
    DEFAULT_PROBE_INTERVAL_SEC,
    DEFAULT_LEAD_MINUTES,
    DEFAULT_MAX_WINDOW_MIN,
    isValidExpectedMinute,
    computeNextCheckTimestamp,
} = require('./backend/src/scheduleMath');

const gunzipAsync = promisify(zlib.gunzip);
const api = new BNet();

const ROOT_DIR = __dirname;
const MAIN_JS = path.join(ROOT_DIR, 'backend', 'src', 'main.js');
const REALMS_FILE = path.join(ROOT_DIR, 'backend', 'realms', 'realm-list.json');
const DATA_DIR = path.join(ROOT_DIR, 'backend', 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const HISTORY_FILE = path.join(ROOT_DIR, 'backend', 'scan-history.json');
const SUPPORTED_REGIONS = [api.REGION_US, api.REGION_US_FOREVER];

const CANCEL_GRACE_MS = 90 * 1000;
const CPU_COUNT = getCpuCount();
const DEFAULT_CONCURRENCY = getDefaultConcurrency();
const PROBE_CONCURRENCY = 3;
const ALLOWED_INTERVAL_MINS = [5, 10, 15, 30, 60];
const ACTIVE_FOREVER_RULESETS = Constants.FOREVER_RULESETS
    .filter(r => !r.upcoming)
    .map(r => r.slug);
const FOREVER_HOUSE_RULESET_BY_ID = (() => {
    const map = {};
    for (const r of Constants.FOREVER_RULESETS) {
        for (const h of r.houses || []) {
            map[api.encodeForeverHouseId(h.houseId)] = r.slug;
        }
    }
    return map;
})();
const FOREVER_HOUSES_BY_RULESET_FACTION = (() => {
    const map = {};
    for (const r of Constants.FOREVER_RULESETS) {
        if (r.upcoming) {
            continue;
        }
        const byFaction = {};
        for (const h of r.houses || []) {
            if (h.faction) {
                byFaction[h.faction] = api.encodeForeverHouseId(h.houseId);
            }
        }
        map[r.slug] = byFaction;
    }
    return map;
})();
const DEFAULT_AUTO_SCAN = {
    mode: 'notify',
    intervalMin: 15,
    sentinels: 'current',
    rulesets: [...ACTIVE_FOREVER_RULESETS],
    expectedMinute: null,
    leadMinutes: DEFAULT_LEAD_MINUTES,
    probeIntervalSec: DEFAULT_PROBE_INTERVAL_SEC,
    maxWindowMin: DEFAULT_MAX_WINDOW_MIN,
};

const autoMinutes = Math.max(0, parseInt(process.env.AUTO_SCAN_MINUTES || '0', 10) || 0);

function getMinProbeIntervalMs() {
    const raw = parseInt(process.env.AUTO_PROBE_MIN_DELAY_MS || '', 10);
    if (Number.isFinite(raw) && raw >= 50) {
        return raw;
    }
    return 60 * 1000;
}

function getExpectedMinProbeIntervalMs() {
    const raw = parseInt(process.env.AUTO_PROBE_MIN_DELAY_MS || '', 10);
    if (Number.isFinite(raw) && raw >= 50) {
        return raw;
    }
    return MIN_PROBE_INTERVAL_SEC * 1000;
}

function getStartupProbeDelayMs() {
    const raw = parseInt(process.env.AUTO_PROBE_STARTUP_DELAY_MS || '', 10);
    if (Number.isFinite(raw) && raw >= 50) {
        return raw;
    }
    return 2500;
}

let child = null;
let clearing = false;
let rebuildingDealsByRegion = {};
let current = null;
let clearOp = null;
let realmListCache = {mtime: 0, byRegion: {}};
let autoStarted = false;
let cachedSettings = {};

function createAutoRegionState(region) {
    return {
        region,
        product: api.getProduct(region),
        mode: DEFAULT_AUTO_SCAN.mode,
        intervalMin: DEFAULT_AUTO_SCAN.intervalMin,
        sentinels: DEFAULT_AUTO_SCAN.sentinels,
        rulesets: [...ACTIVE_FOREVER_RULESETS],
        expectedMinute: null,
        leadMinutes: DEFAULT_LEAD_MINUTES,
        probeIntervalSec: DEFAULT_PROBE_INTERVAL_SEC,
        maxWindowMin: DEFAULT_MAX_WINDOW_MIN,
        nextAt: null,
        lastProbeAt: null,
        lastProbeOutcome: null,
        lastError: null,
        probing: false,
        sentinelIds: [],
        pendingUpdate: null,
        deferredAutoScan: false,
        configKey: '',
        lastProbeByHouse: {},
        timer: null,
        legacyInterval: null,
    };
}

const autoStateByRegion = {
    [api.REGION_US]: createAutoRegionState(api.REGION_US),
    [api.REGION_US_FOREVER]: createAutoRegionState(api.REGION_US_FOREVER),
};

class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function normalizeRegion(rawRegion) {
    const region = (rawRegion || api.REGION_US).toString().trim().toLowerCase();
    if (!SUPPORTED_REGIONS.includes(region)) {
        throw new ApiError(400, `Region no soportada: ${region}`);
    }

    return region;
}

function getItemsAllPath(product) {
    return path.join(ROOT_DIR, 'backend', 'game', product, 'items.all.json');
}

function getProductAvailability() {
    return {
        [Constants.PRODUCT_MAINLINE]: {
            available: fs.existsSync(getItemsAllPath(Constants.PRODUCT_MAINLINE)),
        },
        [Constants.PRODUCT_FOREVER]: {
            available: fs.existsSync(getItemsAllPath(Constants.PRODUCT_FOREVER)),
        },
    };
}

async function getRegionRealmMeta(region) {
    let stat;
    try {
        stat = await fsp.stat(REALMS_FILE);
    } catch (e) {
        return {ids: [], activeIds: [], byRealmId: {}, rulesetByConnectedId: {}};
    }
    if (stat.mtimeMs !== realmListCache.mtime) {
        try {
            const list = JSON.parse(await fsp.readFile(REALMS_FILE, 'utf8'));
            const byRegion = {};
            for (const reg of SUPPORTED_REGIONS) {
                const seen = new Map();
                const byRealmId = {};
                const rulesetByConnectedId = {};
                for (const realm of Object.values(list)) {
                    if (!realm || realm.region !== reg) {
                        continue;
                    }
                    byRealmId[realm.id] = {
                        connectedId: realm.connectedId,
                        upcoming: !!realm.upcoming,
                    };
                    if (realm.ruleset) {
                        rulesetByConnectedId[realm.connectedId] = String(realm.ruleset);
                    } else if (FOREVER_HOUSE_RULESET_BY_ID[realm.connectedId]) {
                        rulesetByConnectedId[realm.connectedId] = FOREVER_HOUSE_RULESET_BY_ID[realm.connectedId];
                    }
                    if (!seen.has(realm.connectedId)) {
                        seen.set(realm.connectedId, !!realm.upcoming);
                    }
                }
                const ids = [...seen.keys()];
                const activeIds = ids.filter(id => !seen.get(id));
                byRegion[reg] = {ids, activeIds, byRealmId, rulesetByConnectedId};
            }
            realmListCache = {mtime: stat.mtimeMs, byRegion};
        } catch (e) {
            return {ids: [], activeIds: [], byRealmId: {}, rulesetByConnectedId: {}};
        }
    }

    return realmListCache.byRegion[region] || {ids: [], activeIds: [], byRealmId: {}, rulesetByConnectedId: {}};
}

async function getConnectedRealmIds(region = api.REGION_US) {
    const meta = await getRegionRealmMeta(region);

    return meta.ids;
}

async function readHistory() {
    try {
        const parsed = JSON.parse(await fsp.readFile(HISTORY_FILE, 'utf8'));
        parsed.realms ??= {};

        return parsed;
    } catch (e) {
        return {realms: {}};
    }
}

async function readStateSnapshotMs(statePath) {
    try {
        const buf = await gunzipAsync(await fsp.readFile(statePath));
        if (buf.length < 5) {
            return null;
        }
        const sec = buf.readUInt32LE(1);

        return sec > 0 ? sec * 1000 : null;
    } catch (e) {
        return null;
    }
}

async function readBinaryFileVersion(filePath) {
    try {
        const buf = await gunzipAsync(await fsp.readFile(filePath));
        if (buf.length < 1) {
            return null;
        }
        return buf.readUInt8(0);
    } catch (e) {
        return null;
    }
}

async function buildCoverage(region = api.REGION_US) {
    const {ids, activeIds} = await getRegionRealmMeta(region);
    const history = await readHistory();
    const regionHistory = history.byRegion?.[region] || (region === api.REGION_US ? history : {});
    const realms = {};
    let newest = 0;
    let oldest = 0;
    let scanned = 0;
    const activeSet = new Set(activeIds);
    let activeScanned = 0;

    await Promise.all(ids.map(async id => {
        const statePath = path.join(DATA_DIR, String(id), 'state.bin');
        let stat;
        try {
            stat = await fsp.stat(statePath);
        } catch (e) {
            return;
        }
        scanned++;
        if (activeSet.has(id)) {
            activeScanned++;
        }
        const record = history.realms[id];
        const snapshot = record?.snapshot ?? await readStateSnapshotMs(statePath);
        const at = record?.at ?? snapshot ?? Math.round(stat.mtimeMs);
        realms[id] = {
            at,
            snapshot: snapshot ?? null,
            source: record ? 'scan' : 'file',
            outcome: record?.outcome ?? null,
        };
        newest = Math.max(newest, at);
        oldest = oldest ? Math.min(oldest, at) : at;
    }));

    let commodities = null;
    const commRealmId = CommodityRealm.getRealmForRegion(region);
    if (commRealmId) {
        const commStatePath = path.join(DATA_DIR, String(commRealmId), 'state.bin');
        try {
            const stat = await fsp.stat(commStatePath);
            const record = history.realms[commRealmId];
            const snapshot = record?.snapshot ?? await readStateSnapshotMs(commStatePath);
            const at = record?.at ?? snapshot ?? Math.round(stat.mtimeMs);
            commodities = {at, snapshot: snapshot ?? null};
        } catch (e) {
            // Never scanned.
        }
    }

    const fallbackLast = Math.max(newest || 0, commodities?.at || 0) || null;
    const lastScanAt = (scanned > 0 || commodities)
        ? (regionHistory.lastScanAt ?? fallbackLast)
        : null;

    const [dealsFormatVersion, regionFormatVersion] = await Promise.all([
        readBinaryFileVersion(path.join(DATA_DIR, 'global', `deals-${region}.bin`)),
        readBinaryFileVersion(path.join(DATA_DIR, 'global', `region-${region}.bin`)),
    ]);
    const needsDealsRebuild = (scanned > 0 || !!commodities) && (
        (dealsFormatVersion !== null && dealsFormatVersion < DealState.VERSION) ||
        (regionFormatVersion !== null && regionFormatVersion < RegionState.VERSION)
    );

    return {
        region,
        total: ids.length,
        activeTotal: activeIds.length,
        scanned,
        activeScanned,
        newest,
        oldest,
        lastScanAt,
        realms,
        commodities,
        hasRegionalCommodities: CommodityRealm.hasRegionalCommodities(region),
        dealsAt: regionHistory.dealsAt ?? null,
        dealsMinMedianGold: typeof regionHistory.dealsMinMedianGold === 'number' ? regionHistory.dealsMinMedianGold : null,
        dealsFormatVersion,
        regionFormatVersion,
        needsDealsRebuild,
        lastCategories: regionHistory.lastCategories ?? null,
    };
}

function isRunning() {
    return !!child;
}

function formatAutoStatus(region) {
    const st = autoStateByRegion[region];
    const isEnvOverride = autoMinutes > 0 && region === api.REGION_US;
    const effectiveMode = isEnvOverride ? 'scan' : st.mode;
    const effectiveIntervalMin = isEnvOverride ? autoMinutes : st.intervalMin;
    const effectiveSentinels = isEnvOverride ? 'all' : st.sentinels;

    return {
        mode: effectiveMode,
        intervalMin: effectiveIntervalMin,
        sentinels: effectiveSentinels,
        rulesets: [...st.rulesets],
        expectedMinute: st.expectedMinute,
        leadMinutes: st.leadMinutes,
        probeIntervalSec: st.probeIntervalSec,
        maxWindowMin: st.maxWindowMin,
        minutes: isEnvOverride ? autoMinutes : (effectiveMode !== 'off' ? effectiveIntervalMin : 0),
        envOverrideMinutes: isEnvOverride ? autoMinutes : 0,
        nextAt: st.nextAt,
        lastProbeAt: st.lastProbeAt,
        lastProbeOutcome: st.lastProbeOutcome,
        lastError: st.lastError,
        probing: st.probing,
        sentinelIds: [...st.sentinelIds],
        pendingUpdate: st.pendingUpdate ? {...st.pendingUpdate, houses: [...st.pendingUpdate.houses]} : null,
        credentialsConfigured: api.hasCredentials(),
    };
}

async function getStatus(rawRegion = api.REGION_US) {
    const region = normalizeRegion(rawRegion);
    const [usCoverage, usfCoverage] = await Promise.all([
        buildCoverage(api.REGION_US),
        buildCoverage(api.REGION_US_FOREVER),
    ]);
    const coverageByRegion = {
        [api.REGION_US]: usCoverage,
        [api.REGION_US_FOREVER]: usfCoverage,
    };
    const autoByRegion = {
        [api.REGION_US]: formatAutoStatus(api.REGION_US),
        [api.REGION_US_FOREVER]: formatAutoStatus(api.REGION_US_FOREVER),
    };

    return {
        running: isRunning(),
        clearing,
        region,
        scan: current,
        clear: clearOp,
        coverage: coverageByRegion[region],
        coverageByRegion,
        products: getProductAvailability(),
        auto: autoByRegion[region],
        autoByRegion,
        defaults: {concurrency: DEFAULT_CONCURRENCY, cpus: CPU_COUNT},
    };
}

function normalizeConcurrency(value) {
    const parsed = parseInt(value, 10);
    if (!Number.isInteger(parsed)) {
        return DEFAULT_CONCURRENCY;
    }

    return Math.min(12, Math.max(1, parsed));
}

function clearPendingHousesForRegion(region, realms) {
    const st = autoStateByRegion[region];
    if (!st || !st.pendingUpdate) {
        return;
    }
    if (realms === 'all') {
        st.pendingUpdate = null;
        st.deferredAutoScan = false;
        return;
    }
    if (Array.isArray(realms)) {
        const scannedSet = new Set(realms.map(id => Number(id)));
        const remaining = st.pendingUpdate.houses.filter(id => !scannedSet.has(id));
        st.pendingUpdate = remaining.length > 0
            ? {...st.pendingUpdate, houses: remaining}
            : null;
        if (!st.pendingUpdate) {
            st.deferredAutoScan = false;
        }
    }
}

async function start({region: rawRegion, realms, commodities, concurrency, history, categories, clean, triggeredBy = 'manual'}) {
    if (child || clearing) {
        throw new ApiError(409, clearing ? 'Hay una limpieza de datos en curso.' : 'Ya hay un escaneo en curso.');
    }

    const region = normalizeRegion(rawRegion);
    const product = api.getProduct(region);
    if (!fs.existsSync(getItemsAllPath(product))) {
        throw new ApiError(
            400,
            product === Constants.PRODUCT_FOREVER
                ? 'Todavia no estan instalados los datos de juego de WoW Forever (backend/game/forever/items.all.json).'
                : 'Todavia no estan instalados los datos de juego de Retail (backend/game/mainline/items.all.json).'
        );
    }

    const {ids: known, activeIds} = await getRegionRealmMeta(region);
    if (!known.length) {
        throw new ApiError(400, 'Todavia no hay lista de reinos/mercados (backend/realms/realm-list.json).');
    }

    const hasRegionalCommodities = CommodityRealm.hasRegionalCommodities(region);
    const includeCommodities = hasRegionalCommodities && !!commodities;

    let realmsArg;
    if (realms === 'all') {
        if (!activeIds.length) {
            throw new ApiError(400, 'No hay reinos o mercados activos disponibles para escanear.');
        }
        realmsArg = 'all';
    } else if (Array.isArray(realms)) {
        const knownSet = new Set(known);
        const valid = [...new Set(realms.map(id => Number(id)))].filter(id => Number.isInteger(id) && knownSet.has(id));
        if (!valid.length && !includeCommodities) {
            throw new ApiError(400, 'No se indico ningun reino o mercado valido.');
        }
        realmsArg = valid.join(',');
    } else {
        throw new ApiError(400, 'Parametro "realms" invalido.');
    }

    let parsedCategories;
    try {
        parsedCategories = Categories.parseCategories(categories);
    } catch (err) {
        throw new ApiError(400, err.message || 'Parametro "categories" invalido.');
    }
    const categorySpec = parsedCategories ? parsedCategories.slugs : 'all';

    const resolvedConcurrency = normalizeConcurrency(concurrency);
    const args = ['scan', '--region', region, '--realms', realmsArg || 'none', '--concurrency', String(resolvedConcurrency)];
    if (includeCommodities) {
        args.push('--commodities');
    }
    if (history) {
        args.push('--history');
    }
    if (clean) {
        args.push('--clean');
    }
    if (parsedCategories) {
        args.push('--categories', parsedCategories.slugs.join(','));
    }

    clearOp = null;
    clearPendingHousesForRegion(region, realms);
    current = {
        phase: 'starting',
        stage: clean ? 'cleaning' : 'authenticating',
        region,
        triggeredBy: triggeredBy === 'auto' ? 'auto' : 'manual',
        total: 0,
        done: 0,
        current: [],
        startedAt: Date.now(),
        realmsStartedAt: null,
        avgRealmMs: null,
        cleanProgress: null,
        finishedAt: null,
        cancelled: false,
        error: null,
        message: clean ? 'Borrando datos antiguos...' : 'Preparando escaneo...',
        commodities: includeCommodities,
        history: !!history,
        clean: !!clean,
        categories: categorySpec,
        concurrency: resolvedConcurrency,
        realms: {},
    };

    const proc = fork(MAIN_JS, args, {cwd: path.join(ROOT_DIR, 'backend')});
    child = proc;
    let killTimer = null;

    console.log(
        `[scan] Iniciando escaneo${triggeredBy === 'auto' ? ' automatico' : ''} [${region.toUpperCase()}] (${realms === 'all' ? 'todos los mercados activos' : realmsArg.split(',').filter(Boolean).length + ' mercados'}` +
        `${includeCommodities ? ' + commodities' : ''}, ${history ? 'con historial por item' : 'modo rapido'}` +
        `${clean ? ', borrando datos antiguos' : ''}, ` +
        `categorias: ${categorySpec === 'all' ? 'todas' : categorySpec.join(',')}, ${resolvedConcurrency} hilos).`
    );

    proc.on('message', m => {
        if (m && m.type === 'scan-status' && child === proc) {
            current = {...m.status, triggeredBy: triggeredBy === 'auto' ? 'auto' : 'manual'};
        }
    });

    proc.on('error', err => {
        if (child === proc) {
            current.phase = 'error';
            current.message = `No se pudo iniciar el escaner: ${err.message}`;
        }
    });

    proc.on('exit', (code, signal) => {
        clearTimeout(killTimer);
        if (child !== proc) {
            return;
        }
        child = null;
        if (!current.finishedAt) {
            current.finishedAt = Date.now();
        }
        if (current.phase !== 'done' && current.phase !== 'cancelled' && current.phase !== 'error') {
            current.phase = current.cancelled ? 'cancelled' : 'error';
        }
        if (code === 3) {
            current.message = current.message || 'Ya hay otro escaner (main.js) en ejecucion.';
        } else if (current.phase === 'error' && !current.message) {
            current.message = `El escaner termino con error (codigo ${code ?? signal}). Revisa la ventana del servidor.`;
        }
        current.running = false;
        console.log(`[scan] Escaneo terminado: ${current.phase}${current.message ? ' - ' + current.message : ''}`);
        if (autoStarted) {
            scheduleRegion(region).catch(() => {});
            flushDeferredAutoScans().catch(() => {});
        }
    });

    proc.cancel = () => {
        current.cancelled = true;
        try {
            proc.send({action: 'cancel'});
        } catch (e) {
            // Channel closed; the exit handler will clean up.
        }
        clearTimeout(killTimer);
        killTimer = setTimeout(() => {
            if (child === proc) {
                console.log('[scan] El escaner no respondio a la cancelacion, forzando cierre.');
                proc.kill();
            }
        }, CANCEL_GRACE_MS);
    };

    return {started: true};
}

function rebuildDeals(region = api.REGION_US) {
    return new Promise((resolve, reject) => {
        const proc = fork(MAIN_JS, ['deals', region], {cwd: path.join(ROOT_DIR, 'backend')});
        proc.on('error', reject);
        proc.on('exit', (code, signal) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`deals rebuild failed (${code ?? signal})`));
            }
        });
    });
}

async function rebuildDealsNow(rawRegion = api.REGION_US) {
    const region = normalizeRegion(rawRegion);
    if (rebuildingDealsByRegion[region]) {
        return rebuildingDealsByRegion[region];
    }
    if (child || clearing) {
        throw new ApiError(409, 'Hay un escaneo o limpieza en curso; el indice de deals se actualizara al terminar.');
    }
    const product = api.getProduct(region);
    if (!fs.existsSync(getItemsAllPath(product))) {
        throw new ApiError(400, `Faltan los datos de catalogo para ${product}.`);
    }
    if (!fs.existsSync(REALMS_FILE)) {
        throw new ApiError(400, 'Todavia no hay lista de reinos escaneada.');
    }

    const promise = rebuildDeals(region)
        .then(() => ({ok: true, region, dealsMinMedianGold: 0}))
        .finally(() => {
            delete rebuildingDealsByRegion[region];
        });
    rebuildingDealsByRegion[region] = promise;
    return promise;
}

async function clear({region: rawRegion, realms, commodities, onFinished} = {}) {
    if (child || clearing) {
        throw new ApiError(409, 'No se pueden borrar datos mientras hay un escaneo o limpieza en curso.');
    }

    const region = normalizeRegion(rawRegion);
    const product = api.getProduct(region);
    const isForever = api.isForeverRegion(region);
    const commRealmId = CommodityRealm.getRealmForRegion(region);

    const known = await getConnectedRealmIds(region);
    const allExisting = await CleanData.listExistingRealmDirs();
    const existing = allExisting.filter(id => isForever
        ? id >= Constants.FOREVER_ID_BASE
        : id < Constants.FOREVER_ID_BASE);
    const existingSet = new Set(existing);
    const regionRealmIds = [...new Set([...known, ...existing, ...(commRealmId ? [commRealmId] : [])])];
    const validUniverse = new Set(regionRealmIds);

    let idsToClean;
    if (realms === 'all') {
        idsToClean = existing.filter(id => (commRealmId && commodities === false) ? id !== commRealmId : true);
    } else if (Array.isArray(realms)) {
        const parsed = [];
        for (const raw of realms) {
            const isNumeric = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw));
            const num = Number(raw);
            if (!isNumeric || !Number.isInteger(num) || num <= 0 || !validUniverse.has(num)) {
                throw new ApiError(400, `ID de reino/mercado invalido: ${String(raw)}`);
            }
            parsed.push(num);
        }
        if (commRealmId && commodities === true) {
            parsed.push(commRealmId);
        }
        idsToClean = [...new Set(parsed)];
        if (!idsToClean.length) {
            throw new ApiError(400, 'No se indico ningun reino o mercado para borrar.');
        }
    } else {
        throw new ApiError(400, 'Parametro "realms" invalido.');
    }

    const initialTotal = idsToClean.filter(id => existingSet.has(id)).length;
    const op = {
        phase: 'deleting',
        stage: 'deleting',
        region,
        total: initialTotal,
        done: 0,
        currentId: null,
        removedIds: [],
        remainingRealms: 0,
        filesRemoved: 0,
        bytesFreed: 0,
        startedAt: Date.now(),
        finishedAt: null,
        error: null,
        message: initialTotal > 0 ? `Borrando datos: 0 de ${initialTotal}...` : 'Limpiando estado guardado...',
    };

    clearing = true;
    clearOp = op;

    const runAsyncClear = async () => {
        try {
            const cleaned = await CleanData.cleanRealmData(idsToClean, {
                region,
                regionRealmIds,
                onProgress: info => {
                    op.stage = info.stage;
                    op.done = info.done;
                    op.total = info.total;
                    op.currentId = info.currentId ?? null;
                    op.filesRemoved = info.filesRemoved;
                    op.bytesFreed = info.bytesFreed;
                    if (info.stage === 'updating-state') {
                        op.message = 'Actualizando indice y estado global...';
                    } else if (info.total > 0) {
                        const shown = Math.min(info.total, info.done + (info.done < info.total ? 1 : 0));
                        op.message = `Borrando datos: ${isForever ? 'mercado' : 'reino'} ${shown} de ${info.total}...`;
                    } else {
                        op.message = 'Limpiando estado guardado...';
                    }
                },
            });

            if (
                cleaned.remainingRegionRealmIds.length > 0 &&
                fs.existsSync(REALMS_FILE) &&
                fs.existsSync(getItemsAllPath(product))
            ) {
                op.phase = 'rebuilding';
                op.stage = 'rebuilding-deals';
                op.currentId = null;
                op.message = 'Reconstruyendo region y ofertas...';
                await rebuildDeals(region);
            }

            if (!child && current?.region === region) {
                current = null;
            }

            op.phase = 'done';
            op.stage = 'done';
            op.done = op.total;
            op.currentId = null;
            op.removedIds = cleaned.removedIds;
            op.remainingRealms = cleaned.remainingRegionRealmIds.length;
            op.filesRemoved = cleaned.filesRemoved;
            op.bytesFreed = cleaned.bytesFreed;
            op.finishedAt = Date.now();
            op.message = '';

            const elapsedSec = ((op.finishedAt - op.startedAt) / 1000).toFixed(1);
            const mbFreed = (cleaned.bytesFreed / (1024 * 1024)).toFixed(1);
            console.log(
                `[scan] Datos guardados borrados [${region.toUpperCase()}]: ${cleaned.removedIds.length} eliminado(s), ` +
                `${cleaned.filesRemoved} archivo(s), ${mbFreed} MB liberados en ${elapsedSec}s, ` +
                `${cleaned.remainingRegionRealmIds.length} restante(s) en ${region.toUpperCase()}.`
            );
        } catch (err) {
            op.phase = 'error';
            op.stage = 'error';
            op.currentId = null;
            op.error = err?.message ?? String(err);
            op.message = op.error;
            op.finishedAt = Date.now();
            console.error('[scan] Error borrando datos guardados:', err);
        } finally {
            clearing = false;
            if (autoStateByRegion[region]) {
                autoStateByRegion[region].pendingUpdate = null;
                autoStateByRegion[region].deferredAutoScan = false;
                if (autoStarted) {
                    scheduleRegion(region).catch(() => {});
                }
            }
            if (autoStarted) {
                flushDeferredAutoScans().catch(() => {});
            }
            if (typeof onFinished === 'function') {
                try {
                    onFinished();
                } catch (e) {
                    // Ignore cache invalidation errors.
                }
            }
        }
    };

    // Start asynchronously on next tick so POST /api/scan/clear responds immediately.
    setImmediate(() => {
        runAsyncClear();
    });

    return {
        started: true,
        clearing: true,
        clear: {...op},
    };
}

function cancel() {
    if (!child) {
        throw new ApiError(409, 'No hay ningun escaneo en curso.');
    }
    child.cancel();

    return {cancelling: true};
}

async function readSettingsFromDisk() {
    try {
        const raw = await fsp.readFile(SETTINGS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch (err) {
        if (err && err.code !== 'ENOENT') {
            console.error('[auto-scan] No se pudo leer settings.json:', err.message);
        }
    }
    return {};
}

function sanitizeAutoScanConfig(raw, product = Constants.PRODUCT_MAINLINE) {
    const out = {
        ...DEFAULT_AUTO_SCAN,
        rulesets: [...ACTIVE_FOREVER_RULESETS],
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return out;
    }
    if (raw.mode === 'off' || raw.mode === 'notify' || raw.mode === 'scan') {
        out.mode = raw.mode;
    }
    const interval = Number(raw.intervalMin);
    if (ALLOWED_INTERVAL_MINS.includes(interval)) {
        out.intervalMin = interval;
    }
    if (raw.sentinels === 'current' || raw.sentinels === 'all') {
        out.sentinels = raw.sentinels;
    } else if (raw.sentinels === 'rulesets' && product === Constants.PRODUCT_FOREVER) {
        out.sentinels = 'rulesets';
    }
    if (Array.isArray(raw.rulesets)) {
        const seen = new Set();
        const cleaned = [];
        for (const slug of raw.rulesets) {
            const s = String(slug || '').trim().toLowerCase();
            if (ACTIVE_FOREVER_RULESETS.includes(s) && !seen.has(s)) {
                seen.add(s);
                cleaned.push(s);
            }
        }
        out.rulesets = cleaned;
    }
    if (raw.expectedMinute === null || raw.expectedMinute === '' || raw.expectedMinute === undefined) {
        out.expectedMinute = null;
    } else {
        const parsedMin = typeof raw.expectedMinute === 'number'
            ? raw.expectedMinute
            : parseInt(String(raw.expectedMinute), 10);
        if (isValidExpectedMinute(parsedMin)) {
            out.expectedMinute = parsedMin;
        }
    }
    if (raw.leadMinutes !== undefined && raw.leadMinutes !== null && raw.leadMinutes !== '') {
        const parsedLead = typeof raw.leadMinutes === 'number'
            ? raw.leadMinutes
            : parseInt(String(raw.leadMinutes), 10);
        if (Number.isInteger(parsedLead)) {
            out.leadMinutes = Math.max(0, Math.min(30, parsedLead));
        }
    }
    if (raw.probeIntervalSec !== undefined && raw.probeIntervalSec !== null && raw.probeIntervalSec !== '') {
        const parsedSec = typeof raw.probeIntervalSec === 'number'
            ? raw.probeIntervalSec
            : parseInt(String(raw.probeIntervalSec), 10);
        if (Number.isInteger(parsedSec)) {
            out.probeIntervalSec = Math.max(MIN_PROBE_INTERVAL_SEC, Math.min(MAX_PROBE_INTERVAL_SEC, parsedSec));
        }
    }
    if (raw.maxWindowMin !== undefined && raw.maxWindowMin !== null && raw.maxWindowMin !== '') {
        const parsedWin = typeof raw.maxWindowMin === 'number'
            ? raw.maxWindowMin
            : parseInt(String(raw.maxWindowMin), 10);
        if (Number.isInteger(parsedWin)) {
            out.maxWindowMin = Math.max(1, Math.min(30, parsedWin));
        }
    }
    return out;
}

function parseLastModified(response) {
    const raw = response?.headers?.['last-modified'];
    if (!raw) {
        return 0;
    }
    const ts = new Date(raw).valueOf();
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

function clearRegionTimer(st) {
    if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
    }
}

async function resolveSentinels(region, sentinelsMode, settings, rulesets = ACTIVE_FOREVER_RULESETS) {
    const product = api.getProduct(region);
    const {activeIds, byRealmId, rulesetByConnectedId} = await getRegionRealmMeta(region);
    if (!activeIds.length) {
        return {ids: [], states: {}};
    }
    const activeSet = new Set(activeIds);

    const loadShortState = async (connectedId) => {
        const statePath = path.join(DATA_DIR, String(connectedId), 'state.bin');
        if (!fs.existsSync(statePath)) {
            return null;
        }
        try {
            const state = await RealmState.get(connectedId, true);
            return state && state.snapshot > 0 ? state : null;
        } catch (e) {
            return null;
        }
    };

    if (sentinelsMode === 'current') {
        const savedRealmId = Number(settings?.products?.[product]?.realmId);
        let preferredConnectedId = null;
        if (Number.isInteger(savedRealmId) && savedRealmId > 0) {
            const mapped = byRealmId[savedRealmId];
            if (mapped && !mapped.upcoming && activeSet.has(mapped.connectedId)) {
                preferredConnectedId = mapped.connectedId;
            } else if (activeSet.has(savedRealmId)) {
                preferredConnectedId = savedRealmId;
            }
        }

        if (preferredConnectedId) {
            const ids = [preferredConnectedId];
            if (api.isForeverRegion(region) && settings?.products?.[product]?.neutralFlip?.enabled) {
                const nf = settings.products[product].neutralFlip;
                const ruleset = rulesetByConnectedId[preferredConnectedId] || FOREVER_HOUSE_RULESET_BY_ID[preferredConnectedId];
                const byFaction = ruleset ? FOREVER_HOUSES_BY_RULESET_FACTION[ruleset] : null;
                if (byFaction) {
                    const sides = [nf.buySide || 'alliance', nf.sellSide || 'neutral'];
                    for (const side of sides) {
                        const sideId = byFaction[side];
                        if (sideId && activeSet.has(sideId) && !ids.includes(sideId)) {
                            ids.push(sideId);
                        }
                    }
                }
            }
            const states = {};
            for (const id of ids) {
                const state = await loadShortState(id);
                if (state) {
                    states[id] = state;
                }
            }
            return {ids, states};
        }

        // No saved realmId yet: pick the most recently scanned active house in this region, if any.
        let newestId = null;
        let newestState = null;
        for (const id of activeIds) {
            const state = await loadShortState(id);
            if (state && (!newestState || state.snapshot > newestState.snapshot)) {
                newestId = id;
                newestState = state;
            }
        }
        if (newestId && newestState) {
            return {ids: [newestId], states: {[newestId]: newestState}};
        }
        return {ids: [], states: {}};
    }

    if (sentinelsMode === 'rulesets' && api.isForeverRegion(region)) {
        const allowed = new Set((Array.isArray(rulesets) ? rulesets : []).filter(s => ACTIVE_FOREVER_RULESETS.includes(s)));
        if (allowed.size === 0) {
            return {ids: [], states: {}};
        }
        const states = {};
        const ids = [];
        for (const id of activeIds) {
            const rs = rulesetByConnectedId[id] || FOREVER_HOUSE_RULESET_BY_ID[id];
            if (!rs || !allowed.has(rs)) {
                continue;
            }
            const state = await loadShortState(id);
            if (state) {
                ids.push(id);
                states[id] = state;
            }
        }
        return {ids, states};
    }

    // sentinelsMode === 'all': watch all active houses that have a saved snapshot.
    const states = {};
    const ids = [];
    for (const id of activeIds) {
        const state = await loadShortState(id);
        if (state) {
            ids.push(id);
            states[id] = state;
        }
    }
    return {ids, states};
}

async function probeHouse(region, houseId, snapshotMs) {
    const headers = {};
    if (snapshotMs > 0) {
        headers['if-modified-since'] = new Date(snapshotMs).toUTCString();
    }

    if (api.isForeverRegion(region)) {
        const primaryPaths = CommodityRealm.getApiPaths(houseId, region);
        const fallbackPaths = CommodityRealm.getApiPaths(houseId, region, {useDefaultRuleset: true});
        const probeIndex = async (idx) => {
            try {
                return await api.probe(region, primaryPaths[idx], {}, headers);
            } catch (err) {
                if (err?.response?.status === 404 && fallbackPaths[idx] !== primaryPaths[idx]) {
                    return await api.probe(region, fallbackPaths[idx], {}, headers);
                }
                throw err;
            }
        };

        const mainRes = await probeIndex(0);
        if (mainRes.status === 200) {
            return {updated: true, status: 200, snapshotMs: parseLastModified(mainRes) || Date.now()};
        }
        const commRes = await probeIndex(1);
        if (commRes.status === 200) {
            return {updated: true, status: 200, snapshotMs: parseLastModified(commRes) || Date.now()};
        }
        return {updated: false, status: 304, snapshotMs: Math.max(parseLastModified(mainRes), parseLastModified(commRes)) || snapshotMs};
    }

    const res = await api.probe(region, CommodityRealm.getApiPath(houseId, region), {}, headers);
    if (res.status === 200) {
        return {updated: true, status: 200, snapshotMs: parseLastModified(res) || Date.now()};
    }
    return {updated: false, status: 304, snapshotMs: parseLastModified(res) || snapshotMs};
}

function computeRegionNextProbeAt(st, scannedIds, states, now) {
    const capMs = st.intervalMin * 60 * 1000;
    const hasExpectedMin = isValidExpectedMinute(st.expectedMinute);
    const minDelayMs = hasExpectedMin ? getExpectedMinProbeIntervalMs() : getMinProbeIntervalMs();

    // If notify mode already flagged all currently watched houses, back off to intervalMin
    // instead of re-downloading 200 headers every minute until the user scans.
    if (st.mode === 'notify' && st.pendingUpdate && st.pendingUpdate.houses.length > 0) {
        const pendingSet = new Set(st.pendingUpdate.houses);
        if (scannedIds.every(id => pendingSet.has(id))) {
            const base = st.lastProbeAt || st.pendingUpdate.at || now;
            return Math.max(now + minDelayMs, base + capMs);
        }
    }

    let earliest = Infinity;
    for (const id of scannedIds) {
        const state = states[id];
        if (!state || !state.snapshot) {
            continue;
        }
        const effectiveLastCheck = Math.max(state.lastCheck || 0, st.lastProbeByHouse[id] || 0);
        let houseNext;
        if (hasExpectedMin) {
            houseNext = computeNextCheckTimestamp(
                {
                    snapshot: state.snapshot,
                    lastCheck: effectiveLastCheck || state.snapshot,
                    snapshots: state.snapshots || [],
                },
                {
                    now,
                    expectedMinute: st.expectedMinute,
                    leadMinutes: st.leadMinutes,
                    probeIntervalMs: st.probeIntervalSec * 1000,
                    minProbeIntervalMs: minDelayMs,
                    maxWindowMin: st.maxWindowMin,
                    backupIntervalMs: capMs,
                },
            );
            if (st.lastProbeByHouse[id]) {
                houseNext = Math.max(houseNext, st.lastProbeByHouse[id] + minDelayMs);
            }
        } else if (effectiveLastCheck > 0) {
            const adaptiveNext = computeNextCheckTimestamp({
                snapshot: state.snapshot,
                lastCheck: effectiveLastCheck,
                snapshots: state.snapshots || [],
            });
            const ceilingNext = effectiveLastCheck + capMs;
            houseNext = adaptiveNext > 0 ? Math.min(adaptiveNext, ceilingNext) : ceilingNext;
            houseNext = Math.max(houseNext, effectiveLastCheck + minDelayMs);
        } else {
            const adaptiveNext = computeNextCheckTimestamp({
                snapshot: state.snapshot,
                lastCheck: state.snapshot,
                snapshots: state.snapshots || [],
            });
            const ceilingNext = state.snapshot + capMs;
            houseNext = adaptiveNext > 0 ? Math.min(adaptiveNext, ceilingNext) : ceilingNext;
        }
        if (houseNext < earliest) {
            earliest = houseNext;
        }
    }

    if (!Number.isFinite(earliest)) {
        return null;
    }

    return Math.max(now + getStartupProbeDelayMs(), earliest);
}

async function scheduleRegion(region) {
    const st = autoStateByRegion[region];
    if (!st) {
        return;
    }
    clearRegionTimer(st);

    // AUTO_SCAN_MINUTES env override handles US via its own legacy interval timer.
    if (autoMinutes > 0 && region === api.REGION_US) {
        return;
    }

    if (st.mode === 'off') {
        st.nextAt = null;
        st.sentinelIds = [];
        return;
    }

    const product = api.getProduct(region);
    if (!getProductAvailability()[product]?.available) {
        st.nextAt = null;
        st.sentinelIds = [];
        st.lastProbeOutcome = 'no-data';
        return;
    }

    const {ids, states} = await resolveSentinels(region, st.sentinels, cachedSettings, st.rulesets);
    st.sentinelIds = ids;
    const scannedIds = ids.filter(id => !!states[id]);

    if (!api.hasCredentials()) {
        st.nextAt = null;
        st.lastProbeOutcome = 'no-credentials';
        return;
    }

    if (!scannedIds.length) {
        st.nextAt = null;
        st.lastProbeOutcome = 'no-data';
        return;
    }

    const now = Date.now();
    const nextAt = computeRegionNextProbeAt(st, scannedIds, states, now);
    st.nextAt = nextAt;
    if (!nextAt) {
        return;
    }

    const delayMs = Math.max(50, nextAt - now);
    st.timer = setTimeout(() => {
        st.timer = null;
        probeRegion(region, {manual: false}).catch(err => {
            console.error(`[auto-scan] Error inesperado en sondeo [${region.toUpperCase()}]:`, err?.message ?? err);
        });
    }, delayMs);
    if (typeof st.timer.unref === 'function') {
        st.timer.unref();
    }
}

async function probeRegion(region, {manual = false} = {}) {
    const st = autoStateByRegion[region];
    if (!st) {
        return null;
    }
    if (st.probing) {
        if (manual) {
            throw new ApiError(409, 'Ya hay una comprobacion automatica en curso.');
        }
        return formatAutoStatus(region);
    }

    const product = api.getProduct(region);
    if (!getProductAvailability()[product]?.available) {
        st.lastProbeOutcome = 'no-data';
        st.nextAt = null;
        if (manual) {
            throw new ApiError(400, `Faltan los datos de catalogo para ${product}.`);
        }
        return formatAutoStatus(region);
    }

    if (!api.hasCredentials()) {
        st.lastProbeOutcome = 'no-credentials';
        st.nextAt = null;
        if (manual) {
            throw new ApiError(400, 'Faltan credenciales de Battle.net (BATTLE_NET_KEY / BATTLE_NET_SECRET).');
        }
        return formatAutoStatus(region);
    }

    const sameRegionBusy = (child && current?.region === region) || (clearing && clearOp?.region === region);
    if (sameRegionBusy) {
        if (manual) {
            throw new ApiError(409, clearing ? 'Hay una limpieza de datos en curso.' : 'Ya hay un escaneo en curso.');
        }
        // Re-check once this region's scan/clear settles.
        clearRegionTimer(st);
        const retryAt = Date.now() + 30 * 1000;
        st.nextAt = retryAt;
        st.timer = setTimeout(() => {
            st.timer = null;
            probeRegion(region, {manual: false}).catch(() => {});
        }, 30 * 1000);
        if (typeof st.timer.unref === 'function') {
            st.timer.unref();
        }
        return formatAutoStatus(region);
    }

    const {ids, states} = await resolveSentinels(region, st.sentinels, cachedSettings, st.rulesets);
    st.sentinelIds = ids;
    const scannedIds = ids.filter(id => !!states[id]);
    if (!scannedIds.length) {
        st.lastProbeOutcome = 'no-data';
        st.nextAt = null;
        if (manual) {
            throw new ApiError(400, 'Todavia no hay datos escaneados en el centinela para comparar.');
        }
        return formatAutoStatus(region);
    }

    st.probing = true;
    clearRegionTimer(st);

    const detectedHouses = [];
    let newestSnapshot = 0;
    let errorCount = 0;
    let firstError = null;

    try {
        await mapPool(scannedIds, async (houseId) => {
            const state = states[houseId];
            try {
                const res = await probeHouse(region, houseId, state.snapshot);
                st.lastProbeByHouse[houseId] = Date.now();
                if (res.updated) {
                    detectedHouses.push(houseId);
                    if (res.snapshotMs > newestSnapshot) {
                        newestSnapshot = res.snapshotMs;
                    }
                }
            } catch (err) {
                errorCount++;
                st.lastProbeByHouse[houseId] = Date.now();
                const msg = err?.response?.status
                    ? `HTTP ${err.response.status}`
                    : (err?.message ?? String(err));
                if (!firstError) {
                    firstError = msg;
                }
                console.log(`[auto-scan] [${region.toUpperCase()}] Error sondeando casa ${houseId}: ${msg}`);
            }
        }, () => PROBE_CONCURRENCY);

        const now = Date.now();
        st.lastProbeAt = now;

        if (detectedHouses.length > 0) {
            detectedHouses.sort((a, b) => a - b);
            st.lastProbeOutcome = 'updated';
            st.lastError = null;

            const shouldAutoScan = st.mode === 'scan' && !(autoMinutes > 0 && region === api.REGION_US);
            if (shouldAutoScan && !child && !clearing) {
                st.pendingUpdate = null;
                st.deferredAutoScan = false;
                const prodSettings = cachedSettings?.products?.[product] || {};
                const categories = prodSettings.scanCategories || 'all';
                const concurrency = cachedSettings?.scanConcurrency;
                const history = !!cachedSettings?.scanHistory;
                console.log(`[auto-scan] [${region.toUpperCase()}] Datos nuevos en ${detectedHouses.length} casa(s); iniciando escaneo automatico.`);
                try {
                    await start({
                        region,
                        realms: detectedHouses,
                        commodities: false,
                        concurrency,
                        history,
                        categories,
                        clean: false,
                        triggeredBy: 'auto',
                    });
                } catch (err) {
                    console.log(`[auto-scan] [${region.toUpperCase()}] No se pudo iniciar escaneo automatico: ${err.message}`);
                    st.pendingUpdate = {
                        product,
                        region,
                        houses: detectedHouses,
                        at: now,
                        snapshot: newestSnapshot || null,
                    };
                    st.deferredAutoScan = true;
                }
            } else {
                const prev = st.pendingUpdate;
                const samePending = !!prev
                    && prev.houses.length === detectedHouses.length
                    && prev.houses.every((id, idx) => id === detectedHouses[idx])
                    && (prev.snapshot || null) === (newestSnapshot || null);
                st.pendingUpdate = {
                    product,
                    region,
                    houses: detectedHouses,
                    at: samePending ? prev.at : now,
                    snapshot: newestSnapshot || null,
                };
                st.deferredAutoScan = shouldAutoScan;
                console.log(
                    shouldAutoScan
                        ? `[auto-scan] [${region.toUpperCase()}] Datos nuevos en ${detectedHouses.length} casa(s); escaneo automatico en cola hasta que termine el escaneo actual.`
                        : `[auto-scan] [${region.toUpperCase()}] Datos nuevos detectados en ${detectedHouses.length} casa(s) (solo aviso).`
                );
            }
        } else if (errorCount >= scannedIds.length) {
            st.lastProbeOutcome = 'error';
            st.lastError = firstError;
        } else {
            st.lastProbeOutcome = 'unchanged';
            st.lastError = null;
            // If all previously pending houses returned 304, clear stale pending flag.
            if (st.pendingUpdate) {
                const checkedSet = new Set(scannedIds);
                const stillPending = st.pendingUpdate.houses.filter(id => !checkedSet.has(id));
                st.pendingUpdate = stillPending.length > 0
                    ? {...st.pendingUpdate, houses: stillPending}
                    : null;
                if (!st.pendingUpdate) {
                    st.deferredAutoScan = false;
                }
            }
        }
    } finally {
        st.probing = false;
        if (autoStarted) {
            await scheduleRegion(region);
        }
    }

    return formatAutoStatus(region);
}

async function flushDeferredAutoScans() {
    if (child || clearing) {
        return;
    }
    for (const region of SUPPORTED_REGIONS) {
        const st = autoStateByRegion[region];
        if (!st || !st.deferredAutoScan || st.mode !== 'scan' || !st.pendingUpdate?.houses?.length) {
            continue;
        }
        if (autoMinutes > 0 && region === api.REGION_US) {
            st.deferredAutoScan = false;
            continue;
        }
        const product = api.getProduct(region);
        const houses = [...st.pendingUpdate.houses];
        const prodSettings = cachedSettings?.products?.[product] || {};
        const categories = prodSettings.scanCategories || 'all';
        const concurrency = cachedSettings?.scanConcurrency;
        const history = !!cachedSettings?.scanHistory;
        st.deferredAutoScan = false;
        st.pendingUpdate = null;
        console.log(`[auto-scan] [${region.toUpperCase()}] Iniciando escaneo automatico en cola (${houses.length} casa(s)).`);
        try {
            await start({
                region,
                realms: houses,
                commodities: false,
                concurrency,
                history,
                categories,
                clean: false,
                triggeredBy: 'auto',
            });
            return;
        } catch (err) {
            console.log(`[auto-scan] [${region.toUpperCase()}] No se pudo iniciar escaneo en cola: ${err.message}`);
            st.pendingUpdate = {
                product,
                region,
                houses,
                at: Date.now(),
                snapshot: null,
            };
            st.deferredAutoScan = true;
        }
    }
}

async function applySettingsToAutoState(settings, {forceReschedule = false} = {}) {
    cachedSettings = (settings && typeof settings === 'object' && !Array.isArray(settings))
        ? settings
        : await readSettingsFromDisk();

    const regionsToSchedule = [];
    for (const region of SUPPORTED_REGIONS) {
        const product = api.getProduct(region);
        const st = autoStateByRegion[region];
        const prodSettings = cachedSettings?.products?.[product];
        const cfg = sanitizeAutoScanConfig(prodSettings?.autoScan, product);
        const realmId = prodSettings?.realmId ?? '';
        const nf = api.isForeverRegion(region) ? prodSettings?.neutralFlip : null;
        const neutralFlipKey = nf && nf.enabled
            ? `1:${nf.buySide || 'alliance'}:${nf.sellSide || 'neutral'}`
            : '0';
        const nextConfigKey = [
            cfg.mode,
            cfg.intervalMin,
            cfg.sentinels,
            cfg.rulesets.join(','),
            cfg.expectedMinute === null ? '' : cfg.expectedMinute,
            cfg.leadMinutes,
            cfg.probeIntervalSec,
            cfg.maxWindowMin,
            realmId,
            neutralFlipKey,
        ].join('|');
        const configChanged = st.configKey !== nextConfigKey;
        const prevMode = st.mode;

        st.mode = cfg.mode;
        st.intervalMin = cfg.intervalMin;
        st.sentinels = cfg.sentinels;
        st.rulesets = [...cfg.rulesets];
        st.expectedMinute = cfg.expectedMinute;
        st.leadMinutes = cfg.leadMinutes;
        st.probeIntervalSec = cfg.probeIntervalSec;
        st.maxWindowMin = cfg.maxWindowMin;
        st.configKey = nextConfigKey;

        if (st.mode === 'off') {
            st.pendingUpdate = null;
            st.deferredAutoScan = false;
            st.lastError = null;
            clearRegionTimer(st);
            st.nextAt = null;
        } else {
            if (prevMode === 'off') {
                st.lastError = null;
            }
            if (st.mode !== 'scan') {
                st.deferredAutoScan = false;
            }
            if (api.isForeverRegion(region) && st.sentinels === 'rulesets' && st.pendingUpdate) {
                const allowed = new Set(st.rulesets);
                const kept = st.pendingUpdate.houses.filter(id => allowed.has(FOREVER_HOUSE_RULESET_BY_ID[id]));
                st.pendingUpdate = kept.length > 0 ? {...st.pendingUpdate, houses: kept} : null;
                if (!st.pendingUpdate) {
                    st.deferredAutoScan = false;
                }
            }
            if (forceReschedule || configChanged || (!st.timer && !st.probing)) {
                regionsToSchedule.push(region);
            }
        }
    }

    if (autoStarted && regionsToSchedule.length > 0) {
        await Promise.all(regionsToSchedule.map(r => scheduleRegion(r)));
    }
}

function reloadAutoConfig(settings) {
    return applySettingsToAutoState(settings).catch(err => {
        console.error('[auto-scan] Error recargando configuracion:', err?.message ?? err);
    });
}

async function probeNow(rawRegion = api.REGION_US) {
    const region = normalizeRegion(rawRegion);
    cachedSettings = await readSettingsFromDisk();
    return probeRegion(region, {manual: true});
}

async function upgradeLegacyDealsOnStartup() {
    for (const region of SUPPORTED_REGIONS) {
        if (child || clearing) {
            continue;
        }
        try {
            const cov = await buildCoverage(region);
            if (!cov.needsDealsRebuild) {
                continue;
            }
            const product = api.getProduct(region);
            if (!fs.existsSync(REALMS_FILE) || !fs.existsSync(getItemsAllPath(product))) {
                continue;
            }
            console.log(
                `[deals] Formato antiguo detectado en ${region.toUpperCase()} ` +
                `(deals v${cov.dealsFormatVersion ?? '?'}, region v${cov.regionFormatVersion ?? '?'}); ` +
                `reconstruyendo a precision exacta en copper...`
            );
            await rebuildDealsNow(region);
            console.log(`[deals] Reconstruccion completada para ${region.toUpperCase()} (v${DealState.VERSION}/v${RegionState.VERSION}).`);
        } catch (err) {
            console.error(`[deals] No se pudo reconstruir ${region.toUpperCase()} al iniciar:`, err?.message ?? err);
        }
    }
}

function startAutoScan() {
    autoStarted = true;

    upgradeLegacyDealsOnStartup().catch(err => {
        console.error('[deals] Error verificando formato de deals al iniciar:', err?.message ?? err);
    });

    if (autoMinutes > 0) {
        const usState = autoStateByRegion[api.REGION_US];
        const tick = async () => {
            usState.nextAt = Date.now() + autoMinutes * 60 * 1000;
            if (child || clearing) {
                return;
            }
            try {
                await start({region: api.REGION_US, realms: 'all', commodities: false, triggeredBy: 'auto'});
            } catch (e) {
                console.log(`[scan] Escaneo automatico omitido: ${e.message}`);
            }
        };
        console.log(`[scan] Modo automatico (AUTO_SCAN_MINUTES): escaneo de todos los reinos US cada ${autoMinutes} minutos.`);
        usState.nextAt = Date.now() + 1500;
        usState.timer = setTimeout(tick, 1500);
        if (typeof usState.timer.unref === 'function') {
            usState.timer.unref();
        }
        usState.legacyInterval = setInterval(tick, autoMinutes * 60 * 1000);
        if (typeof usState.legacyInterval.unref === 'function') {
            usState.legacyInterval.unref();
        }
    }

    applySettingsToAutoState().catch(err => {
        console.error('[auto-scan] Error al inicializar scheduler:', err?.message ?? err);
    });
}

function stopForShutdown() {
    for (const region of SUPPORTED_REGIONS) {
        const st = autoStateByRegion[region];
        clearRegionTimer(st);
        if (st.legacyInterval) {
            clearInterval(st.legacyInterval);
            st.legacyInterval = null;
        }
    }
    if (child) {
        try {
            child.kill();
        } catch (e) {
            // Ignore.
        }
    }
}

module.exports = {
    ApiError,
    getStatus,
    start,
    clear,
    cancel,
    rebuildDealsNow,
    isRunning,
    startAutoScan,
    reloadAutoConfig,
    probeNow,
    stopForShutdown,
};
