import {
    createElement as ce,
    createText as ct,
    emptyElement as ee,
    productAvailable,
    querySelector as qs
} from "./utils";

import {
    registerCallback as registerLocaleCallback,
    getCurrent as getCurrentLocale,
    getPopulationNames,
    Locale
} from "./Locales";
import Progress from "./Progress";
import Settings from "./Settings";
import * as Types from "./Types";

const REGIONS: Types.Region[] = [
    'us',
    'usf',
].filter(region => productAvailable(getRegionProduct(region)));

const FOREVER_RULESET_ORDER: Record<string, number> = {
    pve: 1,
    pvp: 2,
    rp: 3,
    rppvp: 4,
    hardcore: 5,
};

const FOREVER_RULESET_LABELS: Record<string, string> = {
    pve: 'PvE',
    pvp: 'PvP',
    rp: 'Roleplay',
    rppvp: 'Roleplay PvP',
    hardcore: 'Hardcore',
};

const FOREVER_FACTION_ORDER: Record<string, number> = {
    [Types.FactionSlug.Alliance]: 1,
    [Types.FactionSlug.Horde]: 2,
    [Types.FactionSlug.Neutral]: 3,
};

const FOREVER_FACTION_LABELS: Record<string, string> = {
    [Types.FactionSlug.Alliance]: 'Alliance',
    [Types.FactionSlug.Horde]: 'Horde',
    [Types.FactionSlug.Neutral]: 'Blackwater (Neutral)',
};

type ProductChangeCallback = (product: Types.Product) => void | Promise<void>;

type ModuleVars = {
    connectedRealms: Record<string, Record<Types.ConnectedRealmID, Types.ConnectedRealm>>;
    realms: Record<Types.RealmID, Types.Realm>;
    seedNames: Record<number, string>;
    lastProduct: Types.Product;
    productChangeCallbacks: ProductChangeCallback[];
}

const my: ModuleVars = {
    connectedRealms: {},
    realms: {},
    seedNames: {},
    lastProduct: Types.Product.Mainline,
    productChangeCallbacks: [],
};

function getProductSelect(): HTMLSelectElement | null {
    return qs('.main .search-bar select.product-select') as HTMLSelectElement | null;
}

function getRealmSelect(): HTMLSelectElement {
    return qs('.main .search-bar select.realm-select') as HTMLSelectElement;
}

function getRulesetKey(realm: Types.Realm): string {
    if (realm.ruleset) {
        return realm.ruleset;
    }
    const dash = realm.slug.indexOf('-');
    return dash > 0 ? realm.slug.substring(0, dash) : 'pve';
}

function getForeverRulesetGroupLabel(rulesetKey: string, upcoming?: boolean): string {
    const base = FOREVER_RULESET_LABELS[rulesetKey] || rulesetKey.toUpperCase();
    return upcoming ? `${base} (not yet released)` : base;
}

function getForeverFactionLabel(faction?: Types.FactionSlug): string {
    if (!faction) {
        return '';
    }
    return FOREVER_FACTION_LABELS[faction] || faction;
}

function compareForeverRealms(a: Types.Realm, b: Types.Realm): number {
    const rA = FOREVER_RULESET_ORDER[getRulesetKey(a)] ?? 99;
    const rB = FOREVER_RULESET_ORDER[getRulesetKey(b)] ?? 99;
    if (rA !== rB) {
        return rA - rB;
    }
    const fA = FOREVER_FACTION_ORDER[a.faction ?? ''] ?? 99;
    const fB = FOREVER_FACTION_ORDER[b.faction ?? ''] ?? 99;
    if (fA !== fB) {
        return fA - fB;
    }
    return a.name.localeCompare(b.name);
}

function getSavedRealmIdForProduct(product: Types.Product): Types.RealmID {
    const saved = Settings.getProduct(product).realmId;
    if (saved) {
        return saved;
    }
    try {
        const specific = localStorage.getItem(`realm-${product}`);
        if (specific) {
            return parseInt(specific, 10) || 0;
        }
        if (product === Types.Product.Mainline) {
            return parseInt(localStorage.getItem('realm') || '0', 10) || 0;
        }
    } catch (e) {
        // Ignore storage errors
    }
    return 0;
}

function getSavedProduct(): Types.Product {
    const fromSettings = Settings.get().product;
    if (fromSettings === Types.Product.Forever && productAvailable(Types.Product.Forever)) {
        return Types.Product.Forever;
    }
    if (fromSettings === Types.Product.Mainline) {
        return Types.Product.Mainline;
    }
    try {
        const stored = localStorage.getItem('product');
        if (stored === Types.Product.Forever && productAvailable(Types.Product.Forever)) {
            return Types.Product.Forever;
        }
    } catch (e) {
        // Ignore storage errors
    }
    return Types.Product.Mainline;
}

function applyProductToDom(product: Types.Product) {
    const isForever = product === Types.Product.Forever;
    document.body.dataset.product = product;
    document.body.classList.toggle('product-retail', !isForever);
    document.body.classList.toggle('product-forever', isForever);

    const main = qs('.main') as HTMLElement | null;
    if (main) {
        main.dataset.product = product;
        main.classList.toggle('product-retail', !isForever);
        main.classList.toggle('product-forever', isForever);
    }
    const productSelect = getProductSelect();
    if (productSelect && productSelect.value !== product) {
        productSelect.value = product;
    }
}

/**
 * Promotes optional local PNG sidebar logos when available, falling back cleanly
 * to the built-in inline SVG emblems when missing.
 */
function initClientEmblems() {
    const cards = document.querySelectorAll('.client-emblem-card');
    cards.forEach((card) => {
        const img = card.querySelector('.client-emblem-img') as HTMLImageElement | null;
        if (!img) {
            return;
        }
        const showLogo = () => {
            if (img.naturalWidth > 0) {
                card.classList.add('has-logo-img');
            }
        };
        const showFallback = () => {
            card.classList.remove('has-logo-img');
            img.remove();
        };

        if (img.complete) {
            if (img.naturalWidth > 0) {
                showLogo();
            } else {
                showFallback();
            }
        } else {
            img.addEventListener('load', showLogo, {once: true});
            img.addEventListener('error', showFallback, {once: true});
        }
    });
}

/**
 * Methods to handle realms and connected realms.
 */
const Realms = {
    /**
     * Returns the connected realm object for a given realm.
     */
    getConnectedRealm(realm: Types.Realm): Types.ConnectedRealm {
        return getConnectedRealmsForRegion(realm.region)[realm.connectedId];
    },

    /**
     * Returns the representative name of a connected realm (from the seed list when available) and the names of
     * every realm in it, with the representative first.
     */
    getConnectedRealmNames(connectedRealm: Types.ConnectedRealm): {name: string, names: string[]} {
        const members = [connectedRealm.canonical, ...connectedRealm.secondary];
        if (connectedRealm.canonical.product === Types.Product.Forever) {
            const name = connectedRealm.canonical.name;
            return {name, names: [name]};
        }
        const seeded = members.find(realm => my.seedNames[realm.id]);
        const name = seeded?.name || my.seedNames[connectedRealm.id] || connectedRealm.canonical.name;
        const names = [name, ...members.map(realm => realm.name).filter(realmName => realmName !== name)];

        return {name, names};
    },

    getCurrentProduct(): Types.Product {
        return my.lastProduct;
    },

    getCurrentRegion(): Types.Region {
        const realm = Realms.getCurrentRealm();
        if (realm) {
            return realm.region;
        }
        return my.lastProduct === Types.Product.Forever ? 'usf' : 'us';
    },

    /**
     * Get a copy of the realm object for the currently-selected realm, or undefined if not found.
     */
    getCurrentRealm(): Types.Realm|undefined {
        const sel = getRealmSelect();
        const option = sel?.options[sel.selectedIndex];
        const realmId = option?.value;

        if (!realmId) {
            return;
        }

        return Realms.getRealm(parseInt(realmId, 10));
    },

    /**
     * Get a copy of the realm object for the given realm ID, or undefined if not found.
     *
     * @param {RealmID} realmId
     * @return {Realm|undefined}
     */
    getRealm(realmId: Types.RealmID): Types.Realm|undefined {
        if (my.realms[realmId]) {
            return {...my.realms[realmId]};
        }
    },

    /**
     * Returns the active WoW Forever auction house for the given ruleset and faction, if available.
     */
    getForeverHouseForRuleset(ruleset: string, faction: Types.FactionSlug | string): Types.Realm|undefined {
        const match = Object.values(my.realms).find(
            realm =>
                realm.product === Types.Product.Forever &&
                !realm.upcoming &&
                realm.ruleset === ruleset &&
                realm.faction === faction,
        );
        return match ? {...match} : undefined;
    },

    /**
     * Returns the realm matching the given hash slug, or undefined for no realm.
     */
    getRealmByHash(hashSlug: string): Types.Realm|undefined {
        return Object.values(my.realms).find(realm => hashSlug === Realms.getRealmHash(realm));
    },

    /**
     * Returns the realm's slug which is used in the location hash.
     */
    getRealmHash(realm: Types.Realm): string {
        return `${realm.region}-${realm.slug}`;
    },

    /**
     * Returns a sorted array of connected realms for the given region.
     *
     * @param {Types.Region} region
     * @return {ConnectedRealm[]}
     */
    getRegionConnectedRealms(region: Types.Region): Types.ConnectedRealm[] {
        const result = Object.values(getConnectedRealmsForRegion(region));
        if (getRegionProduct(region) === Types.Product.Forever) {
            result.sort((a, b) => compareForeverRealms(a.canonical, b.canonical));
        } else {
            result.sort((a, b) => Realms.getConnectedRealmNames(a).name.localeCompare(Realms.getConnectedRealmNames(b).name));
        }

        return result;
    },

    /**
     * Returns a user-facing name for the region.
     *
     * @param {Types.Region} region
     * @return {string}
     */
    getRegionName(region: Types.Region): string {
        if (getRegionProduct(region) === Types.Product.Forever) {
            return `${region.substring(0, 2).toUpperCase()} Forever`;
        }
        return region.substring(0, 2).toUpperCase();
    },

    /**
     * Returns the product enum for the given region.
     *
     * @param {Types.Region} region
     * @return {Types.Product}
     */
    getRegionProduct(region: Types.Region): Types.Product {
        return getRegionProduct(region);
    },

    /**
     * Fetches the realm list data and creates the client + realm list dropdowns.
     */
    async init() {
        await getRealms();

        const hasForeverRealms = Object.values(my.realms).some(r => r.product === Types.Product.Forever);
        const initialProduct = hasForeverRealms ? getSavedProduct() : Types.Product.Mainline;
        my.lastProduct = initialProduct;
        applyProductToDom(initialProduct);

        const productSelect = getProductSelect();
        if (productSelect) {
            const foreverOption = productSelect.querySelector(`option[value="${Types.Product.Forever}"]`) as HTMLOptionElement | null;
            if (foreverOption) {
                foreverOption.disabled = !hasForeverRealms;
            }
            productSelect.addEventListener('change', () => {
                const next = productSelect.value === Types.Product.Forever
                    ? Types.Product.Forever
                    : Types.Product.Mainline;
                Realms.setProduct(next).catch(e => console.error('Could not switch game client', e));
            });
        }

        const realmSelect = getRealmSelect();
        realmSelect.addEventListener('change', () => {
            placeholderUsageCheck();
            Realms.savePreferredRealm();
        });

        updateSelectNames(getSavedRealmIdForProduct(initialProduct));
        placeholderUsageCheck();
        initClientEmblems();

        registerLocaleCallback(onLocaleChange);
    },

    /**
     * Registers a callback for when the product changes. The product is given as the first param.
     */
    registerProductCallback(callback: ProductChangeCallback) {
        if (!my.productChangeCallbacks.includes(callback)) {
            my.productChangeCallbacks.push(callback);
        }
    },

    /**
     * Saves the current/given realm to localstorage as the preferred realm.
     */
    savePreferredRealm(realm?: Types.Realm) {
        if (Settings.isApplyingHash()) {
            return;
        }
        realm = realm || Realms.getCurrentRealm();
        if (!realm) {
            return;
        }

        Settings.update({product: realm.product});
        Settings.updateProduct(realm.product, {realmId: realm.id});
    },

    /**
     * Switches the active game client (Retail vs WoW Forever) and notifies listeners.
     */
    async setProduct(product: Types.Product, preferredRealmId?: Types.RealmID): Promise<void> {
        if (product !== Types.Product.Mainline && product !== Types.Product.Forever) {
            return;
        }
        const changed = product !== my.lastProduct;
        my.lastProduct = product;
        applyProductToDom(product);
        if (!Settings.isApplyingHash()) {
            Settings.update({product});
        }

        const targetRealmId = preferredRealmId ?? getSavedRealmIdForProduct(product);
        updateSelectNames(targetRealmId);
        placeholderUsageCheck();

        if (changed) {
            await Promise.all(my.productChangeCallbacks.map(callback => Promise.resolve(callback(product))));
        }
    },

    /**
     * Changes the currently-selected realm to the given realm, switching game client first if needed.
     */
    async setCurrentRealm(realm: Types.Realm): Promise<void> {
        if (realm.product !== my.lastProduct) {
            await Realms.setProduct(realm.product, realm.id);
        }

        const select = getRealmSelect();
        const option = select.querySelector(`option[value="${realm.id}"]:not([data-native])`) as HTMLOptionElement | null;
        if (option) {
            option.selected = true;
        }

        placeholderUsageCheck();
    },
};
export default Realms;

/**
 * Returns the connected realms for a region, keyed by connected realm ID.
 */
function getConnectedRealmsForRegion(region: Types.Region): Record<Types.ConnectedRealmID, Types.ConnectedRealm> {
    let result = my.connectedRealms[region];
    if (result) {
        return result;
    }

    result = {};
    Object.values(my.realms)
        .filter(realm => realm.region === region)
        .forEach(realm => {
            if (!result.hasOwnProperty(realm.connectedId)) {
                result[realm.connectedId] = {
                    region: realm.region,
                    id: realm.connectedId,
                    secondary: [],
                    canonical: realm,
                };
            }
            if (realm.id === realm.connectedId) {
                result[realm.connectedId].canonical = realm;
            } else {
                result[realm.connectedId].secondary.push(realm);
            }
        });

    Object.values(result).forEach(connectedRealm => {
        // If we never found the canonical, we would've made the first "secondary" the canonical.
        if (connectedRealm.secondary[0]?.id === connectedRealm.canonical.id) {
            // Remove the canonical from the secondary list.
            connectedRealm.secondary.shift();
        }
        connectedRealm.secondary.sort((a, b) => a.name.localeCompare(b.name));
    });

    return my.connectedRealms[region] = result;
}

/**
 * Fetches the realm list and stores it locally.
 */
async function getRealms() {
    const localeCode = getCurrentLocale();

    const responses = await Promise.all([
        Progress.fetch('json/realms/realm-list.json', {mode: 'same-origin'}),
        Progress.fetch(`json/realms/realm-names.${localeCode}.json`, {mode: 'same-origin'}),
    ]);

    if (!responses[0].ok) {
        throw 'Cannot get list of realms!';
    }
    if (!responses[1].ok) {
        throw 'Cannot get list of realm names!';
    }

    const allRealms: Record<Types.RealmID, Omit<Types.Realm, 'product'>> = await responses[0].json();
    my.realms = Object.fromEntries(
        Object.entries(allRealms)
            .filter(([_realmId, realm]) => REGIONS.includes(realm.region))
            .map(([realmId, realm]) => [realmId, {product: getRegionProduct(realm.region), ...realm}])
    );
    await loadSeedNames();
    setNames(await responses[1].json());
}

/**
 * Loads the optional list of fallback realm names; any failure just leaves the fallback empty.
 */
async function loadSeedNames() {
    try {
        const response = await fetch('json/realms/realms-seed.json', {mode: 'same-origin'});
        if (!response.ok) {
            return;
        }
        const seed: Array<{id: number, name: string}> = await response.json();
        my.seedNames = Object.fromEntries(
            seed.filter(rec => rec && rec.id && rec.name).map(rec => [rec.id, rec.name])
        );
    } catch (e) {
        // Ignore: the names from the realm names files are used.
    }
}

/**
 * Returns the product for the given region.
 */
function getRegionProduct(region: Types.Region): Types.Product {
    return /^\w\wf$/.test(region) ? Types.Product.Forever : Types.Product.Mainline;
}

/**
 * Called when the user changes their preferred locale, this updates the UI with the new names.
 */
async function onLocaleChange(locale: Locale) {
    const response = await Progress.fetch(`json/realms/realm-names.${locale}.json`, {mode: 'same-origin'});
    if (!response.ok) {
        throw 'Could not load realm names in locale ' + locale;
    }

    setNames(await response.json());
    updateSelectNames();
}

/**
 * Removes the "Select a realm" placeholder from the realm dropdown once it's no longer needed.
 */
function placeholderUsageCheck() {
    const select = getRealmSelect();
    if (!select || !select.options.length) {
        return;
    }
    if (!select.options[0].value && select.selectedIndex !== 0) {
        select.removeChild(select.options[0]);
    }
}

/**
 * Sets the names and categories of our cached realms using the given dictionary.
 */
function setNames(names: Record<Types.RealmID, {name: string, category: string, nativeName?: string}>) {
    const popNames = getPopulationNames();

    Object.values(my.realms).forEach(realm => {
        if (realm.product === Types.Product.Forever) {
            const rulesetKey = getRulesetKey(realm);
            const rulesetLabel = getForeverRulesetGroupLabel(rulesetKey, realm.upcoming);
            const factionLabel = getForeverFactionLabel(realm.faction);
            realm.name = factionLabel ? `${rulesetLabel} — ${factionLabel}` : rulesetLabel;
            delete realm.nativeName;
            realm.category = FOREVER_RULESET_LABELS[rulesetKey] || '';
            realm.populationName = realm.upcoming ? 'Not yet released' : (popNames[realm.product]?.[realm.population] || '');
            return;
        }

        const nameRec = names[realm.id];
        realm.name = nameRec?.name || my.seedNames[realm.id] || ('Realm ' + realm.id);
        if (nameRec?.nativeName) {
            realm.nativeName = nameRec.nativeName;
        } else {
            delete realm.nativeName;
        }
        realm.category = nameRec?.category || '';
        realm.populationName = popNames[realm.product]?.[realm.population] || '';
    });
}

/**
 * Updates the realm select box options for the currently selected game client.
 */
function updateSelectNames(savedRealmId?: Types.RealmID) {
    const current = Realms.getCurrentRealm();
    if (savedRealmId == null && current?.product === my.lastProduct) {
        savedRealmId = current.id;
    }

    const select = getRealmSelect();
    ee(select);

    const product = my.lastProduct;
    const productRealms = Object.values(my.realms).filter(realm => realm.product === product);

    if (product === Types.Product.Forever) {
        const sorted = [...productRealms].sort(compareForeverRealms);
        const groups = new Map<string, HTMLOptGroupElement>();
        let selectedMatched = false;

        sorted.forEach(realm => {
            const rulesetKey = getRulesetKey(realm);
            let optGroup = groups.get(rulesetKey);
            if (!optGroup) {
                optGroup = ce('optgroup', {
                    dataset: {region: realm.region, ruleset: rulesetKey},
                    label: getForeverRulesetGroupLabel(rulesetKey, realm.upcoming),
                });
                groups.set(rulesetKey, optGroup);
                select.appendChild(optGroup);
            }

            const option = ce('option', {value: realm.id});
            option.label = realm.name;
            option.appendChild(ct(realm.name));
            if (realm.id === savedRealmId) {
                option.selected = true;
                selectedMatched = true;
            }
            optGroup.appendChild(option);
        });

        if (!selectedMatched && sorted.length) {
            const defaultRealm = sorted.find(r => !r.upcoming) || sorted[0];
            const opt = select.querySelector(`option[value="${defaultRealm.id}"]`) as HTMLOptionElement | null;
            if (opt) {
                opt.selected = true;
            }
        }
        return;
    }

    // Mainline (Retail): optional placeholder until a realm is selected
    const placeholder = ce('option', {value: ''}, ct('Choose a realm:'));
    select.appendChild(placeholder);

    const optGroup = ce('optgroup', {
        dataset: {region: 'us'},
        label: 'US Realms',
    });
    select.appendChild(optGroup);

    const sorted: Array<Types.Realm & {fromNative?: boolean}> = [];
    productRealms.forEach(realm => {
        sorted.push(realm);
        if (realm.nativeName) {
            sorted.push({
                ...realm,
                name: realm.nativeName,
                fromNative: true,
            });
        }
    });
    sorted.sort((a, b) => a.name.localeCompare(b.name));

    sorted.forEach(realm => {
        const option = ce('option', {value: realm.id});
        if (realm.fromNative) {
            option.dataset.native = 'true';
        }
        option.label = realm.name;
        option.appendChild(ct(realm.name));

        if (!realm.fromNative && realm.id === savedRealmId) {
            option.selected = true;
        }
        optGroup.appendChild(option);
    });
}
