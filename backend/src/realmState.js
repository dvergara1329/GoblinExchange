const fs = require('fs').promises;
const Path = require('path');
const {gzip, ungzip} = require('node-gzip');

const Constants = require('./constants');
const ItemKeySerialize = require('./itemKeySerialize');
const ShatariWriter = require('./shatariWriter');

const DATA_DIR = Constants.DATA_DIR;

module.exports = new function () {
    const COPPER_SILVER = 100;
    const MS_SEC = 1000;
    const VERSION = 5;

    this.VERSION = VERSION;

    // ------ //
    // PUBLIC //
    // ------ //

    /**
     * Reads from disk and returns the local state object for the given connected realm.
     *
     * @param {number} connectedRealmId
     * @param {boolean} shortVersion When true, skips summary and bonus stat items.
     * @return {object}
     */
    this.get = async function (connectedRealmId, shortVersion = false) {
        const path = getPath(connectedRealmId);
        let compressed;
        try {
            compressed = await fs.readFile(path);
        } catch (error) {
            if (error.code === 'ENOENT') {
                return {};
            }

            throw error;
        }

        let buf;
        try {
            buf = await ungzip(compressed);
        } catch (e) {
            console.log("Realm " + connectedRealmId + " Error unzipping realm state");
            console.log(e);

            return {};
        }

        let cursorPosition = 0;
        let advance = function (size) {
            let res = cursorPosition;
            cursorPosition += size;

            return res;
        };

        let hasBonusStatItems = true;
        let exactCopper = false;
        const version = buf.readUInt8(advance(1));
        switch (version) {
            case 3:
                hasBonusStatItems = false;
                break;
            case 4:
                // Legacy silver-precision format.
                break;
            case VERSION:
                exactCopper = true;
                break;
            default:
                throw "Unsupported version: " + version;
        }

        const result = {};
        result.formatVersion = version;
        result.snapshot = buf.readUInt32LE(advance(4)) * MS_SEC;
        result.lastCheck = buf.readUInt32LE(advance(4)) * MS_SEC;
        result.snapshots = [];
        for (let remaining = buf.readUInt16LE(advance(2)); remaining > 0; remaining--) {
            result.snapshots.push(buf.readUInt32LE(advance(4)) * MS_SEC);
        }

        if (shortVersion) {
            return result;
        }

        result.summary = {};
        for (let remaining = buf.readUInt32LE(advance(4)); remaining > 0; remaining--) {
            let itemKey = {
                itemId: buf.readUInt32LE(advance(4)),
                itemLevel: buf.readUInt16LE(advance(2)),
                itemSuffix: buf.readUInt16LE(advance(2)),
            };
            let itemKeyString = ItemKeySerialize.stringify(itemKey);
            let snapshot = buf.readUInt32LE(advance(4)) * MS_SEC;
            let price = exactCopper
                ? Constants.readUInt48LE(buf, advance(6))
                : buf.readUInt32LE(advance(4)) * COPPER_SILVER;
            let quantity = buf.readUInt32LE(advance(4));
            result.summary[itemKeyString] = [snapshot, price, quantity];
        }
        result.bonusStatItems = {};
        if (hasBonusStatItems) {
            for (let statCount = buf.readUInt8(advance(1)); statCount > 0; statCount--) {
                const statId = buf.readUInt8(advance(1));
                result.bonusStatItems[statId] = [];
                for (let keyCount = buf.readUInt16LE(advance(2)); keyCount > 0; keyCount--) {
                    const itemKey = {
                        itemId: buf.readUInt32LE(advance(4)),
                        itemLevel: buf.readUInt16LE(advance(2)),
                        itemSuffix: buf.readUInt16LE(advance(2)),
                    };
                    result.bonusStatItems[statId].push(ItemKeySerialize.stringify(itemKey));
                }
            }
        }

        if (cursorPosition !== buf.length) {
            throw "Read " + cursorPosition + " bytes of buffer with length " + buf.length;
        }

        return result;
    }

    /**
     * Writes to disk the given state for the given connected realm.
     *
     * @param {number} connectedRealmId
     * @param {object} state
     */
    this.put = async function (connectedRealmId, state) {
        if (!state.hasOwnProperty('summary')) {
            throw 'Tried to put a realm state without its summary list!';
        }

        // Start off with version number in front.
        let bufferSize = 1;
        // 4 bytes for snapshot timestamp
        bufferSize += 4;
        // 4 bytes for last check timestamp
        bufferSize += 4;
        // 2 bytes for snapshot list length, then the snapshot list
        bufferSize += 2 + 4 * (state.snapshots || []).length;
        // 4 bytes for summary list length, then lists of id+level+suffix+snapshot+price(u48 copper)+quantity
        bufferSize += 4 + (4 + 2 + 2 + 4 + 6 + 4) * Object.keys(state.summary || {}).length;
        // 1 byte for the bonus stat count, then 1 byte for the bonus stat id and 2 bytes for the item count
        bufferSize += 1 + (1 + 2) * Object.keys(state.bonusStatItems || {}).length;
        // The length of each bonus stat item list, comprised of id+level+suffix.
        Object.values(state.bonusStatItems || {}).forEach(itemList => bufferSize += itemList.length * (4 + 2 + 2));

        const buf = Buffer.allocUnsafe(bufferSize);
        let cursorPosition = 0;
        let advance = function (size) {
            let res = cursorPosition;
            cursorPosition += size;

            return res;
        };

        // Version
        buf.writeUInt8(VERSION, advance(1));

        // Snapshot
        buf.writeUInt32LE((state.snapshot || 0) / MS_SEC, advance(4));

        // Last Check
        buf.writeUInt32LE((state.lastCheck || 0) / MS_SEC, advance(4));

        // List of snapshots
        buf.writeUInt16LE((state.snapshots || []).length, advance(2));
        (state.snapshots || []).forEach((snapshot) => buf.writeUInt32LE(snapshot / MS_SEC, advance(4)));

        // Summary list
        let summary = state.summary || {};
        buf.writeUInt32LE(Object.keys(summary).length, advance(4));
        for (let itemKeyString in summary) {
            if (!summary.hasOwnProperty(itemKeyString)) {
                continue;
            }
            const itemKey = ItemKeySerialize.parse(itemKeyString);

            buf.writeUInt32LE(itemKey.itemId, advance(4));
            buf.writeUInt16LE(itemKey.itemLevel, advance(2));
            buf.writeUInt16LE(itemKey.itemSuffix, advance(2));
            buf.writeUInt32LE(Math.floor((summary[itemKeyString][0] || 0) / MS_SEC), advance(4));
            Constants.writeUInt48LE(buf, summary[itemKeyString][1], advance(6));
            buf.writeUInt32LE(summary[itemKeyString][2], advance(4));
        }

        // Bonus stat items
        let bonusStatItems = state.bonusStatItems || {};
        buf.writeUInt8(Object.keys(bonusStatItems).length, advance(1));
        for (let bonusStatString in bonusStatItems) {
            if (!bonusStatItems.hasOwnProperty(bonusStatString)) {
                continue;
            }
            buf.writeUInt8(parseInt(bonusStatString), advance(1));
            buf.writeUInt16LE(bonusStatItems[bonusStatString].length, advance(2));
            bonusStatItems[bonusStatString].forEach(itemKeyString => {
                let itemKey = ItemKeySerialize.parse(itemKeyString);

                buf.writeUInt32LE(itemKey.itemId, advance(4));
                buf.writeUInt16LE(itemKey.itemLevel, advance(2));
                buf.writeUInt16LE(itemKey.itemSuffix, advance(2));
            });
        }

        if (cursorPosition !== bufferSize) {
            throw "Wrote " + cursorPosition + " bytes into a buffer of size " + bufferSize;
        }

        const comp = await gzip(buf);
        await ShatariWriter(getPath(connectedRealmId), comp);
    }

    /**
     * Loads the main state object from disk, updates the last check time in it, and saves it.
     *
     * @param {number} connectedRealmId
     * @param {number} lastCheck
     */
    this.updateLastCheck = async function (connectedRealmId, lastCheck) {
        const path = getPath(connectedRealmId);

        let buf;
        try {
            buf = await ungzip(await fs.readFile(path));
        } catch (error) {
            console.log("Realm " + connectedRealmId + " Error loading realm state for updating last check");
            console.log(error);

            return;
        }

        buf.writeUInt32LE((lastCheck || 0) / MS_SEC, 5);

        await ShatariWriter(path, await gzip(buf));
    }

    // ------- //
    // PRIVATE //
    // ------- //

    /**
     * Returns the filesystem path to the connected realm's state file.
     *
     * @param {number} connectedRealmId
     * @param {boolean} freeVersion
     * @return {string}
     */
    function getPath(connectedRealmId) {
        return Path.resolve(DATA_DIR, '' + connectedRealmId, 'state.bin');
    }
};
