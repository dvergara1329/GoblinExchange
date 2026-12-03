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
const UNLINK_BATCH_SIZE = 64;
const PROGRESS_THROTTLE_MS = 120;

const yieldEventLoop = () => new Promise(resolve => setImmediate(resolve));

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
 * Asynchronously deletes a realm directory in small batches, yielding to the event loop between
 * batches so HTTP status requests stay responsive even with tens of thousands of .bin files.
 *
 * @param {string} rootDir
 * @param {(delta: {files: number, bytes: number}) => void} [onBatch]
 * @returns {Promise<{filesRemoved: number, bytesFreed: number}>}
 */
async function removeDirBatched(rootDir, onBatch) {
    const dirsToRemove = [];
    const stack = [rootDir];
    let filesRemoved = 0;
    let bytesFreed = 0;

    while (stack.length > 0) {
        const currentDir = stack.pop();
        dirsToRemove.push(currentDir);

        let entries;
        try {
            entries = await fsp.readdir(currentDir, {withFileTypes: true});
        } catch (err) {
            if (err.code === 'ENOENT') {
                continue;
            }
            throw err;
        }

        const filePaths = [];
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isSymbolicLink()) {
                throw new Error(`Se rechazo borrar enlace simbolico dentro de backend/data: ${fullPath}`);
            }
            if (entry.isDirectory()) {
                stack.push(fullPath);
            } else {
                filePaths.push(fullPath);
            }
        }

        for (let i = 0; i < filePaths.length; i += UNLINK_BATCH_SIZE) {
            const batch = filePaths.slice(i, i + UNLINK_BATCH_SIZE);
            let batchFiles = 0;
            let batchBytes = 0;

            await Promise.all(batch.map(async filePath => {
                try {
                    const stat = await fsp.lstat(filePath);
                    if (stat.isSymbolicLink()) {
                        throw new Error(`Se rechazo borrar enlace simbolico dentro de backend/data: ${filePath}`);
                    }
                    const size = Number.isFinite(stat.size) ? stat.size : 0;
                    await fsp.unlink(filePath);
                    batchFiles++;
                    batchBytes += size;
                } catch (err) {
                    if (err.code !== 'ENOENT') {
                        throw err;
                    }
                }
            }));

            filesRemoved += batchFiles;
            bytesFreed += batchBytes;
            if (onBatch && (batchFiles > 0 || batchBytes > 0)) {
                onBatch({files: batchFiles, bytes: batchBytes});
            }
            await yieldEventLoop();
        }
    }

    // Remove subdirectories deepest-first.
    for (let i = dirsToRemove.length - 1; i >= 0; i--) {
        const dirPath = dirsToRemove[i];
        try {
            await fsp.rmdir(dirPath);
        } catch (err) {
            if (err.code === 'ENOENT') {
                continue;
            }
            // Fallback in case a stray entry appeared concurrently.
            await fsp.rm(dirPath, {recursive: true, force: true});
        }
        if ((dirsToRemove.length - i) % UNLINK_BATCH_SIZE === 0) {
            await yieldEventLoop();
        }
    }

    return {filesRemoved, bytesFreed};
}

function belongsToRegion(id, region, regionRealmSet) {
    if (regionRealmSet) {
        return regionRealmSet.has(id);
    }
    if (region === 'usf' || region === 'euf' || region === 'twf' || region === 'krf') {
        return id >= Constants.FOREVER_ID_BASE;
    }

    return id < Constants.FOREVER_ID_BASE;
}

/**
 * Safely deletes saved auction data (state.bin, per-item .bin files, auctionsMap.json) for the
 * requested realm IDs strictly within backend/data, updates scan-history.json and global/state.bin,
 * and resets that region's region/deals files to empty when no realms of that region remain on disk.
 *
 * @param {number[]} realmIds
 * @param {{region?: string, regionRealmIds?: number[], onProgress?: (info: object) => void}} [options]
 * @returns {Promise<{removedIds: number[], remainingRealmIds: number[], remainingRegionRealmIds: number[], filesRemoved: number, bytesFreed: number, durationMs: number}>}
 */
async function cleanRealmData(realmIds, options = {}) {
    const startedAt = Date.now();
    const region = options.region || 'us';
    const regionRealmSet = Array.isArray(options.regionRealmIds) && options.regionRealmIds.length
        ? new Set(options.regionRealmIds.map(id => Number(id)))
        : null;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const uniqueIds = [...new Set((realmIds || []).map(id => Number(id)))];
    const validatedTargets = uniqueIds.map(id => ({id, dir: resolveSafeRealmDir(id)}));

    // Resolve which target directories actually exist on disk so progress total is exact.
    const existingTargets = [];
    for (const target of validatedTargets) {
        let stat;
        try {
            stat = await fsp.lstat(target.dir);
        } catch (err) {
            if (err.code === 'ENOENT') {
                continue;
            }
            throw err;
        }
        if (stat.isSymbolicLink()) {
            throw new Error(`Se rechazo borrar enlace simbolico dentro de backend/data: ${target.dir}`);
        }
        if (!stat.isDirectory()) {
            throw new Error(`Se esperaba una carpeta de reino en backend/data: ${target.dir}`);
        }
        existingTargets.push(target);
    }

    const total = existingTargets.length;
    const removedIds = [];
    let done = 0;
    let filesRemoved = 0;
    let bytesFreed = 0;
    let lastEmitAt = 0;

    const emit = (stage, currentId, force = false) => {
        if (!onProgress) {
            return;
        }
        const now = Date.now();
        if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) {
            return;
        }
        lastEmitAt = now;
        onProgress({
            stage,
            done,
            total,
            currentId,
            filesRemoved,
            bytesFreed,
        });
    };

    emit('deleting', existingTargets[0]?.id ?? null, true);

    for (const {id, dir} of existingTargets) {
        emit('deleting', id, true);
        await removeDirBatched(dir, ({files, bytes}) => {
            filesRemoved += files;
            bytesFreed += bytes;
            emit('deleting', id, false);
        });
        removedIds.push(id);
        done++;
        emit('deleting', id, true);
        await yieldEventLoop();
    }

    emit('updating-state', null, true);

    const cleanedSet = new Set(uniqueIds);

    // Update scan-history.json so deleted realms no longer appear as scanned (isolated per region).
    const history = await readScanHistory();
    history.byRegion ??= {};
    let historyChanged = false;
    for (const id of cleanedSet) {
        if (Object.prototype.hasOwnProperty.call(history.realms, id)) {
            delete history.realms[id];
            historyChanged = true;
        }
    }

    const remainingRegionHistory = Object.entries(history.realms)
        .filter(([idStr]) => belongsToRegion(Number(idStr), region, regionRealmSet))
        .map(([, rec]) => rec);

    if (remainingRegionHistory.length === 0) {
        if (history.byRegion[region]) {
            delete history.byRegion[region];
            historyChanged = true;
        }
        if (region === 'us' && (history.lastScanAt !== undefined || history.lastCategories !== undefined || history.dealsAt !== undefined)) {
            delete history.lastScanAt;
            delete history.lastCategories;
            delete history.dealsAt;
            historyChanged = true;
        }
    } else if (historyChanged) {
        const newestRegionAt = remainingRegionHistory.reduce((max, rec) => Math.max(max, rec?.at || 0), 0);
        if (newestRegionAt > 0) {
            history.byRegion[region] ??= {};
            history.byRegion[region].lastScanAt = newestRegionAt;
            if (region === 'us') {
                history.lastScanAt = newestRegionAt;
            }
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
    const remainingRegionRealmIds = remainingRealmIds.filter(id => belongsToRegion(id, region, regionRealmSet));
    if (remainingRegionRealmIds.length === 0) {
        await Promise.all([
            RegionState.put(region, {items: {}, arbitrage: {}}),
            DealState.put(region, {items: {}}),
        ]);
    }

    return {
        removedIds,
        remainingRealmIds,
        remainingRegionRealmIds,
        filesRemoved,
        bytesFreed,
        durationMs: Date.now() - startedAt,
    };
}

module.exports = {
    DATA_ROOT,
    resolveSafeRealmDir,
    listExistingRealmDirs,
    cleanRealmData,
};
