const process = require('process');
const fs = require('fs').promises;
const Path = require('path');

const dateFormat = require('dateformat');
const BNet = require('./battlenet');
const RunOnce = require('./runOnce');
const ShatariWriter = require('./shatariWriter');

const api = new BNet();
const regions = [
    api.REGION_US,
    api.REGION_US_FOREVER,
];
const Constants = require('./constants');

const SEED_PATH = Path.resolve(__dirname, '..', 'realms-seed.json');

/**
 * Builds the canonical WoW Forever ruleset × faction auction house entries for a region.
 *
 * @param {string} region
 * @param {Set<number>|null} [activeRulesetIds]
 * @return {{ids: Object<number, object>, names: Object<string, Object<number, {name: string, category: string}>>}}
 */
function buildForeverRealms(region, activeRulesetIds = null) {
    const ids = {};
    const names = {};

    for (const ruleset of Constants.FOREVER_RULESETS) {
        const isUpcoming = activeRulesetIds
            ? (ruleset.upcoming && !activeRulesetIds.has(ruleset.rulesetId))
            : ruleset.upcoming;

        for (const house of ruleset.houses) {
            const syntheticId = api.encodeForeverHouseId(house.houseId);
            const realmResult = {
                region,
                slug: `${ruleset.slug}-${house.faction.substring(0, 1)}`,
                population: isUpcoming ? 0 : 4,
                id: syntheticId,
                connectedId: syntheticId,
                faction: house.faction,
                ruleset: ruleset.slug,
                rulesetId: ruleset.rulesetId,
                houseId: house.houseId,
            };
            if (isUpcoming) {
                realmResult.upcoming = true;
            }
            ids[syntheticId] = realmResult;

            for (const locale of Constants.LOCALES) {
                names[locale] ??= {};
                names[locale][syntheticId] = {
                    name: ruleset.name,
                    category: '',
                };
            }
        }
    }

    return {ids, names};
}

/**
 * Ensures an existing realms directory (e.g. from an earlier Retail-only install) also contains
 * the canonical WoW Forever (`usf`) entries in realm-list.json and realm-names.<locale>.json.
 *
 * @param {string} [realmsDir]
 * @return {Promise<boolean>} true when files were updated
 */
async function ensureForeverRealmsOnDisk(realmsDir = Path.resolve(__dirname, '..', 'realms')) {
    const listPath = Path.resolve(realmsDir, 'realm-list.json');
    let list;
    try {
        list = JSON.parse(await fs.readFile(listPath, 'utf8'));
    } catch (err) {
        if (err.code === 'ENOENT') {
            return false;
        }
        throw err;
    }

    const hasUsf = Object.values(list).some(rec => rec && rec.region === api.REGION_US_FOREVER);
    if (hasUsf) {
        return false;
    }

    const forever = buildForeverRealms(api.REGION_US_FOREVER);
    const mergedList = {...list, ...forever.ids};
    const orderedList = {};
    Object.keys(mergedList)
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
        .forEach(k => orderedList[k] = mergedList[k]);

    const writes = [ShatariWriter(listPath, JSON.stringify(orderedList))];

    for (const locale of Constants.LOCALES) {
        const namesPath = Path.resolve(realmsDir, `realm-names.${locale}.json`);
        let existingNames = {};
        try {
            existingNames = JSON.parse(await fs.readFile(namesPath, 'utf8'));
        } catch (err) {
            if (err.code !== 'ENOENT') {
                throw err;
            }
        }
        const mergedNames = {...existingNames, ...(forever.names[locale] || {})};
        const orderedNames = {};
        Object.keys(mergedNames)
            .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
            .forEach(k => orderedNames[k] = mergedNames[k]);
        writes.push(ShatariWriter(namesPath, JSON.stringify(orderedNames)));
    }

    await Promise.all(writes);

    return true;
}

/**
 * Nombres de respaldo (un nombre representativo por connected realm) para cuando la API no devuelve nombre.
 *
 * @return {Object<number, string>}
 */
function loadSeedNames() {
    try {
        const seed = JSON.parse(require('fs').readFileSync(SEED_PATH, 'utf8'));
        return Object.fromEntries(seed.filter(rec => rec && rec.id && rec.name).map(rec => [rec.id, rec.name]));
    } catch (error) {
        return {};
    }
}

async function main() {
    // Run this only once.
    let runOnce = new RunOnce('realm-list');
    try {
        await runOnce.start();
    } catch (e) {
        if (e === 'Already running') {
            return;
        }

        throw e;
    }

    let listPath = Path.resolve(__dirname, '..', 'realms', 'realm-list.json');
    let oldList = {};
    let oldJson = undefined;
    try {
        oldJson = await fs.readFile(listPath, {encoding: 'utf8'});
        oldList = JSON.parse(oldJson);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    logMsg('' + Object.keys(oldList).length + ' realms in existing list.');

    // Get realm list
    let realmList = await fetchRealmList();
    for (let id in realmList.ids) {
        if (!realmList.ids.hasOwnProperty(id)) {
            continue;
        }
        oldList[id] = realmList.ids[id];
    }

    logMsg('' + Object.keys(realmList.ids).length + ' realms in current list.');

    let writes = [];
    {
        const ordered = {};
        Object.keys(realmList.ids)
            .sort((a, b) => parseInt(a) - parseInt(b))
            .forEach(key => ordered[key] = realmList.ids[key]);

        const newJson = JSON.stringify(ordered);
        if (oldJson === newJson) {
            logMsg('No changes: no writes to main list.');
        } else {
            logMsg('Updates found: writing new main list.');
            writes.push(ShatariWriter(listPath, newJson));
        }
    }

    for (let locale in realmList.names) {
        if (!realmList.names.hasOwnProperty(locale)) {
            continue;
        }
        const path = Path.resolve(__dirname, '..', 'realms', `realm-names.${locale}.json`);

        const ordered = {};
        Object.keys(realmList.names[locale])
            .sort((a, b) => parseInt(a) - parseInt(b))
            .forEach(key => ordered[key] = realmList.names[locale][key]);

        const newJson = JSON.stringify(ordered);
        let oldJson = undefined;
        try {
            oldJson = await fs.readFile(path, {encoding: 'utf8'});
        } catch (error) {
            logMsg(`Failed to load old realm-names.${locale}.json`);
        }
        if (oldJson === newJson) {
            logMsg(`No changes: no writes to ${locale} list.`);
        } else {
            logMsg(`Updates found: writing new ${locale} list.`);
            writes.push(ShatariWriter(path, newJson));
        }
    }

    {
        const allRealms = Object.values(realmList.ids)
            .sort((a, b) => (regions.indexOf(a.region) - regions.indexOf(b.region)) || a.slug.localeCompare(b.slug))
            .map(realm => {
                const nameObject = realmList.names.enus[realm.id] ?? {name: realm.slug};
                const result = {
                    product: api.getProduct(realm.region),
                    region: realm.region,
                    slug: realm.slug,
                    name: nameObject.name,
                };
                if (nameObject.nativeName) {
                    result.nativeName = nameObject.nativeName;
                }
                if (realm.faction) {
                    result.faction = realm.faction;
                }

                return result;
            });

        const newJson = JSON.stringify({
            request: {
                list: 'realms',
            },
            result: {
                lastUpdated: (new Date()).toISOString().substring(0, 19) + 'Z',
                realms: allRealms,
            },
        });

        const path = Path.resolve(__dirname, '..', 'realms', 'realm-list.api.json');
        let oldJson = undefined;
        let oldRealmsJson = undefined;
        try {
            oldJson = await fs.readFile(path, {encoding: 'utf8'});
            oldRealmsJson = JSON.stringify(JSON.parse(oldJson)?.result?.realms);
        } catch (error) {
            logMsg('Failed to load old realm-list.api.json');
        }

        if (oldRealmsJson === JSON.stringify(allRealms)) {
            logMsg('No changes: no writes to api list.');
        } else {
            logMsg('Updates found: writing new api list.');
            writes.push(ShatariWriter(path, newJson));
        }
    }

    await Promise.all(writes);

    runOnce.finish();
}

/**
 * Prints a message to the log.
 *
 * @param {string} message
 */
function logMsg(message) {
    const date = dateFormat(new Date(), 'yyyy-mm-dd HH:MM:ss');

    console.log(date + ' ' + message);
}

/**
 * Fetches and returns a full realm list from the API.
 *
 * @return {object}
 */
async function fetchRealmList() {
    // Convert "enus" into "en-US"
    const bcp47 = locale => api.localeBuild(locale).replace(/_/g, '-');

    const result = {
        ids: {},
        names: {},
    };

    const POPULATION = {
        NEW: 1,
        RECOMMENDED: 2,
        LOW: 3,
        MEDIUM: 4,
        HIGH: 5,
        FULL: 6,
        LOCKED: 7,
    };

    const realmPromises = [];
    const seenConnections = {};
    const seedNames = loadSeedNames();

    for (let region, x = 0; region = regions[x]; x++) {
        if (api.isForeverRegion(region)) {
            logMsg("Fetching " + region + " WoW Forever rulesets");
            let activeRulesetIds = null;
            try {
                const rulesetResponse = await api.fetch(region, '/data/wow/ruleset/index');
                const rulesets = rulesetResponse.data?.rulesets || [];
                activeRulesetIds = new Set();
                for (const rec of rulesets) {
                    const id = rec.id ?? parseInt(rec.key?.href?.match(/\/ruleset\/(\d+)/)?.[1] || '', 10);
                    if (Number.isInteger(id) && id > 0) {
                        activeRulesetIds.add(id);
                    }
                }
                logMsg(`Found ${activeRulesetIds.size} active rulesets in ${region}: [${[...activeRulesetIds].join(', ')}].`);
                const probeRuleset = activeRulesetIds.has(Constants.FOREVER_DEFAULT_QUERY_RULESET_ID)
                    ? Constants.FOREVER_DEFAULT_QUERY_RULESET_ID
                    : ([...activeRulesetIds][0] || Constants.FOREVER_DEFAULT_QUERY_RULESET_ID);
                try {
                    const housesResponse = await api.fetch(region, `/data/wow/ruleset/${probeRuleset}/auctions/`);
                    const housesCount = (housesResponse.data?.auctions || housesResponse.data?.auction_houses || []).length;
                    logMsg(`Verified ${region} auction house index on ruleset ${probeRuleset} (${housesCount} entries).`);
                } catch (probeErr) {
                    logMsg(`Could not verify ${region} auction house index: ${probeErr?.message ?? probeErr}`);
                }
            } catch (foreverErr) {
                logMsg(`Warning: could not fetch ${region} ruleset index (${foreverErr?.message ?? foreverErr}); using canonical WoW Forever ruleset table.`);
            }

            const forever = buildForeverRealms(region, activeRulesetIds);
            Object.assign(result.ids, forever.ids);
            for (const locale of Constants.LOCALES) {
                result.names[locale] ??= {};
                Object.assign(result.names[locale], forever.names[locale]);
            }
            continue;
        }

        logMsg("Fetching " + region + " realm list");
        const response = await api.fetch(region, '/data/wow/connected-realm/index');
        logMsg("Found " + response.data.connected_realms.length + " connected realms in " + region + ".");

        response.data.connected_realms.forEach(connectedRealmRec => {
            const connectedRealmId = parseInt(connectedRealmRec.href.match(/wow\/connected-realm\/(\d+)/)[1]);
            if ((connectedRealmId & Constants.REALM_ID_MASK) !== connectedRealmId) {
                logMsg(`Skipping connected realm ID too big: ${connectedRealmId}`);
                return;
            }

            realmPromises.push(api.fetch(region, '/data/wow/connected-realm/' + connectedRealmId, {locale: null}).then(response => {
                seenConnections[connectedRealmId] = response.data.realms.length;
                logMsg("Loaded " + region + " connected realm " + connectedRealmId + " with " + response.data.realms.length + " realms.");

                response.data.realms.forEach(realmRec => api.getFactionMasks(region).forEach(factionMask => {
                    if ((realmRec.id & Constants.REALM_ID_MASK) !== realmRec.id) {
                        logMsg(`Skipping realm ID too big: ${realmRec.id}`);
                        return;
                    }

                    const realmResult = {
                        region: region,
                        slug: realmRec.slug + (factionMask.key ? '-' + factionMask.key.substring(0, 1) : ''),
                        population: POPULATION[response.data.population?.type] ?? 0,
                        id: realmRec.id | factionMask.mask,
                        connectedId: connectedRealmId | factionMask.mask,
                    };
                    if (factionMask.key) {
                        realmResult.faction = factionMask.key;
                    }

                    // Blizz uses "enUS" for the realm locale format, but "en_US" everywhere else, ugh.
                    const realmLocale = api.localeParse(realmRec.locale ?? 'xxxx');
                    const nativeName = realmRec.name?.[api.localeBuild(realmLocale)];
                    // We have to compare the lowercase since I don't want "Der abyssische Rat (Der Abyssische Rat)"
                    const nativeNameLower = nativeName?.toLocaleLowerCase(bcp47(realmLocale));

                    Constants.LOCALES.forEach(locale => {
                        const nameRec = {
                            name: realmRec.name?.[api.localeBuild(locale)] ??
                                realmRec.name?.[api.localeBuild('enus')] ??
                                seedNames[realmRec.id] ??
                                realmRec.slug,
                            category: realmRec.category?.[api.localeBuild(locale)] ?? '',
                        };
                        if (nativeName != null && !nameRec.name.toLocaleLowerCase(bcp47(locale)).startsWith(nativeNameLower)) {
                            nameRec.nativeName = nativeName;
                        }
                        result.names[locale] ??= {};
                        result.names[locale][realmResult.id] = nameRec;
                    });

                    if (!result.ids.hasOwnProperty(realmResult.id)) {
                        result.ids[realmResult.id] = realmResult;

                        return;
                    }

                    if (response.data.realms.length > seenConnections[result.ids[realmResult.id].connectedId]) {
                        logMsg("Changing connection for realm " + realmResult.slug + " (ID " + realmResult.id + ") from " +
                            result.ids[realmResult.id].connectedId + " (count " + seenConnections[result.ids[realmResult.id].connectedId] +
                            ") to " + realmResult.connectedId + " (count " + response.data.realms.length + ")"
                        );

                        result.ids[realmResult.id] = realmResult;
                    } else {
                        logMsg("Keeping connection for realm " + realmResult.slug + " (ID " + realmResult.id + ") at " +
                            result.ids[realmResult.id].connectedId + " (count " + seenConnections[result.ids[realmResult.id].connectedId] +
                            ") and ignoring " + realmResult.connectedId + " (count " + response.data.realms.length + ")");
                    }
                }));
            }));
        });
    }

    await Promise.all(realmPromises);

    return result;
}

module.exports = {
    buildForeverRealms,
    ensureForeverRealmsOnDisk,
    fetchRealmList,
};

if (require.main === module) {
    main().catch(function (e) {
        console.error("Unhandled exception:");
        console.error(e);

        process.exit(2);
    });
}
