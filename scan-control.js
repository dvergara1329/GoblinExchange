const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const {promisify} = require('util');
const {fork} = require('child_process');
const {getCpuCount, getDefaultConcurrency} = require('./backend/src/pool');
const BNet = require('./backend/src/battlenet');
const Categories = require('./backend/src/categories');
const CleanData = require('./backend/src/cleanData');
const CommodityRealm = require('./backend/src/commodityRealm');
const Constants = require('./backend/src/constants');

const gunzipAsync = promisify(zlib.gunzip);
const api = new BNet();

const ROOT_DIR = __dirname;
const MAIN_JS = path.join(ROOT_DIR, 'backend', 'src', 'main.js');
const REALMS_FILE = path.join(ROOT_DIR, 'backend', 'realms', 'realm-list.json');
const DATA_DIR = path.join(ROOT_DIR, 'backend', 'data');
const HISTORY_FILE = path.join(ROOT_DIR, 'backend', 'scan-history.json');
const SUPPORTED_REGIONS = [api.REGION_US, api.REGION_US_FOREVER];

const CANCEL_GRACE_MS = 90 * 1000;
const CPU_COUNT = getCpuCount();
const DEFAULT_CONCURRENCY = getDefaultConcurrency();

const autoMinutes = Math.max(0, parseInt(process.env.AUTO_SCAN_MINUTES || '0', 10) || 0);

let child = null;
let clearing = false;
let rebuildingDealsByRegion = {};
let current = null;
let clearOp = null;
let nextAutoAt = null;
let realmListCache = {mtime: 0, byRegion: {}};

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
        return {ids: [], activeIds: []};
    }
    if (stat.mtimeMs !== realmListCache.mtime) {
        try {
            const list = JSON.parse(await fsp.readFile(REALMS_FILE, 'utf8'));
            const byRegion = {};
            for (const reg of SUPPORTED_REGIONS) {
                const seen = new Map();
                for (const realm of Object.values(list)) {
                    if (!realm || realm.region !== reg) {
                        continue;
                    }
                    if (!seen.has(realm.connectedId)) {
                        seen.set(realm.connectedId, !!realm.upcoming);
                    }
                }
                const ids = [...seen.keys()];
                const activeIds = ids.filter(id => !seen.get(id));
                byRegion[reg] = {ids, activeIds};
            }
            realmListCache = {mtime: stat.mtimeMs, byRegion};
        } catch (e) {
            return {ids: [], activeIds: []};
        }
    }

    return realmListCache.byRegion[region] || {ids: [], activeIds: []};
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
        lastCategories: regionHistory.lastCategories ?? null,
    };
}

function isRunning() {
    return !!child;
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

    return {
        running: isRunning(),
        clearing,
        region,
        scan: current,
        clear: clearOp,
        coverage: coverageByRegion[region],
        coverageByRegion,
        products: getProductAvailability(),
        auto: {minutes: autoMinutes, nextAt: nextAutoAt},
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

async function start({region: rawRegion, realms, commodities, concurrency, history, categories, clean}) {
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
    current = {
        phase: 'starting',
        stage: clean ? 'cleaning' : 'authenticating',
        region,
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
        `[scan] Iniciando escaneo [${region.toUpperCase()}] (${realms === 'all' ? 'todos los mercados activos' : realmsArg.split(',').filter(Boolean).length + ' mercados'}` +
        `${includeCommodities ? ' + commodities' : ''}, ${history ? 'con historial por item' : 'modo rapido'}` +
        `${clean ? ', borrando datos antiguos' : ''}, ` +
        `categorias: ${categorySpec === 'all' ? 'todas' : categorySpec.join(',')}, ${resolvedConcurrency} hilos).`
    );

    proc.on('message', m => {
        if (m && m.type === 'scan-status' && child === proc) {
            current = m.status;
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

function startAutoScan() {
    if (!autoMinutes) {
        return;
    }
    const tick = async () => {
        nextAutoAt = Date.now() + autoMinutes * 60 * 1000;
        if (child || clearing) {
            return;
        }
        try {
            await start({realms: 'all', commodities: false});
        } catch (e) {
            console.log(`[scan] Escaneo automatico omitido: ${e.message}`);
        }
    };
    console.log(`[scan] Modo automatico: escaneo de todos los reinos cada ${autoMinutes} minutos.`);
    setTimeout(tick, 1500);
    setInterval(tick, autoMinutes * 60 * 1000).unref();
}

function stopForShutdown() {
    if (child) {
        try {
            child.kill();
        } catch (e) {
            // Ignore.
        }
    }
}

module.exports = {ApiError, getStatus, start, clear, cancel, rebuildDealsNow, isRunning, startAutoScan, stopForShutdown};
