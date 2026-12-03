const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const {fork} = require('child_process');
const {getCpuCount, getDefaultConcurrency} = require('./backend/src/pool');
const Categories = require('./backend/src/categories');

const ROOT_DIR = __dirname;
const MAIN_JS = path.join(ROOT_DIR, 'backend', 'src', 'main.js');
const REALMS_FILE = path.join(ROOT_DIR, 'backend', 'realms', 'realm-list.json');
const DATA_DIR = path.join(ROOT_DIR, 'backend', 'data');
const HISTORY_FILE = path.join(ROOT_DIR, 'backend', 'scan-history.json');

const COMMODITY_REALM_ID = 0x7F00;
const CANCEL_GRACE_MS = 90 * 1000;
const CPU_COUNT = getCpuCount();
const DEFAULT_CONCURRENCY = getDefaultConcurrency();

const autoMinutes = Math.max(0, parseInt(process.env.AUTO_SCAN_MINUTES || '0', 10) || 0);

let child = null;
let current = null;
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

async function buildCoverage() {
    const ids = await getConnectedRealmIds();
    const history = await readHistory();
    const realms = {};
    let newest = 0;
    let oldest = 0;
    let scanned = 0;

    await Promise.all(ids.map(async id => {
        let stat;
        try {
            stat = await fsp.stat(path.join(DATA_DIR, String(id), 'state.bin'));
        } catch (e) {
            return;
        }
        scanned++;
        const record = history.realms[id];
        const at = record?.at ?? Math.round(stat.mtimeMs);
        realms[id] = {at, source: record ? 'scan' : 'file', outcome: record?.outcome ?? null};
        newest = Math.max(newest, at);
        oldest = oldest ? Math.min(oldest, at) : at;
    }));

    let commodities = null;
    try {
        const stat = await fsp.stat(path.join(DATA_DIR, String(COMMODITY_REALM_ID), 'state.bin'));
        const record = history.realms[COMMODITY_REALM_ID];
        commodities = {at: record?.at ?? Math.round(stat.mtimeMs)};
    } catch (e) {
        // Never scanned.
    }

    return {
        total: ids.length,
        scanned,
        newest,
        oldest,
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
        scan: current,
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

async function start({realms, commodities, concurrency, history, categories}) {
    if (child) {
        throw new ApiError(409, 'Ya hay un escaneo en curso.');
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
    if (parsedCategories) {
        args.push('--categories', parsedCategories.slugs.join(','));
    }

    current = {
        phase: 'starting',
        total: 0,
        done: 0,
        current: [],
        startedAt: Date.now(),
        finishedAt: null,
        cancelled: false,
        error: null,
        message: '',
        commodities: !!commodities,
        history: !!history,
        categories: categorySpec,
        concurrency: resolvedConcurrency,
        realms: {},
    };

    const proc = fork(MAIN_JS, args, {cwd: path.join(ROOT_DIR, 'backend')});
    child = proc;
    let killTimer = null;

    console.log(
        `[scan] Iniciando escaneo (${realms === 'all' ? 'todos los reinos' : realmsArg.split(',').filter(Boolean).length + ' reinos'}` +
        `${commodities ? ' + commodities' : ''}, ${history ? 'con historial por item' : 'modo rapido'}, ` +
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
        if (child) {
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

module.exports = {ApiError, getStatus, start, cancel, isRunning, startAutoScan, stopForShutdown};
