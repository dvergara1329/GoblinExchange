const fs = require('fs').promises;
const Path = require('path');
const {gzip, ungzip} = require('node-gzip');

const Constants = require('./constants');
const ItemKeySerialize = require("./itemKeySerialize");
const ShatariWriter = require('./shatariWriter');

const DATA_DIR = Constants.DATA_DIR;

module.exports = new function () {
    const VERSION = 4;

    this.VERSION = VERSION;

    // ------ //
    // PUBLIC //
    // ------ //

    /**
     * Reads from disk and returns the local state object for the given region's items.
     *
     * @param {string} region
     * @return {object}
     */
    this.get = async function (region) {
        const path = getPath(region);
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
            console.log("Region " + region + " error unzipping");
            console.log(e);

            return {};
        }

        let cursorPosition = 0;
        let advance = function (size) {
            let res = cursorPosition;
            cursorPosition += size;

            return res;
        };

        let hasArbitrage = true;
        let fullItemIds = false;
        let exactCopper = false;

        const version = buf.readUInt8(advance(1));
        switch (version) {
            case 1:
                hasArbitrage = false;
                break;

            case 2:
                // Delta-encoded uint16 item IDs.
                break;

            case 3:
                fullItemIds = true;
                break;

            case VERSION:
                fullItemIds = true;
                exactCopper = true;
                break;

            default:
                throw "Unsupported version: " + version;
        }

        const result = {formatVersion: version};

        result.items = {};
        {
            let prevItemId = 0;
            for (let remaining = buf.readUInt32LE(advance(4)); remaining > 0; remaining--) {
                let itemKey = {
                    itemId: fullItemIds ? buf.readUInt32LE(advance(4)) : (prevItemId + buf.readUInt16LE(advance(2))),
                    itemLevel: buf.readUInt16LE(advance(2)),
                    itemSuffix: buf.readUInt16LE(advance(2)),
                };
                let itemKeyString = ItemKeySerialize.stringify(itemKey);
                let median = exactCopper
                    ? Constants.readUInt48LE(buf, advance(6))
                    : buf.readUInt32LE(advance(4)) * Constants.COPPER_SILVER;
                result.items[itemKeyString] = median;
                prevItemId = itemKey.itemId;
            }
        }

        result.arbitrage = {};
        if (hasArbitrage) {
            let prevItemId = 0;
            for (let remaining = buf.readUInt32LE(advance(4)); remaining > 0; remaining--) {
                let itemKey = {
                    itemId: fullItemIds ? buf.readUInt32LE(advance(4)) : (prevItemId + buf.readUInt16LE(advance(2))),
                    itemLevel: buf.readUInt16LE(advance(2)),
                    itemSuffix: buf.readUInt16LE(advance(2)),
                };
                let itemKeyString = ItemKeySerialize.stringify(itemKey);
                let realms = buf.readUInt8(advance(1));
                let min = exactCopper
                    ? Constants.readUInt48LE(buf, advance(6))
                    : buf.readUInt32LE(advance(4)) * Constants.COPPER_SILVER;
                result.arbitrage[itemKeyString] = {realms, min};
                prevItemId = itemKey.itemId;
            }
        }

        if (cursorPosition !== buf.length) {
            throw "Read " + cursorPosition + " bytes of buffer with length " + buf.length;
        }

        return result;
    }

    /**
     * Writes to disk the given state for the given region's items.
     *
     * @param {string} region
     * @param {object} state
     */
    this.put = async function (region, state) {
        // Start off with version number in front.
        let bufferSize = 1;
        // 4 bytes for items list length, then lists of id(u32)+level+suffix+median(u48 copper)
        bufferSize += 4 + (4 + 2 + 2 + 6) * Object.keys(state.items || {}).length;
        // 4 bytes for arbitrage list length, then lists of id(u32)+level+suffix+realms+min(u48 copper)
        bufferSize += 4 + (4 + 2 + 2 + 1 + 6) * Object.keys(state.arbitrage || {}).length;

        const buf = Buffer.allocUnsafe(bufferSize);
        let cursorPosition = 0;
        let advance = function (size) {
            let res = cursorPosition;
            cursorPosition += size;

            return res;
        };

        // Version
        buf.writeUInt8(VERSION, advance(1));

        // Items list
        {
            let items = state.items || {};
            let keyStrings = Object.keys(items);
            buf.writeUInt32LE(keyStrings.length, advance(4));
            keyStrings.sort((a, b) => ItemKeySerialize.parse(a).itemId - ItemKeySerialize.parse(b).itemId);
            keyStrings.forEach(itemKeyString => {
                let itemKey = ItemKeySerialize.parse(itemKeyString);

                buf.writeUInt32LE(itemKey.itemId, advance(4));
                buf.writeUInt16LE(itemKey.itemLevel, advance(2));
                buf.writeUInt16LE(itemKey.itemSuffix, advance(2));
                Constants.writeUInt48LE(buf, items[itemKeyString], advance(6));
            });
        }

        // Arbitrage list
        {
            let arbitrage = state.arbitrage || {};
            let keyStrings = Object.keys(arbitrage);
            buf.writeUInt32LE(keyStrings.length, advance(4));
            keyStrings.sort((a, b) => ItemKeySerialize.parse(a).itemId - ItemKeySerialize.parse(b).itemId);
            keyStrings.forEach(itemKeyString => {
                let itemKey = ItemKeySerialize.parse(itemKeyString);

                buf.writeUInt32LE(itemKey.itemId, advance(4));
                buf.writeUInt16LE(itemKey.itemLevel, advance(2));
                buf.writeUInt16LE(itemKey.itemSuffix, advance(2));
                buf.writeUInt8(arbitrage[itemKeyString].realms, advance(1));
                Constants.writeUInt48LE(buf, arbitrage[itemKeyString].min, advance(6));
            });
        }

        if (cursorPosition !== bufferSize) {
            throw "Wrote " + cursorPosition + " bytes into a buffer of size " + bufferSize;
        }

        const compressed = await gzip(buf);
        await ShatariWriter(getPath(region), compressed);
    }

    // ------- //
    // PRIVATE //
    // ------- //

    /**
     * Returns the filesystem path to the region's state file.
     *
     * @param {string} region
     * @return {string}
     */
    function getPath(region) {
        return Path.resolve(DATA_DIR, 'global', 'region-' + region + '.bin');
    }
};
