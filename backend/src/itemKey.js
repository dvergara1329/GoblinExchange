const fs = require('fs');
const Path = require('path');
const Constants = require('./constants');

module.exports = function (product, existingItemData, options = {}) {
    const bonusData = options.skipBonuses
        ? null
        : JSON.parse(fs.readFileSync(Path.resolve(Constants.GAME_DIR(product), 'bonuses.json')));
    const itemData = existingItemData || JSON.parse(fs.readFileSync(Path.resolve(Constants.GAME_DIR(product), 'items.all.json')));
    const isForever = product === Constants.PRODUCT_FOREVER;
    const equipmentClasses = Constants.getEquipmentClasses(product);
    const playerLevelCap = Constants.PLAYER_LEVEL_CAP_BY_PRODUCT[product] ?? Constants.PLAYER_LEVEL_CAP;

    /**
     * @typedef {object} Modifier
     * @property {number} type
     * @property {number} value
     */

    /**
     * @typedef {object} AuctionItem
     * @property {number} id
     * @property {array<number>} [bonus_lists]
     * @property {array<Modifier>} [modifiers]
     */

    /**
     * @typedef {object} ItemKey
     * @property {number} itemId
     * @property {number} itemLevel
     * @property {number} itemSuffix
     */


    /**
     * Given an auction's item object, return its "item key" to uniquely identify the item.
     *
     * @param {AuctionItem} auctionItem An auction line's item object verbatim from the API.
     * @return {ItemKey}
     */
    this.get = function (auctionItem) {
        const result = {
            itemId: auctionItem.id,
            itemLevel: 0,
            itemSuffix: 0,
        };

        const item = itemData[auctionItem.id] || {};
        if (!isForever && item['class'] === Constants.CLASS_BATTLE_PET) {
            result.itemLevel = auctionItem.pet_species_id || 0;
            result.itemSuffix = (((auctionItem.pet_breed_id || 3) - 3) % 10) + 3;
        }
        if (!equipmentClasses.includes(item['class'])) {
            return result;
        }

        result.itemLevel = getItemLevel(item, auctionItem);

        if (auctionItem.bonus_lists && bonusData?.names) {
            auctionItem.bonus_lists
                .map(bonus => bonusData.names[bonus])
                .filter(row => row)
                .sort((a, b) => b[0] - a[0])
                .some(([prio, name]) => {
                    result.itemSuffix = name;

                    return true;
                });
        }

        return result;
    };

    /**
     * Given an auction's item object, return the IDs of the tracked bonus tertiary stats which it has.
     *
     * @param {AuctionItem} auctionItem
     * @return {number[]}
     */
    this.getBonusStats = function (auctionItem) {
        if (!bonusData || !auctionItem.bonus_lists) {
            return [];
        }

        const statBonuses = bonusData.statBonuses || {};

        return Object.keys(statBonuses)
            .filter(statKey => statBonuses[statKey].some(bonusId => auctionItem.bonus_lists.includes(bonusId)))
            .map(statKey => parseInt(statKey));
    };

    /**
     *
     * @param {number|array<number[]>} curveId
     * @param {number} x
     * @return {number}
     */
    function getCurvePoint(curveId, x) {
        let curve = (typeof curveId === 'number') ? bonusData?.curvePoints?.[curveId] : curveId;
        if (!curve || !curve.length) {
            return 0;
        }

        if (x <= curve[0][0]) {
            return curve[0][1];
        }

        for (let i = 1; i < curve.length; i++) {
            let step = i;
            let prev = i - 1;
            if (x < curve[step][0]) {
                let pct = (x - curve[prev][0]) / (curve[step][0] - curve[prev][0]);
                let scale = curve[step][1] - curve[prev][1];

                return curve[prev][1] + (pct * scale);
            }
        }

        return curve[curve.length - 1][1];
    }

    /**
     * Returns the final item level of the item in the given auction.
     *
     * @param {object}      item
     * @param {AuctionItem} auctionItem
     * @return {number}
     */
    function getItemLevel(item, auctionItem) {
        let result = item.itemLevel || 1;
        let era = item.squishEra ?? 0;

        let eraAdjust = {};
        const levelData = bonusData?.levelData;

        if (auctionItem.bonus_lists && levelData) {
            let bonuses = auctionItem.bonus_lists;

            const exists = row => row;
            const byPrio = (a, b) => b[0] - a[0];

            let playerLevelTemp = playerLevelCap;
            auctionItem.modifiers?.forEach(function (modifier) {
                if (modifier.type === Constants.MODIFIER_TIMEWALKER_LEVEL) {
                    playerLevelTemp = modifier.value;
                }
            });
            const playerLevel = playerLevelTemp;

            // Legacy Set, type 42
            if (levelData.legacySet) {
                bonuses
                    .map(bonus => levelData.legacySet[bonus])
                    .filter(exists)
                    .sort(byPrio)
                    .some(([prio, level]) => {
                        result = level;

                        return true;
                    });
            }

            // Content Tuning, type 13
            if (levelData.contentTuning) {
                bonuses
                    .map(bonus => levelData.contentTuning[bonus])
                    .filter(exists)
                    .sort(byPrio)
                    .some(([prio, curve, playerMax]) => {
                        result = Math.round(getCurvePoint(curve, Math.min(playerLevel, playerMax || playerLevel)));

                        return true;
                    });
            }

            // Legacy Adjust, type 1
            if (levelData.legacyAdjust) {
                bonuses
                    .map(bonus => levelData.legacyAdjust[bonus])
                    .filter(exists)
                    .forEach(amount => {
                        result += amount;
                    });
            }

            // Item Scaling Config, type 49
            if (levelData.itemScalingSet) {
                bonuses
                    .map(bonus => levelData.itemScalingSet[bonus])
                    .filter(exists)
                    .sort(byPrio)
                    .some(([prio, level, curve, offset, setEra]) => {
                        result = (curve ? Math.round(getCurvePoint(curve, level || result)) : level) + offset;
                        era = setEra;

                        return true;
                    });
            }

            // Era Curve, type 48
            if (levelData.eraCurveSet) {
                bonuses
                    .map(bonus => levelData.eraCurveSet[bonus])
                    .filter(exists)
                    .forEach(([curve, level, setEra]) => {
                        result = Math.round(getCurvePoint(curve, level || result));
                        era = setEra;
                    });
            }

            // Item Scaling Config by Drop Level, type 51
            if (levelData.itemScalingSetByPlayer) {
                bonuses
                    .map(bonus => levelData.itemScalingSetByPlayer[bonus])
                    .filter(exists)
                    .sort(byPrio)
                    .some(([prio, level, curve, offset, setEra]) => {
                        result = (curve ? Math.round(getCurvePoint(curve, level || playerLevel)) : level) + offset;
                        era = setEra;

                        return true;
                    });
            }

            // Era Adjust, type 52
            if (levelData.eraAdjust) {
                bonuses
                    .map(bonus => levelData.eraAdjust[bonus])
                    .filter(exists)
                    .forEach(([amount, fallbackAmount, checkEra]) => {
                        if (checkEra > era) {
                            eraAdjust[checkEra] ??= 0;
                            eraAdjust[checkEra] += amount;
                            if (era === 0) {
                                eraAdjust[2] ??= 0;
                                eraAdjust[2] += 4;
                            }
                        } else {
                            result += checkEra < era ? fallbackAmount : amount;
                        }
                    });
            }

            // Adjust, type 53
            if (levelData.adjust) {
                bonuses
                    .map(bonus => levelData.adjust[bonus])
                    .filter(exists)
                    .sort(byPrio)
                    .some(([prio, amount]) => {
                        result += amount;

                        return true;
                    });
            }
        }

        const squishEras = bonusData?.squishEras || [];
        for (let eraData, x = 0; eraData = squishEras[x]; x++) {
            if (eraData.id > era && eraData.curve.length) {
                result = Math.round(getCurvePoint(eraData.curve, result));
            }

            result += eraAdjust[eraData.id] ?? 0;

            if (eraData.target) {
                break;
            }
        }

        return Math.max(1, result);
    }
}
