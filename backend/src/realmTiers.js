const fs = require('fs').promises;
const Path = require('path');
const {gzip, ungzip} = require('node-gzip');

const Constants = require('./constants');
const ItemKeySerialize = require('./itemKeySerialize');
const ShatariWriter = require('./shatariWriter');

const DATA_DIR = Constants.DATA_DIR;

module.exports = new function () {
    const MS_SEC = 1000;
    const VERSION = 1;
    const MAX_TIERS = 6;
    const UINT16_MAX = 0xFFFF;
    const UINT32_MAX = 0xFFFFFFFF;

    this.VERSION = VERSION;
    this.MAX_TIERS = MAX_TIERS;

    /**
     * Converts a Map<priceCopper, quantity> (or plain object) into a compact ascending price-tier summary.
     * Keeps the lowest price plus up to (maxTiers - 1) additional prices (default: 6 total).
     *
     * @param {Map<number, number>|object} priceMap
     * @param {number} [maxTiers=6]
     * @returns {{totalQuantity: number, totalPriceCount: number, tiers: Array<[number, number]>}|null}
     */
    this.buildEntry = function (priceMap, maxTiers = MAX_TIERS) {
        if (!priceMap) {
            return null;
        }
        const entries = [];
        if (priceMap instanceof Map) {
            for (const [price, qty] of priceMap.entries()) {
                if (price > 0 && qty > 0) {
                    entries.push([Math.min(Math.round(price), Constants.UINT48_MAX), Math.round(qty)]);
                }
            }
        } else {
            for (const rawPrice in priceMap) {
                if (!Object.prototype.hasOwnProperty.call(priceMap, rawPrice)) {
                    continue;
                }
                const price = Number(rawPrice);
                const qty = Number(priceMap[rawPrice]);
                if (price > 0 && qty > 0) {
                    entries.push([Math.min(Math.round(price), Constants.UINT48_MAX), Math.round(qty)]);
                }
            }
        }

        if (!entries.length) {
            return null;
        }

        entries.sort((a, b) => a[0] - b[0]);

        let totalQuantity = 0;
        for (let i = 0; i < entries.length; i++) {
            totalQuantity += entries[i][1];
        }

        const cap = Math.max(1, Math.min(255, maxTiers));
        return {
            totalQuantity: Math.min(totalQuantity, UINT32_MAX),
            totalPriceCount: Math.min(entries.length, UINT16_MAX),
            tiers: entries.slice(0, cap),
        };
    };

    /**
     * Parses an uncompressed tiers.bin buffer into a snapshot + Map<itemKey, entry>.
     *
     * @param {Buffer} buf
     * @returns {{formatVersion: number, snapshot: number, maxTiers: number, items: Map<string, {totalQuantity: number, totalPriceCount: number, tiers: Array<[number, number]>}>}}
     */
    this.parseBuffer = function (buf) {
        let pos = 0;
        const advance = size => {
            const p = pos;
            pos += size;
            return p;
        };

        const version = buf.readUInt8(advance(1));
        if (version !== VERSION) {
            throw new Error(`Unsupported tiers.bin version: ${version}`);
        }

        const snapshot = buf.readUInt32LE(advance(4)) * MS_SEC;
        const maxTiers = buf.readUInt8(advance(1));
        const itemCount = buf.readUInt32LE(advance(4));
        const items = new Map();

        for (let i = 0; i < itemCount; i++) {
            const itemKey = ItemKeySerialize.stringify({
                itemId: buf.readUInt32LE(advance(4)),
                itemLevel: buf.readUInt16LE(advance(2)),
                itemSuffix: buf.readUInt16LE(advance(2)),
            });
            const totalQuantity = buf.readUInt32LE(advance(4));
            const totalPriceCount = buf.readUInt16LE(advance(2));
            const tierCount = buf.readUInt8(advance(1));
            const tiers = new Array(tierCount);
            for (let t = 0; t < tierCount; t++) {
                const price = Constants.readUInt48LE(buf, advance(6));
                const qty = buf.readUInt32LE(advance(4));
                tiers[t] = [price, qty];
            }
            items.set(itemKey, {
                totalQuantity,
                totalPriceCount,
                tiers,
            });
        }

        if (pos !== buf.length) {
            throw new Error(`Read ${pos} bytes of tiers.bin buffer with length ${buf.length}`);
        }

        return {
            formatVersion: version,
            snapshot,
            maxTiers,
            items,
        };
    };

    /**
     * Reads and parses <realmId>/tiers.bin from disk.
     *
     * @param {number} connectedRealmId
     * @returns {Promise<{formatVersion: number, snapshot: number, maxTiers: number, items: Map<string, {totalQuantity: number, totalPriceCount: number, tiers: Array<[number, number]>}>}>}
     */
    this.get = async function (connectedRealmId) {
        const path = getPath(connectedRealmId);
        let compressed;
        try {
            compressed = await fs.readFile(path);
        } catch (error) {
            if (error.code === 'ENOENT') {
                return {formatVersion: 0, snapshot: 0, maxTiers: MAX_TIERS, items: new Map()};
            }
            throw error;
        }

        try {
            const buf = await ungzip(compressed);
            return this.parseBuffer(buf);
        } catch (err) {
            console.log(`Realm ${connectedRealmId} Error reading tiers.bin`, err);
            return {formatVersion: 0, snapshot: 0, maxTiers: MAX_TIERS, items: new Map()};
        }
    };

    /**
     * Serializes and writes <realmId>/tiers.bin to disk.
     *
     * @param {number} connectedRealmId
     * @param {{snapshot: number, maxTiers?: number, items: Map<string, {totalQuantity: number, totalPriceCount: number, tiers: Array<[number, number]>}>|object}} state
     * @returns {Promise<void>}
     */
    this.put = async function (connectedRealmId, state) {
        const entries = [];
        const rawItems = state.items;
        const maxTiers = Math.max(1, Math.min(255, state.maxTiers || MAX_TIERS));

        const addEntry = (itemKeyString, entry) => {
            if (!entry || !entry.totalQuantity || !Array.isArray(entry.tiers) || !entry.tiers.length) {
                return;
            }
            const parsedKey = ItemKeySerialize.parse(itemKeyString);
            const tiers = entry.tiers.slice(0, maxTiers);
            entries.push({
                parsedKey,
                totalQuantity: Math.min(Math.round(entry.totalQuantity), UINT32_MAX),
                totalPriceCount: Math.min(Math.round(entry.totalPriceCount || tiers.length), UINT16_MAX),
                tiers,
            });
        };

        if (rawItems instanceof Map) {
            for (const [key, entry] of rawItems.entries()) {
                addEntry(key, entry);
            }
        } else if (rawItems && typeof rawItems === 'object') {
            for (const key in rawItems) {
                if (Object.prototype.hasOwnProperty.call(rawItems, key)) {
                    addEntry(key, rawItems[key]);
                }
            }
        }

        // Header: version(1) + snapshot(4) + maxTiers(1) + itemCount(4) = 10 bytes
        let totalSize = 10;
        for (let i = 0; i < entries.length; i++) {
            // itemId(4) + itemLevel(2) + itemSuffix(2) + totalQty(4) + totalPriceCount(2) + tierCount(1) = 15 bytes
            totalSize += 15 + entries[i].tiers.length * 10;
        }

        const buf = Buffer.alloc(totalSize);
        let pos = 0;
        const advance = size => {
            const p = pos;
            pos += size;
            return p;
        };

        buf.writeUInt8(VERSION, advance(1));
        buf.writeUInt32LE(Math.round((state.snapshot || 0) / MS_SEC), advance(4));
        buf.writeUInt8(maxTiers, advance(1));
        buf.writeUInt32LE(entries.length, advance(4));

        for (let i = 0; i < entries.length; i++) {
            const rec = entries[i];
            buf.writeUInt32LE(rec.parsedKey.itemId, advance(4));
            buf.writeUInt16LE(rec.parsedKey.itemLevel, advance(2));
            buf.writeUInt16LE(rec.parsedKey.itemSuffix, advance(2));
            buf.writeUInt32LE(rec.totalQuantity, advance(4));
            buf.writeUInt16LE(rec.totalPriceCount, advance(2));
            buf.writeUInt8(rec.tiers.length, advance(1));
            for (let t = 0; t < rec.tiers.length; t++) {
                const [price, qty] = rec.tiers[t];
                Constants.writeUInt48LE(buf, Math.min(Math.round(price), Constants.UINT48_MAX), advance(6));
                buf.writeUInt32LE(Math.min(Math.round(qty), UINT32_MAX), advance(4));
            }
        }

        if (pos !== buf.length) {
            throw new Error(`Wrote ${pos} bytes of tiers.bin buffer with length ${buf.length}`);
        }

        const compressed = await gzip(buf);
        const path = getPath(connectedRealmId);
        await ShatariWriter(path, compressed);
    };

    this.getPath = getPath;

    function getPath(connectedRealmId) {
        return Path.resolve(DATA_DIR, '' + connectedRealmId, 'tiers.bin');
    }
};
