const process = require('process');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs').promises;
const Path = require('path');

const Aliveness = require('./aliveness');
const BNet = require('./battlenet');
const Categories = require('./categories');
const CleanData = require('./cleanData');
const dateFormat = require('dateformat');
const DealState = require('./dealState');
const ItemKeySerialize = require('./itemKeySerialize');
const Runner = require('./runner');
const RunOnce = require('./runOnce');
const ShatariWriter = require('./shatariWriter');
const {mapPool, getCpuCount, getDefaultConcurrency} = require('./pool');
const RealmState = require('./realmState');
const RegionState = require('./regionState');
const TokenState = require('./tokenState');
const GlobalState = require('./globalState');
const Constants = require('./constants');
const CommodityRealm = require('./commodityRealm');

// Strip milliseconds from JSON representations of dates, since we always deal in whole seconds.
Date.prototype.toJSON = function () {
    return this.toISOString().substring(0, 19) + 'Z';
};

const api = new BNet();
const regions = [
    api.REGION_US,
    api.REGION_US_FOREVER,
];

const CONCURRENT_REALM_LIMIT = 4;
const SCAN_CONCURRENCY_DEFAULT = getDefaultConcurrency();
const SCAN_CONCURRENCY_MAX = 12;

const scanMinutes = Math.max(5, parseInt(process.env.SCAN_INTERVAL_MINUTES || '60', 10) || 60);
const DEALS_INTERVAL = 30 * Constants.MS_MINUTE;
const MAX_ALIVENESS_DELAY = 10 * Constants.MS_MINUTE;
const MAX_SNAPSHOT_INTERVAL = scanMinutes * Constants.MS_MINUTE;
const SNAPSHOTS_FOR_INTERVAL = 36;
const TOKEN_INTERVAL = 20 * Constants.MS_MINUTE + 10 * Constants.MS_SEC;

let aliveness;
let realmList = {};
let realmMeta = {};
let itemList = {};
let dealsLastRun = {};
let dealsRunning = false;
let pendingDealsRefresh = false;
let scanMode = false;
let saveItemHistory = process.argv.includes('--history');

const realmQueue = {
    pending: [],
    running: [],
    timers: {},
};

async function ensureInitialGlobalStates() {
    const fileExists = async (relPath) => {
        try {
            await fs.stat(Path.resolve(Constants.DATA_DIR, relPath));
            return true;
        } catch (err) {
            if (err.code === 'ENOENT') {
                return false;
            }
            throw err;
        }
    };

    if (!(await fileExists('global/state.bin'))) {
        await GlobalState.put({snapshots: {}, snapshotLists: {}});
    }
    for (const region of regions) {
        if (!(await fileExists(`global/region-${region}.bin`))) {
            await RegionState.put(region, {items: {}, arbitrage: {}});
        }
        if (!(await fileExists(`global/deals-${region}.bin`))) {
            await DealState.put(region, {items: {}});
        }
    }
}

async function main() {
    if ((process.argv[2] || '') === 'init') {
        await ensureInitialGlobalStates();

        return;
    }
    if ((process.argv[2] || '') === 'scan') {
        await runScan(process.argv.slice(3));

        return;
    }

    aliveness = new Aliveness(MAX_ALIVENESS_DELAY);

    if ((process.argv[2] || '') === 'deals') {
        const targetRegion = process.argv[3] || 'us';
        await initLists(targetRegion);
        await updateDeals(targetRegion);
        const dealsAt = Date.now();
        try {
            const history = await readScanHistory();
            history.byRegion ??= {};
            history.byRegion[targetRegion] ??= {};
            history.byRegion[targetRegion].dealsAt = dealsAt;
            history.byRegion[targetRegion].dealsMinMedianGold = DEALS_MIN_MEDIAN_GOLD;
            if (targetRegion === 'us') {
                history.dealsAt = dealsAt;
            }
            await ShatariWriter(SCAN_HISTORY_PATH, JSON.stringify(history));
        } catch (e) {
            logMsg(`Could not save scan history after deals rebuild: ${e?.message ?? e}`);
        }

        aliveness.close();

        return;
    }

    // Run this only once.
    let runOnce = new RunOnce('shatari');
    try {
        await runOnce.start();
    } catch (e) {
        if (e === 'Already running') {
            logMsg("Scanner is already running.");
            aliveness.close();
            return;
        }

        throw e;
    }

    const clearRealmTimers = () => {
        for (let k in realmQueue.timers) {
            if (realmQueue.timers.hasOwnProperty(k)) {
                clearTimeout(realmQueue.timers[k]);
                delete realmQueue.timers[k];
            }
        }
        realmQueue.pending = [];
    };

    let abortLoop = false;
    process.on('SIGINT', () => {
        logMsg("Received SIGINT");
        abortLoop = true;
        clearRealmTimers();
    });
    process.on('SIGTERM', () => {
        logMsg("Received SIGTERM");
        abortLoop = true;
        clearRealmTimers();
    });
    process.on('beforeExit', () => {
        logMsg("Empty event loop, exiting..");
    });

    await ensureInitialGlobalStates();
    await initLists();

    const realmIds = Object.keys(realmList).map(id => parseInt(id));
    if (!realmIds.length) {
        logMsg("No realms in list?!");
        process.exit(2);
    }

    // Init realm timers.
    const initRealmCheck = async function (realmId) {
        setPendingTimer(realmId, await RealmState.get(realmId, true));
    };
    const initTokenCheck = async function (region) {
        setPendingTokenTimer(region, await TokenState.get(region));
    };
    logMsg("Initializing US realm timers.");
    let initPromises = [];
    realmIds.forEach(realmId => initPromises.push(initRealmCheck(realmId)));
    regions
        .map(CommodityRealm.getRealmForRegion)
        .filter(realmId => !!realmId)
        .forEach(realmId => initPromises.push(initRealmCheck(realmId)));
    regions
        .filter(region => api.getProduct(region) !== Constants.PRODUCT_FOREVER)
        .forEach(region => initPromises.push(initTokenCheck(region)));
    await Promise.all(initPromises);
    initPromises = undefined;
    logQueueStatus();

    // Main loop (continuous until SIGINT/SIGTERM).
    while (!abortLoop) {
        await checkPendingRealms();
        if (!abortLoop && !dealsRunning) {
            const queueIdle = realmQueue.running.length === 0 && realmQueue.pending.length === 0;
            const periodicDue = regions.find(region =>
                dealsLastRun[region] && (dealsLastRun[region] + DEALS_INTERVAL < Date.now())
            );
            if ((queueIdle && pendingDealsRefresh) || periodicDue) {
                pendingDealsRefresh = false;
                for (const region of regions) {
                    await updateDeals(region);
                }
            }
            await (new Promise(resolve => setTimeout(resolve, 3 * Constants.MS_SEC)));
        }
    }

    // Clean up timers to exit.
    clearRealmTimers();

    aliveness.close();
    runOnce.finish();
}

/**
 * Initializes our global list variables.
 *
 * @param {string|undefined} [onlyRegion]
 * @return {Promise<void>}
 */
async function initLists(onlyRegion) {
    const targetRegions = regions.filter(region => region === (onlyRegion ?? region));
    const products = new Set(targetRegions.map(api.getProduct));
    const loadedProducts = new Set();

    for (const product of products) {
        const listPath = Path.resolve(Constants.GAME_DIR(product), 'items.all.json');
        try {
            const listJson = await fs.readFile(listPath);
            itemList[product] = JSON.parse(listJson);
            loadedProducts.add(product);
        } catch (err) {
            if (err.code === 'ENOENT' && !onlyRegion) {
                logMsg(`Skipping product "${product}": ${listPath} not found.`);
                continue;
            }
            if (err.code === 'ENOENT') {
                throw new Error(`Faltan los datos de juego para "${product}" (${listPath}).`);
            }
            throw err;
        }
    }

    realmList = await fetchRealmList(onlyRegion, loadedProducts);
}

/**
 * Prints a message to the log.
 *
 * @param {string} message
 * @param {number} [realm]
 */
function logMsg(message, realm) {
    const date = dateFormat(new Date(), 'yyyy-mm-dd HH:MM:ss');
    let prefix = '';
    if (realm) {
        const region = realmList[realm] || CommodityRealm.getRegionForRealm(realm);
        prefix = ' ' + (region || 'unknown').toUpperCase() + ` realm ${realm}`;
        if (region && api.hasFactionHouses(region)) {
            const factionData = api.stripFactionMask(region, realm);
            if (factionData.rulesetName) {
                prefix += ` (${factionData.rulesetName} ${factionData.faction}, AH ${factionData.house})`;
            } else if (factionData.faction) {
                prefix += ` (${factionData.realm} ${factionData.faction})`;
            }
        }
    }

    console.log(`${date}${prefix} ${message}`);
}

//            //
// WoW Tokens //
//            //

async function checkToken(region) {
    logMsg(region + " token: Checking price.");
    const tokenState = await TokenState.get(region);
    let response;
    try {
        response = await api.fetch(region, '/data/wow/token/index');
    } catch (e) {
        response = {status: 500};
        logMsg("Error during token data fetch");
        console.log(e);
    }

    if (response.status === 200) {
        const now = Date.now();
        const thisSnapshot = response.data.last_updated_timestamp;
        const price = response.data.price;

        if (thisSnapshot > (tokenState.snapshot || 0)) {
            logMsg(region + " token: Found new snapshot from " + ((now - thisSnapshot) / Constants.MS_SEC) +
                " seconds ago: " + (price / 10000).toLocaleString() + "g.");
            tokenState.snapshot = thisSnapshot;
            tokenState.price = price;

            const tooOld = thisSnapshot - Constants.MAX_HISTORY;
            tokenState.snapshots = tokenState.snapshots || [];
            for (let snapshot, x = 0; snapshot = tokenState.snapshots[x]; x++) {
                if (snapshot[0] < tooOld || snapshot[0] === thisSnapshot) {
                    tokenState.snapshots.splice(x--, 1);
                }
            }
            tokenState.snapshots.push([tokenState.snapshot, tokenState.price]);
            tokenState.snapshots.sort(function (a, b) {
                return a[0] - b[0];
            });

            await TokenState.put(region, tokenState);
        } else {
            logMsg(region + " token: Found old/current snapshot from " + ((now - thisSnapshot) / Constants.MS_SEC) + " seconds ago.");
        }
    }

    setPendingTokenTimer(region, tokenState);
}

function setPendingTokenTimer(region, tokenState) {
    const timerKey = 'wowtoken-' + region;
    if (realmQueue.timers[timerKey]) {
        clearTimeout(realmQueue.timers[timerKey]);
    }
    delete realmQueue.timers[timerKey];

    const now = Date.now();
    let delay = 5 * Constants.MS_MINUTE;

    if (tokenState.snapshot) {
        const nextExpected = tokenState.snapshot + TOKEN_INTERVAL;
        if (nextExpected > now) {
            delay = nextExpected - now;
        }
    }

    logMsg(region + " token: Next check at " + dateFormat(new Date(now + delay), 'yyyy-mm-dd HH:MM:ss'));

    realmQueue.timers[timerKey] = setTimeout(() => {
        delete realmQueue.timers[timerKey];
        checkToken(region);
    }, delay);
}

//             //
// Deals Lists //
//             //

const DEALS_MIN_MEDIAN_GOLD = 0;

async function updateDeals(region) {
    const product = api.getProduct(region);
    if (!itemList[product]) {
        logMsg(`${region} deals: skipping (no item catalog loaded for ${product}).`);
        return;
    }
    const hasRegionalCommodities = CommodityRealm.hasRegionalCommodities(region);
    const isForever = product === Constants.PRODUCT_FOREVER;
    const minDealMedian = DEALS_MIN_MEDIAN_GOLD * Constants.COPPER_GOLD;
    const minOfferedForPercentile = isForever ? 6 : 15;

    dealsLastRun[region] = Date.now();
    dealsRunning = true;

    logMsg(region + " deals: starting.");
    let realmIds = Object.keys(realmList).filter(realmId => realmList[realmId] === region).map(id => parseInt(id));
    {
        const commRealmId = CommodityRealm.getRealmForRegion(region);
        if (commRealmId) {
            realmIds.push(commRealmId);
        }
    }

    let seenPrices = {};
    let availablePrices = {};

    const getMedian = values => {
        if (values.length % 2 === 1) {
            return values[Math.floor(values.length / 2)];
        } else {
            let value1 = values[values.length / 2 - 1];
            let value2 = values[values.length / 2];
            return Math.round((value1 + value2) / 2);
        }
    };

    while (realmIds.length) {
        aliveness.checkIn();
        let realmId = realmIds.pop();
        let realmState = await RealmState.get(realmId);
        if (!realmState || !realmState.summary) {
            continue;
        }
        let isCommodityRealm = CommodityRealm.isCommodityRealm(realmId);
        Object.keys(realmState.summary).forEach(itemKey => {
            let price = realmState.summary[itemKey][1];
            // Items vanished during a scanned category already have quantity = 0; unscanned categories
            // preserve their earlier snapshot timestamp and quantity so mixed scans stay intact.
            let quantity = realmState.summary[itemKey][2];
            let parsedKey = ItemKeySerialize.parse(itemKey);
            let item = itemList[product][parsedKey.itemId];

            if (isCommodityRealm || !item || (hasRegionalCommodities && item.stack > 1)) {
                return;
            }

            if (price > 0) {
                seenPrices[itemKey] = seenPrices[itemKey] || [];
                seenPrices[itemKey].push(price);
                if (quantity > 0) {
                    availablePrices[itemKey] = availablePrices[itemKey] || [];
                    availablePrices[itemKey].push(price);
                }
            }
        });
        realmState = null;
    }
    logMsg(`${region} deals: data collected for ` +
        `${Object.keys(seenPrices).length} deals items, ` +
        `${Object.keys(availablePrices).length} arbitrage items.`);

    aliveness.checkIn();
    let dealState = {
        items: {},
    };
    let regionState = {
        arbitrage: {},
        items: {},
    };
    Object.keys(seenPrices).forEach(itemKey => {
        let offered = availablePrices[itemKey] || [];
        if (offered.length) {
            offered.sort((a, b) => a - b);
            regionState.items[itemKey] = getMedian(offered);

            let parsedKey = ItemKeySerialize.parse(itemKey);
            if (
                (!isForever && parsedKey.itemId === Constants.ITEM_PET_CAGE) ||
                !parsedKey.itemLevel ||
                !(itemList[product][parsedKey.itemId]?.expansion < Constants.VARIATION_EXPANSION_CUTOFF[product])
            ) {
                regionState.arbitrage[itemKey] = {
                    realms: offered.length,
                    min: offered[0],
                };
            }
        }

        seenPrices[itemKey].sort((a, b) => a - b);
        let median = getMedian(seenPrices[itemKey]);
        if (median < minDealMedian) {
            return;
        }

        let dealPrice = median;
        if (offered.length >= minOfferedForPercentile) {
            dealPrice = Math.min(dealPrice, offered[Math.floor(offered.length / 3)]);
        }

        dealState.items[itemKey] = [median, dealPrice];
    });

    await Promise.all([
        DealState.put(region, dealState),
        RegionState.put(region, regionState),
    ]);
    dealsLastRun[region] = Date.now();
    dealsRunning = false;
    logMsg(`${region} deals: finished updating deals/arbitrage (${Object.keys(regionState.arbitrage).length} arbitrage entries, ${Object.keys(dealState.items).length} deals).`);
}

//             //
// Realm Queue //
//             //

async function checkPendingRealms() {
    const fillRunning = function () {
        while (realmQueue.running.length < CONCURRENT_REALM_LIMIT) {
            if (!realmQueue.pending.length) {
                break;
            }

            let realmId = realmQueue.pending.shift();
            realmQueue.running.push(Runner.wrap(processConnectedRealm(realmId)));
        }
    };

    fillRunning();

    const processedOne = !!realmQueue.running.length;
    aliveness.checkIn();

    while (realmQueue.running.length) {
        logQueueStatus();

        try {
            await Runner.waitForOne(realmQueue.running);
        } catch (e) {
            logMsg("Error while processing some realm...");
            console.log(e);
        }

        fillRunning();
        aliveness.checkIn(true);
    }

    if (processedOne) {
        logQueueStatus();
    }
}

function logQueueStatus() {
    logMsg('' +
        realmQueue.pending.length + ' realms pending, ' +
        realmQueue.running.length + ' realms running, ' +
        Object.keys(realmQueue.timers).length + ' realm timers waiting.'
    );
}

function nextCheckTimestamp(realmState) {
    if (!realmState.lastCheck) {
        return 0;
    }

    let minInterval;
    {
        const snapshots = realmState.snapshots || [];
        const intervals = snapshots
            .slice(-1 * SNAPSHOTS_FOR_INTERVAL)
            .map((value, index, array) => index === 0 ? null : (value - array[index - 1]));
        intervals[0] = MAX_SNAPSHOT_INTERVAL;

        const windows = intervals
            .map((value, index, array) => Math.max(...array.slice(index, index + 3)));

        minInterval = Math.min(MAX_SNAPSHOT_INTERVAL, ...windows);
    }

    const expectedUpdate = (realmState.snapshot || realmState.lastCheck) + minInterval;
    const overdue = realmState.lastCheck - expectedUpdate;

    if (overdue < 0) {
        return Math.max(
            expectedUpdate - 45 * Constants.MS_SEC,
            realmState.lastCheck + Constants.MS_MINUTE,
        );
    }

    if (overdue < 5 * Constants.MS_MINUTE) {
        return realmState.lastCheck + Constants.MS_MINUTE;
    }

    if (overdue < 30 * Constants.MS_MINUTE) {
        return realmState.lastCheck + 5 * Constants.MS_MINUTE;
    }

    if (overdue < 120 * Constants.MS_MINUTE) {
        return realmState.lastCheck + 15 * Constants.MS_MINUTE;
    }

    return realmState.lastCheck + 30 * Constants.MS_MINUTE;
}

function setPendingTimer(connectedRealmId, realmState) {
    if (scanMode) {
        return;
    }

    if (realmQueue.timers[connectedRealmId]) {
        clearTimeout(realmQueue.timers[connectedRealmId]);
    }
    delete realmQueue.timers[connectedRealmId];

    const now = Date.now();
    const nextCheck = nextCheckTimestamp(realmState);
    if (nextCheck < now) {
        realmQueue.pending.push(connectedRealmId);

        return;
    }

    logMsg("Next check at " + dateFormat(new Date(nextCheck), 'yyyy-mm-dd HH:MM:ss'), connectedRealmId);

    realmQueue.timers[connectedRealmId] = setTimeout(() => {
        delete realmQueue.timers[connectedRealmId];
        realmQueue.pending.push(connectedRealmId);
    }, nextCheck - now);
}

//                  //
// Realm Processing //
//                  //

async function fetchRealmList(onlyRegion, loadedProducts = null) {
    const result = {};
    realmMeta = {};
    const listPath = Path.resolve(__dirname, '..', 'realms', 'realm-list.json');
    let rawList;
    try {
        rawList = await fs.readFile(listPath, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') {
            throw new Error(`No se encontro ${listPath}. Ejecuta primero "node backend/src/realmList.js" o usa start.bat.`);
        }
        throw err;
    }

    Object.values(JSON.parse(rawList))
        .filter(realm => {
            if (realm.region !== (onlyRegion ?? realm.region) || !regions.includes(realm.region)) {
                return false;
            }
            if (loadedProducts && !loadedProducts.has(api.getProduct(realm.region))) {
                return false;
            }
            return true;
        })
        .forEach(realm => {
            result[realm.connectedId] = realm.region;
            realmMeta[realm.connectedId] = realm;
        });

    return result;
}

//          //
// Scan mode //
//          //

const SCAN_HISTORY_PATH = Path.resolve(__dirname, '..', 'scan-history.json');

async function getCatalogSignature(product) {
    const hash = crypto.createHash('sha256');
    const gameDir = Constants.GAME_DIR(product);
    for (const filename of ['items.all.json', 'bonuses.json']) {
        try {
            const buf = await fs.readFile(Path.resolve(gameDir, filename));
            hash.update(filename);
            hash.update('\0');
            hash.update(buf);
        } catch (err) {
            if (err.code !== 'ENOENT') {
                throw err;
            }
        }
    }

    return hash.digest('hex').slice(0, 16);
}

async function readScanHistory() {
    try {
        const parsed = JSON.parse(await fs.readFile(SCAN_HISTORY_PATH, 'utf8'));
        parsed.realms ??= {};

        return parsed;
    } catch (e) {
        return {realms: {}};
    }
}

/**
 * One-shot scan of the requested connected realms, then a deals/arbitrage refresh. When started with fork(), progress
 * is reported to the parent via process.send, and {action: 'cancel'} on the IPC channel stops after in-flight realms.
 *
 * Args: --realms all|<id,id,...> [--commodities] [--history] [--clean] [--categories all|<slug,slug,...>] [--concurrency N]
 */
function parseScanConcurrency(args) {
    const index = args.indexOf('--concurrency');
    if (index < 0) {
        return SCAN_CONCURRENCY_DEFAULT;
    }
    const parsed = parseInt(args[index + 1], 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
        return SCAN_CONCURRENCY_DEFAULT;
    }

    return Math.min(SCAN_CONCURRENCY_MAX, parsed);
}

async function runScan(args) {
    scanMode = true;

    const regionIndex = args.indexOf('--region');
    const targetRegion = (regionIndex >= 0 ? (args[regionIndex + 1] || 'us') : 'us').toLowerCase();
    const optIndex = args.indexOf('--realms');
    const realmsArg = optIndex >= 0 ? (args[optIndex + 1] || '') : 'all';
    const catIndex = args.indexOf('--categories');
    const categoriesArg = catIndex >= 0 ? (args[catIndex + 1] ?? '') : 'all';
    const hasRegionalCommodities = CommodityRealm.hasRegionalCommodities(targetRegion);
    const includeCommodities = hasRegionalCommodities && args.includes('--commodities');
    const includeHistory = args.includes('--history');
    const cleanBeforeScan = args.includes('--clean');
    saveItemHistory = includeHistory;
    let concurrency = parseScanConcurrency(args);

    let selectedCategories = null;
    let categoriesParseError = null;
    try {
        selectedCategories = Categories.parseCategories(categoriesArg);
    } catch (err) {
        categoriesParseError = err.message || String(err);
    }
    const requestedCategories = selectedCategories ? selectedCategories.slugs : 'all';

    const status = {
        phase: 'starting',
        stage: cleanBeforeScan ? 'cleaning' : 'authenticating',
        region: targetRegion,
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
        message: cleanBeforeScan ? 'Borrando datos antiguos...' : 'Preparando escaneo...',
        commodities: includeCommodities,
        history: includeHistory,
        clean: cleanBeforeScan,
        categories: requestedCategories,
        concurrency,
        realms: {},
    };
    const report = () => {
        if (process.send && process.connected) {
            try {
                process.send({type: 'scan-status', status});
            } catch (e) {
                // Parent went away.
            }
        }
    };
    const finish = async (code) => {
        status.finishedAt = Date.now();
        report();
        if (aliveness) {
            aliveness.close();
        }
        await new Promise(resolve => setTimeout(resolve, 200));
        process.exit(code);
    };

    let cancelRequested = false;
    const requestCancel = () => {
        if (!cancelRequested) {
            logMsg("Cancel requested: finishing realms already in progress.");
        }
        cancelRequested = true;
        status.cancelled = true;
    };
    process.on('message', m => {
        if (m && m.action === 'cancel') {
            requestCancel();
        }
    });
    process.on('SIGINT', requestCancel);
    process.on('SIGTERM', requestCancel);
    process.on('disconnect', requestCancel);

    aliveness = new Aliveness(MAX_ALIVENESS_DELAY);

    if (!regions.includes(targetRegion)) {
        status.phase = 'error';
        status.error = 'invalid-region';
        status.message = `Region no soportada: ${targetRegion}`;
        logMsg(status.message);
        await finish(2);
    }

    if (categoriesParseError) {
        status.phase = 'error';
        status.error = 'invalid-categories';
        status.message = categoriesParseError;
        logMsg(status.message);
        await finish(2);
    }

    const runOnce = new RunOnce('shatari');
    try {
        await runOnce.start();
    } catch (e) {
        if (e === 'Already running') {
            status.phase = 'error';
            status.error = 'already-running';
            status.message = 'Ya hay otro escaner (main.js) en ejecucion. Cierralo e intentalo de nuevo.';
            logMsg(status.message);
            await finish(3);
        }

        throw e;
    }

    try {
        await ensureInitialGlobalStates();
        await initLists(targetRegion);

        const available = new Set(Object.keys(realmList).map(id => parseInt(id)));
        const regionCommodityId = CommodityRealm.getRealmForRegion(targetRegion);
        const regionRealmIds = [...available, ...(regionCommodityId ? [regionCommodityId] : [])];
        let ids;
        if (realmsArg === 'all') {
            // Skip upcoming houses (e.g. Hardcore before Blizzard opens it) on "all" scans.
            ids = [...available].filter(id => !realmMeta[id]?.upcoming);
        } else {
            ids = realmsArg.split(',').map(id => parseInt(id)).filter(id => available.has(id));
        }
        ids = [...new Set(ids)];
        if (includeCommodities && regionCommodityId) {
            ids.push(regionCommodityId);
        }
        if (!ids.length) {
            status.phase = 'error';
            status.error = 'no-realms';
            status.message = 'No hay reinos validos para escanear.';
            logMsg(status.message);
            runOnce.finish();
            await finish(2);
        }

        if (cleanBeforeScan) {
            status.stage = 'cleaning';
            status.message = 'Borrando datos antiguos de los reinos seleccionados...';
            report();
            const cleaned = await CleanData.cleanRealmData(ids, {
                region: targetRegion,
                regionRealmIds,
                onProgress: info => {
                    status.cleanProgress = {
                        stage: info.stage,
                        done: info.done,
                        total: info.total,
                        currentId: info.currentId ?? null,
                        filesRemoved: info.filesRemoved,
                        bytesFreed: info.bytesFreed,
                    };
                    if (info.stage === 'updating-state') {
                        status.message = 'Actualizando estado global antes de escanear...';
                    } else if (info.total > 0) {
                        const shown = Math.min(info.total, info.done + (info.done < info.total ? 1 : 0));
                        status.message = `Borrando datos antiguos: reino ${shown} de ${info.total}...`;
                    }
                    report();
                },
            });
            logMsg(`Clean before scan (${targetRegion}): removed ${cleaned.removedIds.length} realm data folder(s) (${cleaned.filesRemoved} files) inside backend/data.`);
            status.cleanProgress = null;
            status.message = '';
        }

        status.stage = 'authenticating';
        status.message = 'Autenticando con Battle.net...';
        report();
        await api.authenticate();

        status.total = ids.length;
        status.phase = 'realms';
        status.stage = 'scanning';
        status.message = '';
        status.concurrency = concurrency;
        status.realmsStartedAt = Date.now();
        ids.forEach(id => status.realms[id] = {state: 'pending'});
        report();
        logMsg(
            `Scan: ${ids.length} realms requested, concurrency ${concurrency} (${getCpuCount()} CPUs), ` +
            `mode ${includeHistory ? 'full (per-item history)' : 'fast (current state only)'}, ` +
            `${cleanBeforeScan ? 'clean before scan, ' : ''}` +
            `categories ${requestedCategories === 'all' ? 'all' : requestedCategories.join(',')}.`
        );

        api.setRateLimitHandler(statusCode => {
            const next = Math.max(1, concurrency - 1);
            if (next < concurrency) {
                logMsg(`Battle.net respondio HTTP ${statusCode}. Concurrencia ${concurrency} -> ${next}.`);
                concurrency = next;
                status.concurrency = concurrency;
                report();
            }
        });

        const catalogSignature = await getCatalogSignature(api.getProduct(targetRegion));
        const history = await readScanHistory();
        let historyWrite = Promise.resolve();
        let durationSumMs = 0;
        let durationCount = 0;

        const scanRealm = async (realmId) => {
            const realmStartedAt = Date.now();
            status.realms[realmId] = {state: 'running', step: 'downloading', startedAt: realmStartedAt};
            status.current.push(realmId);
            report();

            const prevRecord = history.realms[realmId];
            const catalogMatches = !catalogSignature || prevRecord?.catalogSignature === catalogSignature;
            const allowNotModified = Boolean(prevRecord) &&
                catalogMatches &&
                Categories.coversRequestedCategories(prevRecord.categories, requestedCategories) &&
                (!includeHistory || !!prevRecord.history);

            const result = await processConnectedRealm(realmId, {
                allowedClasses: selectedCategories?.classSet ?? null,
                allowedClassIds: selectedCategories?.classIds ?? null,
                allowNotModified,
                onStep: step => {
                    if (status.realms[realmId] && status.realms[realmId].state === 'running') {
                        status.realms[realmId].step = step;
                        report();
                    }
                },
            })
                .catch(error => {
                    logMsg("Error while processing realm", realmId);
                    console.log(error);

                    return {outcome: 'error', snapshot: null, detail: error?.message ?? (error ? String(error) : 'fallo al procesar las subastas')};
                });

            const at = Date.now();
            const durationMs = Math.max(50, at - realmStartedAt);
            durationSumMs += durationMs;
            durationCount++;
            status.avgRealmMs = Math.round(durationSumMs / durationCount);
            status.realms[realmId] = {state: 'done', outcome: result.outcome, at, durationMs, detail: result.detail || undefined};
            status.current = status.current.filter(id => id !== realmId);
            status.done++;
            if (result.outcome !== 'error') {
                const sameSnapshot = result.snapshot != null && result.snapshot === prevRecord?.snapshot;
                const realmCategories = sameSnapshot
                    ? Categories.mergeSnapshotCategories(prevRecord?.categories, requestedCategories)
                    : requestedCategories;
                const realmHistory = sameSnapshot
                    ? Boolean(prevRecord?.history || includeHistory)
                    : includeHistory;
                history.byRegion ??= {};
                history.byRegion[targetRegion] ??= {};
                history.realms[realmId] = {
                    at,
                    region: targetRegion,
                    outcome: result.outcome,
                    snapshot: result.snapshot,
                    categories: realmCategories,
                    history: realmHistory,
                    catalogSignature,
                };
                history.byRegion[targetRegion].lastScanAt = at;
                history.byRegion[targetRegion].lastCategories = requestedCategories;
                if (targetRegion === 'us') {
                    history.lastScanAt = at;
                    history.lastCategories = requestedCategories;
                }
                historyWrite = historyWrite
                    .then(() => ShatariWriter(SCAN_HISTORY_PATH, JSON.stringify(history)))
                    .catch(e => logMsg(`Could not save scan history: ${e?.message ?? e}`));
                await historyWrite;
            }
            report();
            aliveness.checkIn();
        };

        await mapPool(ids, scanRealm, () => cancelRequested ? 0 : concurrency);

        const results = Object.values(status.realms).filter(r => r.state === 'done');
        const okCount = results.filter(r => r.outcome !== 'error').length;
        const errors = results.filter(r => r.outcome === 'error');
        if (errors.length) {
            status.error = errors.find(r => r.detail)?.detail ?? 'error';
        }

        if (okCount > 0 || cleanBeforeScan) {
            status.phase = 'deals';
            status.stage = 'rebuilding';
            status.message = 'Reconstruyendo region y ofertas...';
            report();
            await updateDeals(targetRegion);
            const dealsAt = Date.now();
            history.byRegion ??= {};
            history.byRegion[targetRegion] ??= {};
            history.byRegion[targetRegion].dealsAt = dealsAt;
            history.byRegion[targetRegion].dealsMinMedianGold = DEALS_MIN_MEDIAN_GOLD;
            if (targetRegion === 'us') {
                history.dealsAt = dealsAt;
            }
            try {
                await ShatariWriter(SCAN_HISTORY_PATH, JSON.stringify(history));
            } catch (e) {
                logMsg(`Could not save scan history: ${e?.message ?? e}`);
            }
        }

        status.phase = cancelRequested ? 'cancelled' : (okCount === 0 ? 'error' : 'done');
        status.stage = status.phase;
        if (okCount === 0 && !cancelRequested) {
            status.message = `Ningun reino se pudo escanear (${status.error ?? 'error desconocido'}). Revisa tus credenciales y tu conexion.`;
        } else if (errors.length) {
            status.message = `${errors.length} reino(s) fallaron (${status.error}).`;
        } else {
            status.message = '';
        }
        logMsg(`Scan finished: ${status.phase}, ${okCount} ok, ${errors.length} failed.`);
    } catch (error) {
        status.phase = 'error';
        status.stage = 'error';
        status.error = error?.message ?? String(error);
        status.message = `Error durante el escaneo: ${status.error}`;
        console.error(error);
        runOnce.finish();
        await finish(2);
    }

    runOnce.finish();
    await finish(status.phase === 'error' ? 2 : 0);
}

function getHttpDate(date) {
    return dateFormat(date, 'UTC:ddd, dd mmm yyyy HH:MM:ss') + ' GMT';
}

function parseLastModified(response) {
    const raw = response?.headers?.['last-modified'];
    if (!raw) {
        return 0;
    }
    const ts = new Date(raw).valueOf();

    return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

/**
 * Fetches both non-stackable and commodity auctions for a single WoW Forever auction house
 * and merges them into one consistent snapshot payload.
 */
async function fetchForeverHouseAuctions(connectedRealmId, region, headers) {
    const primaryPaths = CommodityRealm.getApiPaths(connectedRealmId, region);
    const fallbackPaths = CommodityRealm.getApiPaths(connectedRealmId, region, {useDefaultRuleset: true});

    const fetchWithFallback = async (index, reqHeaders) => {
        try {
            return await api.fetch(region, primaryPaths[index], {}, {...reqHeaders});
        } catch (err) {
            if (err?.response?.status === 404 && fallbackPaths[index] !== primaryPaths[index]) {
                return await api.fetch(region, fallbackPaths[index], {}, {...reqHeaders});
            }
            throw err;
        }
    };

    let [mainRes, commRes] = await Promise.all([
        fetchWithFallback(0, headers),
        fetchWithFallback(1, headers),
    ]);

    if (mainRes.status === 304 && commRes.status === 304) {
        const latest304 = Math.max(parseLastModified(mainRes), parseLastModified(commRes));
        return {
            status: 304,
            headers: {
                'last-modified': latest304
                    ? getHttpDate(new Date(latest304))
                    : (mainRes.headers?.['last-modified'] || commRes.headers?.['last-modified']),
            },
        };
    }

    // If only one of the two endpoints changed, re-fetch the 304 side unconditionally
    // so the merged snapshot always contains both non-stackables and commodities.
    if (mainRes.status === 304 && commRes.status === 200) {
        mainRes = await fetchWithFallback(0, {});
    } else if (commRes.status === 304 && mainRes.status === 200) {
        commRes = await fetchWithFallback(1, {});
    }

    const mainAuctions = Array.isArray(mainRes.data?.auctions) ? mainRes.data.auctions : [];
    const commAuctions = Array.isArray(commRes.data?.auctions) ? commRes.data.auctions : [];
    const mergedSnapshot = Math.max(parseLastModified(mainRes), parseLastModified(commRes));

    return {
        status: 200,
        snapshotMs: mergedSnapshot,
        headers: {
            'last-modified': mergedSnapshot ? getHttpDate(new Date(mergedSnapshot)) : undefined,
        },
        data: {
            auctions: mainAuctions.concat(commAuctions),
        },
        counts: {
            auctions: mainAuctions.length,
            commodities: commAuctions.length,
        },
    };
}

/**
 * Processes one connected realm (or one WoW Forever auction house).
 * Resolves with {outcome: 'updated'|'unchanged'|'error', snapshot, detail}.
 */
async function processConnectedRealm(connectedRealmId, options = {}) {
    const allowedClasses = options.allowedClasses ?? null;
    const allowedClassIds = options.allowedClassIds ?? null;
    const allowNotModified = options.allowNotModified !== false;
    const onStep = typeof options.onStep === 'function' ? options.onStep : () => {};

    let outcome = {outcome: 'error', snapshot: null, detail: null};
    const region = realmList[connectedRealmId] || CommodityRealm.getRegionForRealm(connectedRealmId);
    if (!region) {
        throw "Could not find region for realm " + connectedRealmId;
    }

    const startTime = Date.now();
    let downloadTime = 0;
    logMsg("Starting", connectedRealmId);

    let skipRealmStateUpdate = false;
    const shortRealmState = await RealmState.get(connectedRealmId, true);

    let headers = {};
    if (allowNotModified && shortRealmState.snapshot) {
        headers['if-modified-since'] = getHttpDate(new Date(shortRealmState.snapshot));
    }

    const checkStart = Date.now();
    shortRealmState.lastCheck = checkStart;
    onStep('downloading');
    let response;
    try {
        if (api.isForeverRegion(region)) {
            response = await fetchForeverHouseAuctions(connectedRealmId, region, headers);
        } else {
            response = await api.fetch(region, CommodityRealm.getApiPath(connectedRealmId, region), {}, headers);
        }
    } catch (e) {
        response = {status: 500};
        logMsg("Error during data fetch", connectedRealmId);
        console.log(e);
        outcome.detail = e?.response?.status ? `HTTP ${e.response.status}` : (e?.message ?? String(e));
    }

    if (response.status === 200) {
        downloadTime = Date.now() - checkStart;
        if (response.counts) {
            logMsg(
                `Downloaded ${response.counts.auctions} auctions + ${response.counts.commodities} commodities in ` +
                (downloadTime / Constants.MS_SEC) + " seconds",
                connectedRealmId
            );
        } else {
            logMsg("Downloaded auctions in " + (downloadTime / Constants.MS_SEC) + " seconds", connectedRealmId);
        }
        onStep('processing');

        const thisSnapshot = response.snapshotMs || parseLastModified(response) || checkStart;
        const product = api.getProduct(region);
        let payload = response.data || {auctions: []};
        if (allowedClasses) {
            const rawAuctions = payload.auctions || [];
            const filteredAuctions = Categories.filterAuctionsByClasses(rawAuctions, itemList[product], allowedClasses, product);
            logMsg(`Filtered ${rawAuctions.length} -> ${filteredAuctions.length} auctions for selected categories`, connectedRealmId);
            payload = {...payload, auctions: filteredAuctions};
        }

        let newSnapshots;
        try {
            const results = await processConnectedRealmAuctions(connectedRealmId, checkStart, thisSnapshot, payload, allowedClassIds);
            newSnapshots = results.snapshots;
        } catch (error) {
            await RealmState.updateLastCheck(connectedRealmId, checkStart);

            setPendingTimer(connectedRealmId, shortRealmState);

            throw error;
        }

        skipRealmStateUpdate = true;
        outcome = {outcome: 'updated', snapshot: thisSnapshot, detail: null};

        shortRealmState.snapshot = thisSnapshot;
        shortRealmState.snapshots = newSnapshots;

        await GlobalState.lock();
        try {
            const globalState = await GlobalState.get();
            globalState.snapshots = globalState.snapshots || {};
            globalState.snapshots[connectedRealmId] = thisSnapshot;
            globalState.snapshotLists = globalState.snapshotLists || {};
            globalState.snapshotLists[connectedRealmId] = shortRealmState.snapshots;
            await GlobalState.put(globalState);
        } finally {
            GlobalState.unlock();
        }

        pendingDealsRefresh = true;
    }
    if (response.status === 304) {
        outcome = {outcome: 'unchanged', snapshot: shortRealmState.snapshot ?? null, detail: null};
        const requestTime = Date.now() - checkStart;
        const lastModified = response.headers?.['last-modified'] ?? '?';
        logMsg("Downloaded no new data in " + (requestTime / Constants.MS_SEC) + ` seconds since ${lastModified}`, connectedRealmId);
    }
    if (!skipRealmStateUpdate) {
        await RealmState.updateLastCheck(connectedRealmId, checkStart);
    }

    setPendingTimer(connectedRealmId, shortRealmState);

    let totalElapsed = (Date.now() - startTime);
    logMsg("Finished after " + (totalElapsed / Constants.MS_SEC) + " seconds" +
        (downloadTime ? ' (' + ((totalElapsed - downloadTime) / Constants.MS_SEC) + " seconds without download)" : ''),
        connectedRealmId
    );

    return outcome;
}

function processConnectedRealmAuctions(connectedRealmId, checkStart, thisSnapshot, data, allowedClassIds = null) {
    logMsg("Sending " + (data.auctions || []).length + " auctions from " +
        dateFormat(new Date(thisSnapshot), 'UTC:HH:MM:ss') + " to child", connectedRealmId);

    return new Promise((resolve, reject) => {
        const child = cp.fork(`${__dirname}/realmProcess.js`);

        child.on('message', m => {
            if (m.action === 'finish') {
                logMsg('Child finished.', connectedRealmId);
                resolve(m.data);
            } else if (m.action === 'error') {
                logMsg("Child reported some error", connectedRealmId);
                reject();
            } else {
                logMsg("Unknown message!", connectedRealmId);
                console.log(m);
                reject();
            }
        });

        child.on('error', err => {
            logMsg("Error spawning child", connectedRealmId);
            reject(err);
        });

        const region = realmList[connectedRealmId] || CommodityRealm.getRegionForRealm(connectedRealmId);
        const product = api.getProduct(region);
        child.send({
            action: 'start',
            data: {
                product,
                region,
                connectedRealmId,
                checkStart,
                thisSnapshot,
                data,
                saveHistory: saveItemHistory,
                allowedClasses: allowedClassIds,
            }
        });
    });
}

main().catch(function (e) {
    console.error("Unhandled exception:");
    console.error(e);

    process.exit(2);
});
