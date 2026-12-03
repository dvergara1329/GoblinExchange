const BNet = require('./battlenet');
const Constants = require('./constants');

const api = new BNet();
const REGION_MAP = {
    [api.REGION_US]: 0x7F00,
    [api.REGION_EU]: 0x7F01,
    [api.REGION_TW]: 0x7F02,
    [api.REGION_KR]: 0x7F03,
};

/**
 * Functions for handling commodity pseudo-realms and auction endpoint resolution.
 */
module.exports = new function () {
    const self = this;

    /**
     * Returns the commodity realm ID used by the given region (undefined for WoW Forever,
     * where commodities are per auction house rather than region-wide).
     *
     * @param {string} region
     * @returns {number|undefined}
     */
    this.getRealmForRegion = function (region) {
        return REGION_MAP[region];
    };

    /**
     * Returns true when the given region uses a separate region-wide commodity pseudo-realm.
     *
     * @param {string} region
     * @returns {boolean}
     */
    this.hasRegionalCommodities = function (region) {
        return Object.prototype.hasOwnProperty.call(REGION_MAP, region);
    };

    /**
     * Returns a list of commodity realm IDs.
     *
     * @returns {number[]}
     */
    this.getRealmIds = function () {
        return Object.values(REGION_MAP);
    };

    /**
     * Returns the region used by the given commodity realm.
     *
     * @param {number} realm
     * @returns {string|undefined}
     */
    this.getRegionForRealm = function (realm) {
        return Object.keys(REGION_MAP).find(key => REGION_MAP[key] === realm);
    };

    /**
     * Returns the list of Blizzard API auction endpoints for a given realm/house.
     * For Retail: 1 endpoint (either region commodities or connected-realm auctions).
     * For WoW Forever: 2 endpoints per auction house (non-stackables + per-house commodities).
     *
     * @param {number} realm
     * @param {string} region
     * @param {{useDefaultRuleset?: boolean}} [options]
     * @returns {string[]}
     */
    this.getApiPaths = function (realm, region, options = {}) {
        if (self.isCommodityRealm(realm)) {
            return ['/data/wow/auctions/commodities'];
        }

        if (api.isForeverRegion(region)) {
            const info = api.decodeForeverHouseId(realm);
            if (!info) {
                throw new Error(`Invalid WoW Forever auction house ID: ${realm}`);
            }
            const queryRulesetId = (options.useDefaultRuleset || info.upcoming)
                ? Constants.FOREVER_DEFAULT_QUERY_RULESET_ID
                : info.rulesetId;

            return [
                `/data/wow/ruleset/${queryRulesetId}/auctions/${info.houseId}`,
                `/data/wow/ruleset/${queryRulesetId}/auctions/${info.houseId}/commodities`,
            ];
        }

        return [`/data/wow/connected-realm/${realm}/auctions`];
    };

    /**
     * Returns the primary Blizzard API endpoint for the given realm, commodities or otherwise.
     *
     * @param {number} realm
     * @param {string} region
     * @returns {string}
     */
    this.getApiPath = function (realm, region) {
        return self.getApiPaths(realm, region)[0];
    };

    /**
     * Returns true when the given realm ID is used by a regional commodities pseudo-realm.
     *
     * @param {number} realm
     * @returns {boolean}
     */
    this.isCommodityRealm = function (realm) {
        return Object.values(REGION_MAP).includes(realm);
    };
};
