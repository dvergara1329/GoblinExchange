const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const Constants = require('./constants');
const DealState = require('./dealState');
const GlobalState = require('./globalState');
const RegionState = require('./regionState');
const ShatariWriter = require('./shatariWriter');

const DATA_ROOT = path.resolve(Constants.DATA_DIR);
const SCAN_HISTORY_PATH = path.resolve(__dirname, '..', 'scan-history.json');
const REALM_DIR_RE = /^\d+$/;

/**
 * Validates and resolves a connected realm (or commodity) data directory strictly inside backend/data.
 * Rejects non-integer IDs, negative/zero IDs, path traversal, or anything outside DATA_ROOT.
 *
 * @param {number|string} realmId
 * @returns {string}
 */
function resolveSafeRealmDir(realmId) {
    const id = Number(realmId);
    if (!Number.isInteger(id) || id <= 0 || String(id) !== String(realmId).trim()) {
        throw new Error(`ID de reino invalido para borrado: ${realmId}`);
    }
    const baseName = String(id);
    if (!REALM_DIR_RE.test(baseName)) {
        throw new Error(`Nombre de carpeta invalido para borrado: ${baseName}`);
    }
    const target = path.resolve(DATA_ROOT, baseName);
    if (path.dirname(target) !== DATA_ROOT || !target.startsWith(DATA_ROOT + path.sep)) {
        throw new Error(`Ruta fuera de backend/data rechazada: ${target}`);
    }

    return target;
}

/**
 * Lists all numeric realm directory IDs currently present directly under backend/data.
 *
 * @returns {Promise<number[]>}
 */
async function listExistingRealmDirs() {
    let entries;
    try {
        entries = await fsp.readdir(DATA_ROOT, {withFileTypes: true});
    } catch (err) {
        if (err.code === 'ENOENT') {
            return [];
        }
        throw err;
    }

    return entries
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && REALM_DIR_RE.test(entry.name))
        .map(entry => parseInt(entry.name, 10))
        .filter(id => Number.isInteger(id) && id > 0);
}

async function readScanHistory() {
    try {
        const parsed = JSON.parse(await fsp.readFile(SCAN_HISTORY_PATH, 'utf8'));
        parsed.realms ??= {};

        return parsed;
    } catch (err) {
        return {realms: {}};
    }
}

/**
 * Safely deletes saved auction data (state.bin, per-item .bin files, auctionsMap.json) for the
 * requested realm IDs strictly within backend/data, updates scan-history.json and global/state.bin,
 * and resets region/deals files to empty when no realms remain on disk.
 *
 * @param {number[]} realmIds
 * @param {{region?: string}} [options]
 * @returns {Promise<{removedIds: number[], remainingRealmIds: number[]}>}
 */
async function cleanRealmData(realmIds, options = {}) {
    const region = options.region || 'us';
    const uniqueIds = [...new Set((realmIds || []).map(id => Number(id)))];
    const validatedTargets = uniqueIds.map(id => ({id, dir: resolveSafeRealmDir(id)}));

    const removedIds = [];
    for (const {id, dir} of validatedTargets) {
        let stat;
        try {
            stat = await fsp.lstat(dir);
        } catch (err) {
            if (err.code === 'ENOENT') {
                continue;
            }
            throw err;
        }
        if (stat.isSymbolicLink()) {
            throw new Error(`Se rechazo borrar enlace simbolico dentro de backend/data: ${dir}`);
        }
        if (!stat.isDirectory()) {
            throw new Error(`Se esperaba una carpeta de reino en backend/data: ${dir}`);
        }
        await fsp.rm(dir, {recursive: true, force: true});
        removedIds.push(id);
    }

    const cleanedSet = new Set(uniqueIds);

    // Update scan-history.json so deleted realms no longer appear as scanned.
    const history = await readScanHistory();
    let historyChanged = false;
    for (const id of cleanedSet) {
        if (Object.prototype.hasOwnProperty.call(history.realms, id)) {
            delete history.realms[id];
            historyChanged = true;
        }
    }
    const remainingHistoryEntries = Object.values(history.realms);
    if (remainingHistoryEntries.length === 0) {
        if (history.lastScanAt !== undefined || history.lastCategories !== undefined || history.dealsAt !== undefined) {
            delete history.lastScanAt;
            delete history.lastCategories;
            delete history.dealsAt;
            historyChanged = true;
        }
    } else if (historyChanged) {
        const newestAt = remainingHistoryEntries.reduce((max, rec) => Math.max(max, rec?.at || 0), 0);
        if (newestAt > 0) {
            history.lastScanAt = newestAt;
        }
    }
    if (historyChanged || fs.existsSync(SCAN_HISTORY_PATH)) {
        await ShatariWriter(SCAN_HISTORY_PATH, JSON.stringify(history));
    }

    // Update global/state.bin so deleted realms are not kept in snapshot lists.
    await GlobalState.lock();
    try {
        const globalState = await GlobalState.get();
        globalState.snapshots = globalState.snapshots || {};
        globalState.snapshotLists = globalState.snapshotLists || {};
        let globalChanged = false;
        for (const id of cleanedSet) {
            if (Object.prototype.hasOwnProperty.call(globalState.snapshots, id)) {
                delete globalState.snapshots[id];
                globalChanged = true;
            }
            if (Object.prototype.hasOwnProperty.call(globalState.snapshotLists, id)) {
                delete globalState.snapshotLists[id];
                globalChanged = true;
            }
        }
        if (globalChanged || fs.existsSync(path.join(DATA_ROOT, 'global', 'state.bin'))) {
            await GlobalState.put(globalState);
        }
    } finally {
        GlobalState.unlock();
    }

    const remainingRealmIds = await listExistingRealmDirs();
    if (remainingRealmIds.length === 0) {
        await Promise.all([
            RegionState.put(region, {items: {}, arbitrage: {}}),
            DealState.put(region, {items: {}}),
        ]);
    }

    return {removedIds, remainingRealmIds};
}

module.exports = {
    DATA_ROOT,
    resolveSafeRealmDir,
    listExistingRealmDirs,
    cleanRealmData,
};
