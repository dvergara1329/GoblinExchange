const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const {promisify} = require('util');
const {fork} = require('child_process');
const {getCpuCount, getDefaultConcurrency} = require('./backend/src/pool');
const Categories = require('./backend/src/categories');
const CleanData = require('./backend/src/cleanData');

const gunzipAsync = promisify(zlib.gunzip);

const ROOT_DIR = __dirname;
const MAIN_JS = path.join(ROOT_DIR, 'backend', 'src', 'main.js');
const REALMS_FILE = path.join(ROOT_DIR, 'backend', 'realms', 'realm-list.json');
const ITEMS_ALL_FILE = path.join(ROOT_DIR, 'backend', 'game', 'mainline', 'items.all.json');
const DATA_DIR = path.join(ROOT_DIR, 'backend', 'data');
const HISTORY_FILE = path.join(ROOT_DIR, 'backend', 'scan-history.json');

const COMMODITY_REALM_ID = 0x7F00;
const CANCEL_GRACE_MS = 90 * 1000;
const CPU_COUNT = getCpuCount();
const DEFAULT_CONCURRENCY = getDefaultConcurrency();

const autoMinutes = Math.max(0, parseInt(process.env.AUTO_SCAN_MINUTES || '0', 10) || 0);

let child = null;
let clearing = false;
let current = null;
let clearOp = null;
let nextAutoAt = null;
let realmIdsCache = {mtime: 0, ids: []};

class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function getConnectedRealmIds() {
    let stat;
    try {
        stat = await fsp.stat(REALMS_FILE);
    } catch (e) {
        return [];
    }
    if (stat.mtimeMs === realmIdsCache.mtime) {
        return realmIdsCache.ids;
    }
    try {
        const list = JSON.parse(await fsp.readFile(REALMS_FILE, 'utf8'));
        const ids = [...new Set(Object.values(list)
            .filter(realm => realm.region === 'us')
            .map(realm => realm.connectedId))];
        realmIdsCache = {mtime: stat.mtimeMs, ids};
    } catch (e) {
        return [];
    }

    return realmIdsCache.ids;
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

async function buildCoverage() {
    const ids = await getConnectedRealmIds();
    const history = await readHistory();
    const realms = {};
    let newest = 0;
    let oldest = 0;
    let scanned = 0;

    await Promise.all(ids.map(async id => {
        const statePath = path.join(DATA_DIR, String(id), 'state.bin');
        let stat;
        try {
            stat = await fsp.stat(statePath);
        } catch (e) {
            return;
        }
        scanned++;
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
    const commStatePath = path.join(DATA_DIR, String(COMMODITY_REALM_ID), 'state.bin');
    try {
        const stat = await fsp.stat(commStatePath);
        const record = history.realms[COMMODITY_REALM_ID];
        const snapshot = record?.snapshot ?? await readStateSnapshotMs(commStatePath);
        const at = record?.at ?? snapshot ?? Math.round(stat.mtimeMs);
        commodities = {at, snapshot: snapshot ?? null};
    } catch (e) {
        // Never scanned.
    }

    const fallbackLast = Math.max(newest || 0, commodities?.at || 0) || null;
    const lastScanAt = (scanned > 0 || commodities)
        ? (history.lastScanAt ?? fallbackLast)
        : null;

    return {
        total: ids.length,
        scanned,
        newest,
        oldest,
        lastScanAt,
        realms,
        commodities,
        dealsAt: history.dealsAt ?? null,
        lastCategories: history.lastCategories ?? null,
    };
}

function isRunning() {
    return !!child;
}

async function getStatus() {
    return {
        running: isRunning(),
        clearing,
        scan: current,
        clear: clearOp,
        coverage: await buildCoverage(),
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

async function start({realms, commodities, concurrency, history, categories, clean}) {
    if (child || clearing) {
        throw new ApiError(409, clearing ? 'Hay una limpieza de datos en curso.' : 'Ya hay un escaneo en curso.');
    }

    const known = await getConnectedRealmIds();
    if (!known.length) {
        throw new ApiError(400, 'Todavia no hay lista de reinos (backend/realms/realm-list.json).');
    }

    let realmsArg;
    if (realms === 'all') {
        realmsArg = 'all';
    } else if (Array.isArray(realms)) {
        const knownSet = new Set(known);
        const valid = [...new Set(realms.map(id => Number(id)))].filter(id => Number.isInteger(id) && knownSet.has(id));
        if (!valid.length && !commodities) {
            throw new ApiError(400, 'No se indico ningun reino valido.');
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
    const args = ['scan', '--realms', realmsArg || 'none', '--concurrency', String(resolvedConcurrency)];
    if (commodities) {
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
        commodities: !!commodities,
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
        `[scan] Iniciando escaneo (${realms === 'all' ? 'todos los reinos' : realmsArg.split(',').filter(Boolean).length + ' reinos'}` +
        `${commodities ? ' + commodities' : ''}, ${history ? 'con historial por item' : 'modo rapido'}` +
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

function rebuildDeals() {
    return new Promise((resolve, reject) => {
        const proc = fork(MAIN_JS, ['deals', 'us'], {cwd: path.join(ROOT_DIR, 'backend')});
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

async function clear({realms, commodities, onFinished} = {}) {
    if (child || clearing) {
        throw new ApiError(409, 'No se pueden borrar datos mientras hay un escaneo o limpieza en curso.');
    }

    const known = await getConnectedRealmIds();
    const existing = await CleanData.listExistingRealmDirs();
    const existingSet = new Set(existing);
    const validUniverse = new Set([...known, ...existing, COMMODITY_REALM_ID]);

    let idsToClean;
    if (realms === 'all') {
        idsToClean = existing.filter(id => commodities === false ? id !== COMMODITY_REALM_ID : true);
    } else if (Array.isArray(realms)) {
        const parsed = [];
        for (const raw of realms) {
            const isNumeric = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw));
            const num = Number(raw);
            if (!isNumeric || !Number.isInteger(num) || num <= 0 || !validUniverse.has(num)) {
                throw new ApiError(400, `ID de reino invalido: ${String(raw)}`);
            }
            parsed.push(num);
        }
        if (commodities === true) {
            parsed.push(COMMODITY_REALM_ID);
        }
        idsToClean = [...new Set(parsed)];
        if (!idsToClean.length) {
            throw new ApiError(400, 'No se indico ningun reino para borrar.');
        }
    } else {
        throw new ApiError(400, 'Parametro "realms" invalido.');
    }

    const initialTotal = idsToClean.filter(id => existingSet.has(id)).length;
    const op = {
        phase: 'deleting',
        stage: 'deleting',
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
                region: 'us',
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
                        op.message = `Borrando datos: reino ${shown} de ${info.total}...`;
                    } else {
                        op.message = 'Limpiando estado guardado...';
                    }
                },
            });

            if (
                cleaned.remainingRealmIds.length > 0 &&
                fs.existsSync(REALMS_FILE) &&
                fs.existsSync(ITEMS_ALL_FILE)
            ) {
                op.phase = 'rebuilding';
                op.stage = 'rebuilding-deals';
                op.currentId = null;
                op.message = 'Reconstruyendo region y ofertas...';
                await rebuildDeals();
            }

            if (!child) {
                current = null;
            }

            op.phase = 'done';
            op.stage = 'done';
            op.done = op.total;
            op.currentId = null;
            op.removedIds = cleaned.removedIds;
            op.remainingRealms = cleaned.remainingRealmIds.length;
            op.filesRemoved = cleaned.filesRemoved;
            op.bytesFreed = cleaned.bytesFreed;
            op.finishedAt = Date.now();
            op.message = '';

            const elapsedSec = ((op.finishedAt - op.startedAt) / 1000).toFixed(1);
            const mbFreed = (cleaned.bytesFreed / (1024 * 1024)).toFixed(1);
            console.log(
                `[scan] Datos guardados borrados: ${cleaned.removedIds.length} reino(s) eliminado(s), ` +
                `${cleaned.filesRemoved} archivo(s), ${mbFreed} MB liberados en ${elapsedSec}s, ` +
                `${cleaned.remainingRealmIds.length} restante(s).`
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

module.exports = {ApiError, getStatus, start, clear, cancel, isRunning, startAutoScan, stopForShutdown};
