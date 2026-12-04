const Path = require('path');
const fs = require('fs').promises;
const process = require('process');
const dateFormat = require('dateformat');

const Aliveness = require('./aliveness');
const Categories = require('./categories');
const Constants = require('./constants');
const ItemKeyClass = require('./itemKey');
const ItemKeySerialize = require('./itemKeySerialize');
const ItemState = require('./itemState');
const Runner = require('./runner');
const RealmState = require("./realmState");
const RealmTiers = require('./realmTiers');
const ShatariWriter = require('./shatariWriter');

const DATA_DIR = Constants.DATA_DIR;

const CONCURRENT_ITEM_LIMIT = 8;

let aliveness;
let region;
let itemList = {};

/**
 * Prints a message to the log.
 *
 * @param {string} message
 * @param {number} [realm]
 */
function logMsg(message, realm) {
    const date = dateFormat(new Date(), 'yyyy-mm-dd HH:MM:ss');
    message = "Child " + message;
    if (realm) {
        message = (region || 'unknown').toUpperCase() + " realm " + realm + " " + message;
    }

    console.log(date + ' ' + message);
}

const realmProcess = new function () {
    let tooOld;

    function isKeyInClasses(itemKeyString, allowedClasses, product) {
        if (!allowedClasses) {
            return true;
        }
        const dashIdx = itemKeyString.indexOf('-');
        const itemId = dashIdx < 0 ? parseInt(itemKeyString, 10) : parseInt(itemKeyString.slice(0, dashIdx), 10);

        return Categories.isItemInClasses(itemId, itemList[itemId], allowedClasses, product);
    }

    /**
     * Given auction data and a realm ID, update our files for that realm.
     *
     * @param {string} product
     * @param {number} connectedRealmId
     * @param {number} thisSnapshot
     * @param {object} data  The parsed JSON response from the API
     * @param {boolean} [saveHistory=false]  When true, also maintains per-item .bin history/listing files and auctionsMap.json
     * @param {Set<number>|null} [allowedClasses=null]  When set, only auctions in these effective item classes are processed.
     * @return {object} All the item stats from the snapshot, keyed by item key.
     */
    this.processConnectedRealmAuctions = async function (product, connectedRealmId, thisSnapshot, data, saveHistory = false, allowedClasses = null) {
        tooOld = thisSnapshot - Constants.MAX_HISTORY;
        const isForever = product === Constants.PRODUCT_FOREVER;
        const specificsClasses = Constants.getSpecificsClasses(product);
        const ItemKey = new ItemKeyClass(product, itemList, {
            skipBonuses: !Categories.hasEquipmentClass(allowedClasses, product),
        });

        const stats = {};
        const bonusStatItems = {};

        const petKeysToModifiers = {
            pet_quality_id: Constants.MODIFIER_BATTLE_PET_QUALITY,
            pet_breed_id: Constants.MODIFIER_BATTLE_PET_BREED,
            pet_level: Constants.MODIFIER_BATTLE_PET_LEVEL,
            pet_species_id: Constants.MODIFIER_BATTLE_PET_SPECIES,
        };

        const curAucMap = saveHistory ? {} : null;
        const rawAuctions = data.auctions || [];
        const filteredAuctions = allowedClasses
            ? Categories.filterAuctionsByClasses(rawAuctions, itemList, allowedClasses, product)
            : rawAuctions;
        const orderedAuctions = saveHistory ? filteredAuctions.sort((a, b) => a.id - b.id) : filteredAuctions;

        for (let i = 0; i < orderedAuctions.length; i++) {
            const auction = orderedAuctions[i];
            const itemId = auction.item.id;
            const itemData = itemList[itemId];
            if (!itemData) {
                continue;
            }

            const price = auction.unit_price || auction.buyout || auction.bid;
            const quantity = auction.quantity;

            if (!price || !quantity) {
                continue;
            }

            const aucKey = saveHistory ? `${auction.id.toString(36)}-${quantity},` : '';

            // Simple (transmog mode) stats, in the auc array.
            const baseItemKey = (!isForever && itemData['class'] === Constants.CLASS_BATTLE_PET) ?
                ItemKeySerialize.stringify({itemId: itemId, itemSuffix: 0, itemLevel: auction.item.pet_species_id || 0}) :
                ItemKeySerialize.stringify({itemId: itemId, itemSuffix: 0, itemLevel: 0});
            {
                const itemKey = baseItemKey;
                let item = stats[itemKey];
                if (!item) {
                    item = saveHistory ? {p: 0, q: 0, auc: {}, tierMap: new Map()} : {p: 0, q: 0, tierMap: new Map()};
                    stats[itemKey] = item;
                }
                if (!item.p || item.p > price) {
                    item.p = price;
                }
                item.q += quantity;
                item.tierMap.set(price, (item.tierMap.get(price) || 0) + quantity);

                if (saveHistory) {
                    curAucMap[itemKey] ??= '';
                    curAucMap[itemKey] += aucKey;
                    item.auc[price] = (item.auc[price] || 0) + quantity;
                }
            }

            // Specifics for equipment (and battle pets in Retail).
            if (specificsClasses.includes(itemData['class'])) {
                const itemKeyFull = ItemKeySerialize.stringify(ItemKey.get(auction.item));
                let item = stats[itemKeyFull];
                if (!item) {
                    item = saveHistory ? {p: 0, q: 0, specifics: [], tierMap: new Map()} : {p: 0, q: 0, tierMap: new Map()};
                    stats[itemKeyFull] = item;
                }
                if (!item.p || item.p > price) {
                    item.p = price;
                }
                item.q += quantity;
                if (itemKeyFull !== baseItemKey) {
                    item.tierMap ??= new Map();
                    item.tierMap.set(price, (item.tierMap.get(price) || 0) + quantity);
                }

                if (saveHistory) {
                    curAucMap[itemKeyFull] ??= '';
                    curAucMap[itemKeyFull] += aucKey;

                    const spec = [
                        price,
                        [],
                        auction.item.bonus_lists || [],
                    ];
                    const foundModifiers = {};
                    (auction.item.modifiers || []).forEach(modifier => {
                        foundModifiers[modifier.type] = true;
                        spec[1].push([modifier.type, modifier.value]);
                    });
                    if (!isForever && itemData['class'] === Constants.CLASS_BATTLE_PET) {
                        // Blizzard pulls out some pet attributes from the modifiers, but we push them back in.
                        for (let petKeyName in petKeysToModifiers) {
                            if (
                                petKeysToModifiers.hasOwnProperty(petKeyName) &&
                                !foundModifiers[petKeysToModifiers[petKeyName]] &&
                                auction.item.hasOwnProperty(petKeyName)
                            ) {
                                spec[1].push([petKeysToModifiers[petKeyName], auction.item[petKeyName]]);
                            }
                        }
                    }
                    item.specifics.push(spec);
                }

                ItemKey.getBonusStats(auction.item)
                    .forEach(statId => bonusStatItems[statId] = (bonusStatItems[statId] || new Set()).add(itemKeyFull));
            }
        }

        aliveness.checkIn();

        if (saveHistory) {
            const rawPrevAucMap = await getPriorAuctionsMap(connectedRealmId);
            const prevAucMap = {};
            const preservedAucMap = {};
            const isEmptyObj = obj => {
                for (const _ in obj) {
                    if (Object.hasOwn(obj, _)) {
                        return false;
                    }
                }
                return true;
            };
            if (allowedClasses) {
                for (const itemKeyString in rawPrevAucMap) {
                    if (!Object.prototype.hasOwnProperty.call(rawPrevAucMap, itemKeyString)) {
                        continue;
                    }
                    if (isKeyInClasses(itemKeyString, allowedClasses, product)) {
                        prevAucMap[itemKeyString] = rawPrevAucMap[itemKeyString];
                    } else {
                        preservedAucMap[itemKeyString] = rawPrevAucMap[itemKeyString];
                    }
                }
            } else {
                Object.assign(prevAucMap, rawPrevAucMap);
            }
            if (isEmptyObj(prevAucMap)) {
                const realmState = await RealmState.get(connectedRealmId);
                realmState.summary ??= {};
                for (let itemKeyString in realmState.summary) {
                    const [snapshot, price, quantity] = realmState.summary[itemKeyString];
                    if (quantity > 0 && isKeyInClasses(itemKeyString, allowedClasses, product)) {
                        prevAucMap[itemKeyString] = '';
                    }
                }
            }

            const itemKeysToUpdate = new Set();
            Object.keys(curAucMap).forEach(itemKeyString => {
                if (curAucMap[itemKeyString] === prevAucMap[itemKeyString]) {
                    delete prevAucMap[itemKeyString];
                } else {
                    itemKeysToUpdate.add(itemKeyString);
                }
            });
            Object.keys(prevAucMap).forEach(itemKeyString => itemKeysToUpdate.add(itemKeyString));

            aliveness.checkIn();

            logMsg("found " + itemKeysToUpdate.size + " items to update", connectedRealmId);

            let running = [];
            for (const itemKey of itemKeysToUpdate) {
                while (running.length >= CONCURRENT_ITEM_LIMIT) {
                    await Runner.waitForOne(running);
                }

                aliveness.checkIn();

                stats[itemKey] ??= {};
                running.push(Runner.wrap(updateRealmItem(connectedRealmId, itemKey, thisSnapshot, stats[itemKey])));
            }
            await Promise.all(running);

            await putPriorAuctionsMap(connectedRealmId, allowedClasses ? {...preservedAucMap, ...curAucMap} : curAucMap);
        } else {
            logMsg("fast mode: skipping per-item history files (" + Object.keys(stats).length + " items)", connectedRealmId);
        }

        for (const itemKey in stats) {
            if (!Object.prototype.hasOwnProperty.call(stats, itemKey)) {
                continue;
            }
            const item = stats[itemKey];
            if (item && item.tierMap) {
                item.tiers = RealmTiers.buildEntry(item.tierMap);
                delete item.tierMap;
            }
        }

        const results = {
            stats: stats,
            bonusStatItems: {},
        };
        Object.keys(bonusStatItems)
            .forEach(statKey => results.bonusStatItems[statKey] = Array.from(bonusStatItems[statKey].values()));

        return results;
    }

    /**
     * Updates the realm state files with the given timestamps and summary info.
     *
     * @param {number} connectedRealmId
     * @param {number} checkStart
     * @param {number} thisSnapshot
     * @param {object} items
     * @param {object} bonusStatItems
     * @param {boolean} [saveHistory=false]
     * @param {Set<number>|null} [allowedClasses=null]
     * @return {Promise<number[]>} Updated snapshots list.
     */
    this.updateRealmState = async function (
        connectedRealmId,
        checkStart,
        thisSnapshot,
        items,
        bonusStatItems,
        saveHistory = false,
        allowedClasses = null,
        product = Constants.PRODUCT_MAINLINE,
    ){
        const realmState = await RealmState.get(connectedRealmId);
        realmState.lastCheck = checkStart;
        realmState.snapshot = thisSnapshot;
        realmState.summary ??= {};

        if (!saveHistory) {
            // In fast mode, items in scanned categories that vanished since the previous scan
            // were not added to `items` by updateRealmItem. Preserve their last-seen timestamp
            // and price while resetting quantity to 0. Unscanned categories are left untouched.
            for (let itemKey in realmState.summary) {
                if (!Object.prototype.hasOwnProperty.call(realmState.summary, itemKey)) {
                    continue;
                }
                if (allowedClasses && !isKeyInClasses(itemKey, allowedClasses, product)) {
                    continue;
                }
                if (!Object.prototype.hasOwnProperty.call(items, itemKey) && realmState.summary[itemKey][2] > 0) {
                    realmState.summary[itemKey] = [
                        realmState.summary[itemKey][0],
                        realmState.summary[itemKey][1],
                        0,
                    ];
                }
            }
        }

        for (let itemKey in items) {
            if (!items.hasOwnProperty(itemKey)) {
                continue;
            }

            const lastSeen = items[itemKey].q > 0 ?
                thisSnapshot :
                (realmState.summary[itemKey]?.[0] ?? thisSnapshot);
            realmState.summary[itemKey] = [lastSeen, items[itemKey].p, items[itemKey].q];
        }

        const tooOld = thisSnapshot - Constants.MAX_HISTORY;
        realmState.snapshots = realmState.snapshots || [];
        for (let snapshot, x = 0; snapshot = realmState.snapshots[x]; x++) {
            if (snapshot < tooOld || snapshot === thisSnapshot) {
                realmState.snapshots.splice(x--, 1);
            }
        }
        realmState.snapshots.push(thisSnapshot);
        realmState.snapshots.sort((a, b) => a - b);

        if (allowedClasses) {
            const mergedBonus = {};
            const prevBonus = realmState.bonusStatItems || {};
            for (const statId in prevBonus) {
                if (!Object.prototype.hasOwnProperty.call(prevBonus, statId)) {
                    continue;
                }
                const kept = prevBonus[statId].filter(itemKey => !isKeyInClasses(itemKey, allowedClasses, product));
                if (kept.length) {
                    mergedBonus[statId] = new Set(kept);
                }
            }
            for (const statId in bonusStatItems) {
                if (!Object.prototype.hasOwnProperty.call(bonusStatItems, statId)) {
                    continue;
                }
                mergedBonus[statId] ??= new Set();
                bonusStatItems[statId].forEach(itemKey => mergedBonus[statId].add(itemKey));
            }
            realmState.bonusStatItems = {};
            for (const statId in mergedBonus) {
                realmState.bonusStatItems[statId] = Array.from(mergedBonus[statId]);
            }
        } else {
            realmState.bonusStatItems = bonusStatItems;
        }

        await RealmState.put(connectedRealmId, realmState);

        const nextTiers = new Map();
        if (allowedClasses) {
            const prevTiersState = await RealmTiers.get(connectedRealmId);
            for (const [itemKey, entry] of prevTiersState.items.entries()) {
                if (!isKeyInClasses(itemKey, allowedClasses, product)) {
                    nextTiers.set(itemKey, entry);
                }
            }
        }
        for (const itemKey in items) {
            if (!Object.prototype.hasOwnProperty.call(items, itemKey)) {
                continue;
            }
            const stat = items[itemKey];
            if (stat && stat.q > 0 && stat.tiers) {
                nextTiers.set(itemKey, stat.tiers);
            }
        }
        await RealmTiers.put(connectedRealmId, {
            snapshot: thisSnapshot,
            items: nextTiers,
        });

        return realmState.snapshots;
    }

    /**
     * @param {number} connectedRealmId
     * @return {Promise<object>}
     */
    async function getPriorAuctionsMap(connectedRealmId) {
        const path = Path.resolve(DATA_DIR, '' + connectedRealmId, 'auctionsMap.json');

        let data;
        try {
            data = await fs.readFile(path);
        } catch (error) {
            if (error.code === 'ENOENT') {
                return {};
            }

            throw error;
        }

        return JSON.parse(data);
    }

    /**
     * @param {number} connectedRealmId
     * @param {object} list
     * @return {Promise<void>}
     */
    async function putPriorAuctionsMap(connectedRealmId, list) {
        const path = Path.resolve(DATA_DIR, '' + connectedRealmId, 'auctionsMap.json');

        const json = JSON.stringify(list);

        await ShatariWriter(path, json);
    }

    /**
     * Updates the individual realm's item state file for the given realm+item and the given stats.
     *
     * @param {number} connectedRealmId
     * @param {string} itemKey
     * @param {number} thisSnapshot
     * @param {object} stats
     */
    async function updateRealmItem(connectedRealmId, itemKey, thisSnapshot, stats) {
        const {itemState, fileHandle} = await ItemState.getWithHandle(connectedRealmId, itemKey);

        itemState.auctions = [];
        const auc = stats.auc || {};
        for (let price in auc) {
            if (!auc.hasOwnProperty(price)) {
                continue;
            }
            itemState.auctions.push([parseInt(price), auc[price]]);
        }

        itemState.specifics = stats.specifics || [];

        itemState.price = stats.p = stats.p || itemState.price;
        itemState.quantity = stats.q = stats.q || 0;
        itemState.snapshot = stats.q > 0 ? thisSnapshot : (itemState.snapshot ?? thisSnapshot);

        itemState.snapshots = itemState.snapshots || [];
        itemState.snapshots.push([thisSnapshot, itemState.price, itemState.quantity]);

        let foundFirstTooOld = false;
        for (let index = itemState.snapshots.length - 1; index >= 0; index--) {
            let snapshot = itemState.snapshots[index];
            if (snapshot[0] < tooOld) {
                if (!foundFirstTooOld) {
                    foundFirstTooOld = true;
                } else {
                    itemState.snapshots.splice(index, 1);
                }
            }
        }

        itemState.daily = itemState.daily || [];
        let todayTimestamp = Math.floor(thisSnapshot / Constants.MS_DAY) * Constants.MS_DAY;
        let todayState = [todayTimestamp, itemState.price, itemState.quantity];
        let foundToday = false;
        let needsSort = false;
        for (let index = itemState.daily.length - 1; index >= 0; index--) {
            let dayState = itemState.daily[index];
            if (dayState[0] === todayTimestamp) {
                foundToday = true;
                if (dayState[2] <= todayState[2]) {
                    // The quantity we recorded for today is less than or equal to the current quantity. Replace it.
                    itemState.daily[index] = todayState;
                }
                break;
            }
            if (dayState[0] > todayTimestamp) {
                // We found a day after today when scanning from the end of the list. If we need to add a row for today,
                // we will need to re-sort the list.
                needsSort = true;
            }
            if (dayState[0] < todayTimestamp - 7 * Constants.MS_DAY) {
                // Assume data older than a week ago is in order and doesn't contain today.
                break;
            }
        }
        if (!foundToday) {
            itemState.daily.push(todayState);
            if (needsSort) {
                itemState.daily.sort((a, b) => a[0] - b[0]);
            }
        }

        await ItemState.put(fileHandle, itemState);
    }
};

async function main () {
    aliveness = new Aliveness(60 * 1000);

    process.on('message', async (m) => {
        switch (m.action) {
            case 'start': {
                region = m.data.region;
                const saveHistory = !!m.data.saveHistory;
                const allowedClasses = Array.isArray(m.data.allowedClasses) ? new Set(m.data.allowedClasses) : null;

                let result;
                try {
                    if (m.data.itemList) {
                        itemList = m.data.itemList;
                    } else {
                        const listPath = Path.resolve(Constants.GAME_DIR(m.data.product), 'items.all.json');
                        itemList = JSON.parse(await fs.readFile(listPath, 'utf8'));
                    }

                    result = await realmProcess.processConnectedRealmAuctions(
                        m.data.product,
                        m.data.connectedRealmId,
                        m.data.thisSnapshot,
                        m.data.data,
                        saveHistory,
                        allowedClasses,
                    );

                    logMsg(`logging ${Object.keys(result.stats).length} updates in realm state summary`, m.data.connectedRealmId);

                    const snapshots = await realmProcess.updateRealmState(
                        m.data.connectedRealmId,
                        m.data.checkStart,
                        m.data.thisSnapshot,
                        result.stats,
                        result.bonusStatItems,
                        saveHistory,
                        allowedClasses,
                        m.data.product,
                    );

                    logMsg(`returning to parent`, m.data.connectedRealmId);

                    process.send({
                        action: 'finish',
                        data: {
                            snapshots,
                        },
                    }, undefined, undefined, () => {
                        aliveness.close();
                        process.exit();
                    });
                } catch (err) {
                    logMsg("Error while processing auctions", m.data.connectedRealmId);
                    console.log(err);

                    process.send({
                        action: 'error'
                    }, undefined, undefined, () => {
                        aliveness.close();
                        process.exit();
                    });
                }

                break;
            }
            default:
                logMsg("received unknown message!");
                console.log(m);
                break;
        }
    });

    process.on('SIGINT', () => {
        logMsg("received SIGINT, ignoring");
    });
    process.on('SIGTERM', () => {
        logMsg("received SIGTERM, ignoring");
    });
    process.on('beforeExit', () => {
        logMsg("empty event loop, exiting..");
    });
}

main().catch(function (e) {
    console.error("Unhandled exception:");
    console.error(e);

    process.exit(2);
});

