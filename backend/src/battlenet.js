const fs = require('fs');
const path = require('path');
const https = require('https');
const axios = require('axios');
const Constants = require('./constants');

function loadCredentialsFileIfNeeded() {
    if (process.env.BATTLE_NET_KEY && process.env.BATTLE_NET_SECRET) {
        return;
    }
    const candidates = [
        process.env.CREDENTIALS_FILE,
        path.resolve(__dirname, '..', '..', 'credentials'),
        path.resolve(__dirname, '..', '..', 'credentials.env'),
    ].filter(Boolean);
    for (const filePath of candidates) {
        try {
            if (!fs.existsSync(filePath)) {
                continue;
            }
            const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line || line.startsWith('#')) {
                    continue;
                }
                const eq = line.indexOf('=');
                if (eq <= 0) {
                    continue;
                }
                const key = line.slice(0, eq).trim();
                let val = line.slice(eq + 1).trim();
                if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                    val = val.slice(1, -1);
                }
                if ((key === 'BATTLE_NET_KEY' || key === 'BATTLE_NET_SECRET') && !process.env[key] && val) {
                    process.env[key] = val;
                }
            }
            if (process.env.BATTLE_NET_KEY && process.env.BATTLE_NET_SECRET) {
                return;
            }
        } catch {
            // Ignore unreadable file and try next candidate
        }
    }
}

const MAX_HTTP_SOCKETS = 12;
const MAX_FETCH_ATTEMPTS = 6;
const httpsAgent = new https.Agent({keepAlive: true, maxSockets: MAX_HTTP_SOCKETS});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function retryDelayMs(attempt, retryAfter) {
    if (retryAfter != null && retryAfter !== '') {
        const seconds = Number(retryAfter);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return Math.min(seconds * 1000, 60000);
        }
        const when = Date.parse(retryAfter);
        if (!Number.isNaN(when)) {
            return Math.min(Math.max(0, when - Date.now()), 60000);
        }
    }
    const base = 1000 * (2 ** attempt);
    const jitter = Math.floor(Math.random() * 250);

    return Math.min(base + jitter, 30000);
}

function isRetryableStatus(status) {
    return status === 429 || (status >= 500 && status <= 599);
}

module.exports = function () {
    const self = this;

    // ********************* //
    // ***** CONSTANTS ***** //
    // ********************* //

    this.REGION_US = 'us';
    this.REGION_EU = 'eu';
    this.REGION_TW = 'tw';
    this.REGION_KR = 'kr';
    this.REGION_US_FOREVER = 'usf';
    this.REGION_EU_FOREVER = 'euf';
    this.REGION_TW_FOREVER = 'twf';
    this.REGION_KR_FOREVER = 'krf';

    const MASK_ALLIANCE = 0x8000;
    const MASK_HORDE = 0xc000;
    const MASK_NEUTRAL = 0;

    const HOUSE_ALLIANCE = 2;
    const HOUSE_HORDE = 6;
    const HOUSE_NEUTRAL = 7;

    const FOREVER_HOUSE_BY_ID = new Map();
    for (const ruleset of Constants.FOREVER_RULESETS) {
        for (const house of ruleset.houses) {
            FOREVER_HOUSE_BY_ID.set(house.houseId, {
                rulesetId: ruleset.rulesetId,
                rulesetSlug: ruleset.slug,
                rulesetName: ruleset.name,
                upcoming: ruleset.upcoming,
                houseId: house.houseId,
                faction: house.faction,
            });
        }
    }

    // ********************* //
    // ***** VARIABLES ***** //
    // ********************* //

    let clientCredentials;
    let pendingToken;
    let onRateLimit = () => {};

    // ********************* //
    // ***** FUNCTIONS ***** //
    // ********************* //

    // ------ //
    // PUBLIC //
    // ------ //

    /**
     * Called when Battle.net answers 429 or 5xx and the request will be retried.
     * Scan mode uses this to lower how many realms run at once.
     *
     * @param {function(number): void} handler
     */
    this.setRateLimitHandler = function (handler) {
        onRateLimit = typeof handler === 'function' ? handler : () => {};
    };

    /**
     * Returns true when Battle.net client credentials are available (env or credentials file).
     *
     * @return {boolean}
     */
    this.hasCredentials = function () {
        loadCredentialsFileIfNeeded();
        return Boolean(process.env.BATTLE_NET_KEY && process.env.BATTLE_NET_SECRET);
    };

    /**
     * Ensures an OAuth client-credentials token is acquired before starting batch requests.
     *
     * @return {Promise<string>}
     */
    this.authenticate = async function () {
        return getClientCredentials();
    };

    /**
     * Lightweight conditional GET probe: inspects status and headers (e.g. 304 vs 200 + Last-Modified)
     * and immediately aborts the response stream on 200 so large auction bodies are not buffered/parsed.
     *
     * @param {string} region
     * @param {string} path
     * @param {object} [params]
     * @param {object} [headers]
     * @return {Promise<{status: number, headers: object}>}
     */
    this.probe = async function (region, path, params, headers) {
        let token = await getClientCredentials();

        if (path.substr(0, 1) !== '/') {
            path = '/' + path;
        }

        params = {...(params || {})};
        params.namespace = params.namespace || ('dynamic-' + getRegionNamespace(region));
        if (params.locale !== null) {
            params.locale = params.locale || 'en_US';
        }

        headers = {...(headers || {})};
        const defaultHeaders = {
            accept: 'application/json',
            'accept-encoding': 'gzip',
            authorization: 'Bearer ' + token,
        };
        for (let k in defaultHeaders) {
            if (defaultHeaders.hasOwnProperty(k) && !headers.hasOwnProperty(k)) {
                headers[k] = defaultHeaders[k];
            }
        }

        const base = process.env.BATTLE_NET_API_BASE;
        const url = base
            ? base.replace(/\/$/, '') + path
            : 'https://' + getRegionSubdomain(region) + '.api.blizzard.com' + path;

        const response = await requestWithRetry({
            headers,
            params,
            url,
            responseType: 'stream',
            validateStatus: (status) => status < 400,
            ...(url.startsWith('https:') ? {httpsAgent} : {}),
        });
        const status = response.status;
        const resHeaders = response.headers || {};
        if (response.data && typeof response.data.destroy === 'function') {
            response.data.destroy();
        }

        return {status, headers: resHeaders};
    };

    /**
     * Make an API call to the given path. Returns the axios response.
     * 429 and 5xx are retried with backoff. Other errors are returned to the caller.
     *
     * @param {string} region
     * @param {string} path
     * @param {object} [params]
     * @param {object} [headers]
     * @return {AxiosResponse}
     */
    this.fetch = async function (region, path, params, headers) {
        let token = await getClientCredentials();

        if (path.substr(0, 1) !== '/') {
            path = '/' + path;
        }

        params = params || {};
        params.namespace = params.namespace || ('dynamic-' + getRegionNamespace(region));
        if (params.locale !== null) {
            params.locale = params.locale || 'en_US';
        }

        headers = headers || {};
        const defaultHeaders = {
            accept: 'application/json',
            'accept-encoding': 'gzip',
            authorization: 'Bearer ' + token,
        };
        for (let k in defaultHeaders) {
            if (defaultHeaders.hasOwnProperty(k) && !headers.hasOwnProperty(k)) {
                headers[k] = defaultHeaders[k];
            }
        }

        const base = process.env.BATTLE_NET_API_BASE;
        const url = base
            ? base.replace(/\/$/, '') + path
            : 'https://' + getRegionSubdomain(region) + '.api.blizzard.com' + path;

        return requestWithRetry({
            headers: headers,
            params: params,
            url: url,
            validateStatus: (status) => status < 400,
            ...(url.startsWith('https:') ? {httpsAgent} : {}),
        });
    };

    /**
     * Returns the product constant for the given region.
     *
     * @param {string} region
     * @return {string}
     */
    this.getProduct = region => {
        switch (region) {
            case self.REGION_US:
            case self.REGION_EU:
            case self.REGION_TW:
            case self.REGION_KR:
                return Constants.PRODUCT_MAINLINE;
            case self.REGION_US_FOREVER:
            case self.REGION_EU_FOREVER:
            case self.REGION_TW_FOREVER:
            case self.REGION_KR_FOREVER:
                return Constants.PRODUCT_FOREVER;
        }

        throw `Unknown region: [${region}]`;
    };

    /**
     * Turns "enus" into "en_US"
     *
     * @param {string} locale
     * @return {string}
     */
    this.localeBuild = function (locale) {
        return locale.substr(0, 2) + '_' + locale.substr(2, 2).toUpperCase();
    };

    /**
     * Turns "en_US" into "enus"
     *
     * @param {string} locale
     * @return {string}
     */
    this.localeParse = function (locale) {
        return locale.toLowerCase().replace(/_/g, '').substr(0, 4);
    };

    /**
     * Returns the list of faction masks for this region.
     *
     * @param {string} region
     * @return {{key: string|undefined, mask: number, house: number|undefined}[]}
     */
    this.getFactionMasks = region => {
        switch (self.getProduct(region)) {
            case Constants.PRODUCT_MAINLINE:
                return [{key: undefined, mask: 0, house: undefined}];
            case Constants.PRODUCT_FOREVER:
                return [
                    {key: 'alliance', mask: MASK_ALLIANCE, house: HOUSE_ALLIANCE},
                    {key: 'horde', mask: MASK_HORDE, house: HOUSE_HORDE},
                    {key: 'neutral', mask: MASK_NEUTRAL, house: HOUSE_NEUTRAL},
                ];
        }

        throw `Unsupported region: [${region}]`;
    };

    /**
     * Returns whether this region has faction-split auction houses per realm.
     *
     * @param {string} region
     * @return {boolean}
     */
    this.hasFactionHouses = region => self.getFactionMasks(region).length > 1;

    /**
     * Returns true when the region belongs to WoW Forever.
     *
     * @param {string} region
     * @return {boolean}
     */
    this.isForeverRegion = region => {
        try {
            return self.getProduct(region) === Constants.PRODUCT_FOREVER;
        } catch {
            return false;
        }
    };

    /**
     * Encodes a Blizzard Forever auction house ID (110..125) into a collision-free uint16 ID.
     *
     * @param {number} houseId
     * @return {number}
     */
    this.encodeForeverHouseId = houseId => Constants.FOREVER_ID_BASE + houseId;

    /**
     * Decodes a synthetic Forever connected realm ID back to its Blizzard ruleset + house metadata.
     *
     * @param {number} connectedId
     * @return {{rulesetId: number, rulesetSlug: string, rulesetName: string, upcoming: boolean, houseId: number, faction: string}|null}
     */
    this.decodeForeverHouseId = connectedId => {
        if (typeof connectedId !== 'number' || connectedId < Constants.FOREVER_ID_BASE) {
            return null;
        }
        const houseId = connectedId - Constants.FOREVER_ID_BASE;

        return FOREVER_HOUSE_BY_ID.get(houseId) || null;
    };

    /**
     * Processes a realm ID to pull out the faction name and house ID.
     *
     * @param {string} region
     * @param {number} realm
     * @return {{realm: number, faction: string|undefined, house: number|undefined, rulesetId?: number, rulesetSlug?: string, rulesetName?: string, upcoming?: boolean}}
     */
    this.stripFactionMask = (region, realm) => {
        if (self.isForeverRegion(region)) {
            const info = self.decodeForeverHouseId(realm);
            if (info) {
                return {
                    realm: info.rulesetId,
                    faction: info.faction,
                    house: info.houseId,
                    rulesetId: info.rulesetId,
                    rulesetSlug: info.rulesetSlug,
                    rulesetName: info.rulesetName,
                    upcoming: info.upcoming,
                };
            }
        }

        return self.getFactionMasks(region)
            .filter(mask => (realm & ~Constants.REALM_ID_MASK) === mask.mask)
            .map(mask => ({
                realm: realm & Constants.REALM_ID_MASK,
                faction: mask.key,
                house: mask.house,
            }))[0] ?? {realm};
    };

    // ------- //
    // PRIVATE //
    // ------- //

    /**
     * Returns the client credentials token.
     *
     * @return {string}
     */
    async function getClientCredentials() {
        if (clientCredentials && clientCredentials.expires > Date.now()) {
            return clientCredentials.token;
        }
        if (!pendingToken) {
            pendingToken = requestClientCredentials().finally(() => {
                pendingToken = null;
            });
        }

        return pendingToken;
    }

    async function requestClientCredentials() {
        loadCredentialsFileIfNeeded();
        if (!process.env.BATTLE_NET_KEY || !process.env.BATTLE_NET_SECRET) {
            throw new Error(
                'Missing BATTLE_NET_KEY and/or BATTLE_NET_SECRET. Configure them in the "credentials" file or run start.bat.'
            );
        }

        const response = await requestWithRetry({
            auth: {
                username: process.env.BATTLE_NET_KEY,
                password: process.env.BATTLE_NET_SECRET,
            },
            data: 'grant_type=client_credentials',
            headers: {
                accept: 'application/json',
            },
            method: 'POST',
            url: process.env.BATTLE_NET_OAUTH_URL || 'https://us.battle.net/oauth/token',
        });

        clientCredentials = {
            expires: Date.now() + response.data.expires_in * 1000,
            token: response.data.access_token,
        };

        return clientCredentials.token;
    }


    /**
     * Retries axios calls that Battle.net uses to signal "slow down" (429 or 5xx).
     *
     * @param {object} config
     * @return {Promise<AxiosResponse>}
     */
    async function requestWithRetry(config) {
        for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
            try {
                return await axios(config);
            } catch (error) {
                const status = error?.response?.status;
                if (!isRetryableStatus(status) || attempt === MAX_FETCH_ATTEMPTS - 1) {
                    throw error;
                }
                try {
                    onRateLimit(status);
                } catch (handlerError) {
                    // A handler must not break the retry.
                }
                await sleep(retryDelayMs(attempt, error.response?.headers?.['retry-after']));
            }
        }
    }

    /**
     * Returns the region suffix for the api namespace for the given region.
     *
     * @param {string} region
     * @return {string}
     */
    const getRegionNamespace = region => {
        switch (self.getProduct(region)) {
            case Constants.PRODUCT_MAINLINE:
                return region;
            case Constants.PRODUCT_FOREVER:
                return 'forever-' + region.substring(0, 2);
        }

        throw `Unsupported region: [${region}]`;
    };

    /**
     * Returns the api subdomain for the given region.
     *
     * @param {string} region
     * @return {string}
     */
    const getRegionSubdomain = region => {
        switch (self.getProduct(region)) {
            case Constants.PRODUCT_MAINLINE:
                return region;
            case Constants.PRODUCT_FOREVER:
                return region.substring(0, 2);
        }

        throw `Unsupported region: [${region}]`;
    };
};
