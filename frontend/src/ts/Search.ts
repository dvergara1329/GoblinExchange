import {
    canHover,
    createElement as ce,
    createText as ct,
    emptyElement as ee,
    priceElement,
    querySelector as qs,
    querySelectorAll as qsa,
    updateDeltaTimestamps
} from "./utils";
import {ITEM_PET_CAGE} from "./constants";

import {isPaid, showBenefitsText} from "./Account";
import Auctions from "./Auctions";
import Categories, {DetailColumn} from "./Categories";
import Detail from "./Detail";
import Hash from "./Hash";
import * as Items from "./Items";
import {getWowheadDomain, getProductGlobalStrings, GlobalString} from "./Locales";
import Realms from "./Realms";
import Settings from "./Settings";
import Suggestions from "./Suggestions";
import * as Types from "./Types";

type CategorySorts = Record<Types.ClassID, number>;

type SortRow = [
    rowGenerator: HTMLTableRowElement|((favorites: Types.ItemKeyString[]) => HTMLTableRowElement),
    price: Types.Money,
    name: string,
    ...number[]
];

enum Column {
    Price = 1,
    Name = 2,
    Detail = 3,
}

type SortableColumn = 1|2|3|4|5;

enum SortDirection {
    Ascending = 'asc',
    Descending = 'desc',
}

enum Side {
    Alliance = 1,
    Horde = 2,
}

const SEARCH_FAVORITES_BUTTON = qs('.main .search-bar .favorite') as HTMLElement;

const MAX_RESULTS_SHOWN = 500;

type ModuleVars = {
    clickForDetailsText: string,
    hash: string|undefined,
    hashRealm: Types.Realm|undefined,
    lastSearch: {favoritesOnly: boolean, dealsOnly: boolean}|undefined,
    rows: SortRow[],
}
const my: ModuleVars = {
    clickForDetailsText: '',
    hash: undefined,
    hashRealm: undefined,
    lastSearch: undefined,
    rows: [],
};

let restoringFilters = false;

function syncArbitrageDisabledState(checked: boolean) {
    qsa('.main .search-bar .filter .arbitrage-mode-ignored').forEach(label => {
        label.classList.toggle('disabled', checked);
        const input = label.querySelector('input');
        if (input) {
            input.disabled = checked;
        }
    });
}

function selectOptionByValue(select: HTMLSelectElement | null, value: string): boolean {
    if (!select) {
        return false;
    }
    const idx = Array.from(select.options).findIndex(opt => opt.value === value);
    if (idx >= 0) {
        select.selectedIndex = idx;
        return true;
    }
    return false;
}

function applyGlobalFiltersFromSettings() {
    const s = Settings.get();
    restoringFilters = true;
    try {
        const arbitrage = getArbitrageModeControl();
        if (arbitrage) {
            arbitrage.checked = !!s.arbitrageMode;
            syncArbitrageDisabledState(arbitrage.checked);
        }
        const regionMedian = getRegionMedianControl();
        if (regionMedian) {
            regionMedian.checked = !!s.showRegionMedian;
        }
        const transmog = qs('.main .search-bar .filter [name="transmog-mode"]') as HTMLInputElement | null;
        if (transmog) {
            transmog.checked = !!s.transmogMode;
        }
        const vendorFlip = qs('.main .search-bar .filter [name="vendor-flip"]') as HTMLInputElement | null;
        if (vendorFlip) {
            vendorFlip.checked = !!s.vendorFlip;
        }
        const outOfStock = qs('.main .search-bar .filter [name="out-of-stock"]') as HTMLInputElement | null;
        if (outOfStock) {
            outOfStock.checked = s.outOfStock ?? true;
        }
        const rarityFrom = qs('.main .search-bar .filter select.rarity[name="rarity-from"]') as HTMLSelectElement | null;
        const rarityTo = qs('.main .search-bar .filter select.rarity[name="rarity-to"]') as HTMLSelectElement | null;
        if (rarityFrom && rarityTo) {
            selectOptionByValue(rarityFrom, String(s.rarityFrom ?? 0));
            selectOptionByValue(rarityTo, String(s.rarityTo ?? 5));
            rarityFrom.dispatchEvent(new Event('change'));
            rarityTo.dispatchEvent(new Event('change'));
        }
    } finally {
        restoringFilters = false;
    }
}

function applyProductFiltersFromSettings(product: Types.Product) {
    const ps = Settings.getProduct(product);
    restoringFilters = true;
    try {
        const levelMin = qs('.main .search-bar .filter input[name="level-min"]') as HTMLInputElement | null;
        if (levelMin) {
            levelMin.value = ps.levelMin ?? '';
        }
        const levelMax = qs('.main .search-bar .filter input[name="level-max"]') as HTMLInputElement | null;
        if (levelMax) {
            levelMax.value = ps.levelMax ?? '';
        }
        const expansionSelect = qs('.main .search-bar .filter select.expansion') as HTMLSelectElement | null;
        if (expansionSelect) {
            if (product === Types.Product.Forever) {
                expansionSelect.selectedIndex = 0;
            } else if (!selectOptionByValue(expansionSelect, ps.era ?? '')) {
                expansionSelect.selectedIndex = 0;
            }
        }
    } finally {
        restoringFilters = false;
    }
}

/**
 * Manages the search result list.
 */
const Search = {
    /**
     * Returns the current list of favorite item keys.
     */
    getFavorites(): Types.ItemKeyString[] {
        return (Settings.getProduct(Realms.getCurrentProduct()).favorites ?? []).slice();
    },

    /**
     * Empties the item list.
     */
    hide() {
        emptyItemList();
    },

    /**
     * Sets up event listeners.
     */
    init() {
        updateFavoritesButton(Search.getFavorites().length > 0);
        SEARCH_FAVORITES_BUTTON.addEventListener('click', () => {
            if (SEARCH_FAVORITES_BUTTON.dataset.enabled) {
                Search.perform(true, false);
            }
        });

        qs('.main .search-bar .deals')?.addEventListener('click', () => Search.perform(false, true));

        applyGlobalFiltersFromSettings();
        applyProductFiltersFromSettings(Realms.getCurrentProduct());

        const canPersist = () => !restoringFilters && !Settings.isApplyingHash();

        {
            const checkbox = getArbitrageModeControl();
            checkbox.addEventListener('change', () => {
                syncArbitrageDisabledState(checkbox.checked);
                if (canPersist()) {
                    Settings.update({arbitrageMode: checkbox.checked});
                }
            });
        }

        {
            const regionMedian = getRegionMedianControl();
            regionMedian?.addEventListener('change', () => {
                if (canPersist()) {
                    Settings.update({showRegionMedian: regionMedian.checked});
                }
            });
        }

        {
            const transmog = qs('.main .search-bar .filter [name="transmog-mode"]') as HTMLInputElement | null;
            transmog?.addEventListener('change', () => {
                if (canPersist()) {
                    Settings.update({transmogMode: transmog.checked});
                }
            });
            const vendorFlip = qs('.main .search-bar .filter [name="vendor-flip"]') as HTMLInputElement | null;
            vendorFlip?.addEventListener('change', () => {
                if (canPersist()) {
                    Settings.update({vendorFlip: vendorFlip.checked});
                }
            });
            const outOfStock = qs('.main .search-bar .filter [name="out-of-stock"]') as HTMLInputElement | null;
            outOfStock?.addEventListener('change', () => {
                if (canPersist()) {
                    Settings.update({outOfStock: outOfStock.checked});
                }
            });
        }

        {
            const rarityFrom = qs('.main .search-bar .filter select.rarity[name="rarity-from"]') as HTMLSelectElement | null;
            const rarityTo = qs('.main .search-bar .filter select.rarity[name="rarity-to"]') as HTMLSelectElement | null;
            const persistRarity = () => {
                if (canPersist() && rarityFrom && rarityTo) {
                    const fromNum = parseInt(rarityFrom.value, 10);
                    const toNum = parseInt(rarityTo.value, 10);
                    Settings.update({
                        rarityFrom: Number.isFinite(fromNum) ? fromNum : 0,
                        rarityTo: Number.isFinite(toNum) ? toNum : 5,
                    });
                }
            };
            rarityFrom?.addEventListener('change', persistRarity);
            rarityTo?.addEventListener('change', persistRarity);
        }

        {
            const expansionSelect = qs('.main .search-bar .filter select.expansion') as HTMLSelectElement | null;
            expansionSelect?.addEventListener('change', () => {
                if (canPersist() && Realms.getCurrentProduct() !== Types.Product.Forever) {
                    Settings.updateProduct(Realms.getCurrentProduct(), {era: expansionSelect.value});
                }
            });
        }

        {
            const levelMin = qs('.main .search-bar .filter input[name="level-min"]') as HTMLInputElement | null;
            const levelMax = qs('.main .search-bar .filter input[name="level-max"]') as HTMLInputElement | null;
            let levelTimer: number | undefined;
            const persistLevels = () => {
                window.clearTimeout(levelTimer);
                levelTimer = undefined;
                if (canPersist()) {
                    Settings.updateProduct(Realms.getCurrentProduct(), {
                        levelMin: levelMin?.value.trim() ?? '',
                        levelMax: levelMax?.value.trim() ?? '',
                    });
                }
            };
            const scheduleLevels = () => {
                if (!canPersist()) {
                    return;
                }
                window.clearTimeout(levelTimer);
                levelTimer = window.setTimeout(persistLevels, 300);
            };
            levelMin?.addEventListener('input', scheduleLevels);
            levelMin?.addEventListener('change', persistLevels);
            levelMax?.addEventListener('input', scheduleLevels);
            levelMax?.addEventListener('change', persistLevels);
        }

        /**
         * Pressing Ctrl-C while hovering over a search result row will copy that result's name to the clipboard.
         */
        const copyNameToClipboard = function (event: KeyboardEvent) {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.ctrlKey && event.key.toLowerCase() === 'c') {
                const hoveredRow = qs('.main .search-result-target tr[data-hover][data-copy-name]') as HTMLTableRowElement;
                if (hoveredRow?.dataset.copyName) {
                    navigator.clipboard.writeText(hoveredRow.dataset.copyName);
                }
            }
        };
        document.addEventListener('keyup', copyNameToClipboard);

        qs('.main .search-bar button.search')?.addEventListener('click', Search.perform.bind(null, false, false));
        const searchBox = qs('.main .search-bar input[type="text"]') as HTMLInputElement;
        searchBox.addEventListener('keyup', event => {
            if (event.key === 'Enter') {
                Search.perform(false, false);
            }
        });
        qs('.main .search-bar .text-reset')?.addEventListener('click', event => {
            searchBox.value = '';
            searchBox.focus();
            searchBox.dispatchEvent(new FocusEvent('focus'));
        });

        Suggestions.init();
        Realms.registerProductCallback(product => {
            updateFavoritesButton(Search.getFavorites().length > 0);
            applyProductFiltersFromSettings(product);
        });
    },

    /**
     * Repeats the last search if its results are currently on screen, e.g. after new data was scanned.
     */
    async refresh() {
        if (my.hash && my.lastSearch && Realms.getCurrentRealm()) {
            await Search.perform(my.lastSearch.favoritesOnly, my.lastSearch.dealsOnly);
        }
    },

    /**
     * Returns whether we're in arbitrage mode.
     */
    isArbitrageMode: (): boolean => isPaid() && getArbitrageModeControl().checked,

    /**
     * Perform a search for items, reading the parameters from the UI.
     */
    async perform(favoritesOnly: boolean, dealsOnly: boolean) {
        if (Categories.getClassId() === Items.ItemClass.WowToken) {
            // Get out of WoW Token mode before performing any searches.
            qs('.main .categories .category[data-class-id="' + Items.ItemClass.WowToken + '"]')?.dispatchEvent(new MouseEvent('click'));
        }

        const thisRealm = Realms.getCurrentRealm();
        if (!thisRealm) {
            alert('Please select a realm in the top left corner.');
            (qs('.main .search-bar select.realm-select') as HTMLSelectElement|null)?.focus();

            return;
        }

        Detail.hide();
        emptyItemList();
        Realms.savePreferredRealm();
        if (!Settings.isApplyingHash()) {
            Settings.update({showRegionMedian: getRegionMedianControl().checked});
        }

        let searchTypeName = 'search';
        if (favoritesOnly) searchTypeName = 'favorites';
        if (dealsOnly) searchTypeName = 'deals';
        my.hash = Hash.getSearchHash(searchTypeName);
        my.hashRealm = thisRealm;
        Search.setHash();

        const searchBox = qs('.main .search-bar input[type="text"]') as HTMLInputElement;
        const hasSearchText = /\S/.test(searchBox.value);

        my.lastSearch = {favoritesOnly, dealsOnly};

        let itemsList: Types.PricedItem[] = await Auctions.hydrateList(
            await Items.search(favoritesOnly ? Items.SearchMode.Favorites : Items.SearchMode.Normal),
            {arbitrage: Search.isArbitrageMode(), regionMedian: isPaid() && getRegionMedianControl().checked},
        );

        if (dealsOnly) {
            itemsList = await findDeals(itemsList);
        }

        await showItemList(itemsList, hasSearchText || favoritesOnly, dealsOnly);
    },

    /**
     * Sets the location bar hash for the current search parameters.
     */
    setHash() {
        if (!my.hash || !my.hashRealm) {
            Hash.set('', '');
        } else {
            Hash.set(my.hash, `Search - ${my.hashRealm.name} ${Realms.getRegionName(my.hashRealm.region)}`);
        }
    },

    /**
     * Toggles whether the given item key string is in the favorites list.
     */
    toggleFavorite(itemKeyString: Types.ItemKeyString, favSpan?: HTMLElement) {
        const favorites = Search.getFavorites();
        const pos = favorites.indexOf(itemKeyString);
        if (pos >= 0) {
            favorites.splice(pos, 1);
            if (favSpan) {
                delete favSpan.dataset.favorite;
            }
        } else {
            favorites.push(itemKeyString);
            if (favSpan) {
                favSpan.dataset.favorite = '1';
            }
        }
        setFavorites(favorites);
    },
};
export default Search;

/**
 * Sorts the result table by the given column.
 */
function columnSort(headerTd: HTMLTableCellElement) {
    let dir: SortDirection = SortDirection.Ascending;
    if (headerTd.dataset.sort === SortDirection.Ascending) {
        dir = SortDirection.Descending;
    }

    const headerTr = headerTd.parentNode as HTMLTableRowElement;
    const tbody = headerTr.closest('table')?.querySelector('tbody') as HTMLTableSectionElement;
    const potentialColumn = parseInt(headerTd.dataset.colPos ?? `${Column.Price}`);
    const columnPos: SortableColumn = isSortableColumn(potentialColumn) ? potentialColumn : Column.Price;
    const hasDetail = !!headerTr.querySelector('td[data-col-name="detail"]');

    (headerTr.querySelectorAll('td[data-sort]') as NodeListOf<HTMLTableCellElement>)
        .forEach(td => delete td.dataset.sort);
    setPreferredSort(columnPos, dir);

    headerTd.dataset.sort = dir;

    my.rows.sort(function (a, b) {
        {
            let valDiff: number;
            if (columnPos === Column.Name) {
                valDiff = a[columnPos].localeCompare(b[columnPos]);
            } else {
                valDiff = (a[columnPos] ?? 0) - (b[columnPos] ?? 0);
            }
            if (valDiff) {
                return valDiff;
            }
        }

        // Fallbacks.
        if (hasDetail && columnPos === Column.Name) {
            const aDetail = a[Column.Detail];
            const bDetail = b[Column.Detail];

            const valDiff = (aDetail ?? 0) - (bDetail ?? 0);
            if (valDiff) {
                return valDiff;
            }
        }

        if (columnPos !== Column.Price) {
            const aPrice = a[Column.Price];
            const bPrice = b[Column.Price];

            const valDiff = aPrice - bPrice;
            if (valDiff) {
                return valDiff;
            }
        }

        if (columnPos !== Column.Name) {
            const aName = a[Column.Name];
            const bName = b[Column.Name];

            const valDiff = aName.localeCompare(bName);
            if (valDiff) {
                return valDiff;
            }
        }

        if (hasDetail && columnPos !== Column.Detail) {
            const aDetail = a[Column.Detail];
            const bDetail = b[Column.Detail];

            const valDiff = (aDetail ?? 0) - (bDetail ?? 0);
            if (valDiff) {
                return valDiff;
            }
        }

        return 0;
    });

    if (dir === SortDirection.Descending) {
        my.rows.reverse();
    }

    const favorites = Search.getFavorites();
    // Note: only the first message row stays at the top. Any other message rows are pushed to the bottom.
    const afterNode = tbody.querySelector('tr.message');
    for (let x = Math.min(MAX_RESULTS_SHOWN, my.rows.length) - 1; x >= 0; x--) {
        let tr = my.rows[x][0];
        if (typeof tr === 'function') {
            tr = tr(favorites);
            my.rows[x][0] = tr;
        }
        tr.dataset.sortedResult = '1';
        tbody.insertBefore(tr, afterNode ? afterNode.nextSibling : tbody.firstChild);
    }
    tbody.querySelectorAll('tr.result:not([data-sorted-result])').forEach(tr => tbody.removeChild(tr));
    (tbody.querySelectorAll('tr.result') as NodeListOf<HTMLTableRowElement>).forEach(tr => delete tr.dataset.sortedResult);

    updateDeltaTimestamps();
}

function createRestricted(contents: Node): HTMLSpanElement {
    return ce('span', {className: 'restricted'}, contents);
}

function createOpenScanButton(): HTMLButtonElement {
    const btn = ce('button', {type: 'button', className: 'scan-open-inline'}, ct('Abrir Scan'));
    btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        document.dispatchEvent(new CustomEvent('undermine:open-scan'));
    });

    return btn;
}

/**
 * Creates a search result row.
 */
function createRow(
    item: Types.PricedItem,
    tbody: HTMLTableSectionElement,
    detailColumn: DetailColumn|undefined,
    vendorFlip: boolean,
    showingDeals: boolean,
    hasRegionMedian :boolean,
    arbitrage: boolean,
    restricted: boolean,
    wowheadDomain: string,
    hasRealmData: boolean,
    hasCommodityData: boolean,
    hasArbitrageData: boolean,
    favorites: Types.ItemKeyString[],
): HTMLTableRowElement {
    let suffix;
    if (item.bonusSuffix) {
        suffix = Items.getSuffix(item.id, item.bonusSuffix);
    }

    const restrictedName = restricted && (Categories.getBonusStat() != null);
    const isCommodity = item.isCommodity ?? Auctions.isRegionalCommodity(item, Realms.getCurrentRegion());
    const noData = !restricted && (!!item.noData || ((item.quantity || 0) === 0 && (item.price || 0) === 0 && (item.snapshot || 0) === 0));

    let tr: HTMLTableRowElement = document.createElement('tr');
    tr.addEventListener('mouseenter', onRowEnter);
    tr.addEventListener('mouseleave', onRowLeave);
    tr.classList.add('result');
    if (noData) {
        tr.classList.add('no-data-row');
    }
    let td: HTMLTableCellElement;

    //
    // PRICE
    //
    {
        tr.appendChild(td = document.createElement('td'));
        td.className = 'price';
        const rowLink = document.createElement('a') as WowheadAnchor;
        const fixes: ((html: string, type: number, typeId: string, element: HTMLAnchorElement) => string)[] = [];
        const price = item.price;
        if (price || restricted) {
            td.appendChild(restricted ? createRestricted(priceElement(123456)) : priceElement(price));

            let vsp;
            if (
                !restricted &&
                !vendorFlip &&
                item.quantity &&
                (vsp = Items.getVendorSellPrice(item)) > price &&
                vsp >= 10000
            ) {
                tr.classList.add('vendor-flip');
                fixes.push(html => html + '<div class="q2">Posted for under vendor price!</div>');
            }
        } else if (noData) {
            td.appendChild(ce('span', {className: 'no-data-price'}, ct('—')));
        }
        if (canHover()) {
            if (restricted) {
                rowLink.dataset.simpleTooltip = 'Become a patron to view pricing stats for this version of the item!';
            } else if (item.id === ITEM_PET_CAGE) {
                rowLink.dataset.wowhead = `npc=${item.npc}&domain=${wowheadDomain}`;
            } else {
                rowLink.dataset.wowhead = `item=${item.id}&domain=${wowheadDomain}`;
                if (item.bonusLevel) {
                    rowLink.dataset.wowhead += `&ilvl=${item.bonusLevel}`;
                    // Hide required level line, it doesn't scale when we set &ilvl.
                    fixes.push(html => html.replace(/[^<>]*<!--rlvl-->\d+[^<>]*(<br>)?/, ''));
                }
                if (suffix && suffix.bonus) {
                    rowLink.dataset.wowhead += `&bonus=${suffix.bonus}`;
                }
            }
        }
        if (restricted) {
            rowLink.addEventListener('click', showBenefitsText);
        } else {
            rowLink.href = '#' + Hash.getItemDetailHash(item);
            rowLink.addEventListener('click', event => {
                event.preventDefault();
                Detail.show(Auctions.strip(item), null);
            });
            fixes.push(html => {
                const div = ce('div', {className: 'q2'}, ce('br'));
                div.appendChild(ct(my.clickForDetailsText));

                return html + div.outerHTML;
            });
        }
        if (fixes.length) {
            rowLink._fixTooltip = (html: string, type: number, typeId: string, element: HTMLAnchorElement): string =>
                fixes.reduce((html, callback) => callback(html, type, typeId, element), html);
        }
        td.appendChild(rowLink);
    }

    //
    // NAME
    //
    {
        let itemName = item.name;
        if (suffix) {
            itemName += ` ${suffix.name}`;
        }
        tr.dataset.copyName = itemName;
        if (item.bonusLevel && item.id !== ITEM_PET_CAGE && !(detailColumn && detailColumn.prop === 'itemLevel')) {
            itemName += ` (${item.bonusLevel})`;
        }
        tr.appendChild(td = document.createElement('td'));
        td.className = 'name';
        if (item.side === Side.Alliance) {
            let img = document.createElement('img');
            img.loading = 'lazy';
            img.src = Items.getIconUrl('ui_allianceicon', Items.IconSize.Large);
            img.classList.add('icon');
            td.appendChild(img);
            td.dataset.sideIcon = '1';
            tbody.dataset.sideIcon = '1';
        } else if (item.side === Side.Horde) {
            let img = document.createElement('img');
            img.loading = 'lazy';
            img.src = Items.getIconUrl('ui_hordeicon', Items.IconSize.Medium);
            img.classList.add('icon');
            td.appendChild(img);
            td.dataset.sideIcon = '1';
            tbody.dataset.sideIcon = '1';
        }
        let img = document.createElement('img');
        img.loading = 'lazy';
        img.src = Items.getIconUrl(restrictedName ? 'inv_misc_questionmark' : item.icon, Items.IconSize.Medium);
        img.classList.add('icon');
        td.appendChild(restrictedName ? createRestricted(img) : img);

        let span = document.createElement('span');
        span.className = 'q' + item.quality;
        span.appendChild(restrictedName ? createRestricted(ct('Blessed Blade of the Windseeker')) : ct(itemName));
        td.appendChild(span);

        if (item.craftingQualityId) {
            const craftingQuality = Items.getCraftingQuality(item.craftingQualityId);
            if (craftingQuality?.iconUrl) {
                td.appendChild(ce('img', {
                    className: 'quality-tier',
                    src: craftingQuality?.iconUrl,
                }));
            }
        }
    }

    //
    // DETAIL
    //
    if (detailColumn) {
        let value = item[detailColumn.prop];
        if (detailColumn.prop === 'reqLevel' && value != null && value <= 1) {
            value = 1;
        }
        if (detailColumn.prop === 'itemLevel') {
            if (!restricted && !isPaid()) {
                value = undefined;
            } else {
                value = item.bonusLevel || item.squishedItemLevel || value;
            }
        }
        tr.appendChild(td = document.createElement('td'));
        td.className = detailColumn.prop;
        if (value != null) {
            td.appendChild(ct(value.toLocaleString()));
        }
    }

    //
    // QUANTITY / PERCENTAGE
    //
    if (showingDeals) {
        tr.appendChild(td = document.createElement('td'));
        td.className = 'price-percentage'
        item.regionMedian && td.appendChild(
            restricted ? createRestricted(ct('67%')) : ct(Math.round(item.price / item.regionMedian * 100) + '%')
        );
    } else if (restricted) {
        tr.appendChild(td = document.createElement('td'));
        td.className = 'quantity';
        td.appendChild(createRestricted(ct('67')));
    } else if (noData) {
        tr.appendChild(td = document.createElement('td'));
        td.className = 'quantity q0 no-data';
        let label = 'Sin datos';
        let tooltip = 'Sin datos. Haz un nuevo escaneo en el panel Scan.';
        if (arbitrage && !hasArbitrageData) {
            if (isCommodity) {
                label = 'Sin datos (commodity)';
                tooltip = 'Sin datos. Haz un nuevo escaneo con "Incluir commodities" habilitado (los commodities son regionales y no aplican a Arbitrage Mode).';
            } else {
                label = 'Sin datos (haz un escaneo)';
                tooltip = 'Sin datos. Haz un nuevo escaneo de reinos en el panel Scan.';
            }
        } else if (isCommodity) {
            if (!hasCommodityData) {
                label = 'Sin datos (activa commodities)';
                tooltip = 'Sin datos. Haz un nuevo escaneo con "Incluir commodities" habilitado en el panel Scan.';
            } else {
                label = 'Sin datos';
                tooltip = 'Sin datos en el ultimo escaneo. Haz un nuevo escaneo con "Incluir commodities" habilitado si es necesario.';
            }
        } else if (!hasRealmData) {
            label = 'Sin datos (haz un escaneo)';
            tooltip = 'Sin datos. Haz un nuevo escaneo en el panel Scan.';
        } else {
            label = 'Sin datos';
            tooltip = 'Sin datos en el ultimo escaneo (sin subastas activas o categoria no escaneada).';
        }
        td.appendChild(ce('span', {className: 'no-data-label', title: tooltip}, ct(label)));
    } else {
        const quantity = item.quantity || 0;
        tr.appendChild(td = document.createElement('td'));
        td.className = 'quantity' + (quantity === 0 ? ' q0' : '');
        td.appendChild(ct(quantity.toLocaleString() + (arbitrage ? '%' : '')));
        if (quantity === 0 && item.snapshot > 0) {
            let span = document.createElement('span');
            span.className = 'delta-timestamp';
            span.dataset.timestamp = `${item.snapshot}`;
            td.appendChild(span);
        }
    }

    if (!restrictedName) {
        let itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
        let favSpan = document.createElement('span');
        favSpan.className = 'favorite';
        if (favorites.includes(itemKey)) {
            favSpan.dataset.favorite = '1';
        }
        favSpan.addEventListener('click', Search.toggleFavorite.bind(self, itemKey, favSpan));
        td.appendChild(favSpan);
    }

    //
    // REGION MEDIAN
    //
    if (hasRegionMedian) {
        tr.appendChild(td = document.createElement('td'));
        td.className = 'price median';
        if (item.regionMedian) {
            td.appendChild(restricted ? createRestricted(priceElement(123456)) : priceElement(item.regionMedian));
        }
    }

    return tr;
}

/**
 * Empty the item list. This is done separately from showing the list so we can ensure old results are wiped out
 * while we build a new long list.
 */
function emptyItemList() {
    (qs('.main .welcome') as HTMLElement).style.display = 'none';
    ee(qs('.main .search-result-target') as HTMLElement);
    my.rows = [];
    my.hash = undefined;
    my.hashRealm = undefined;
    Search.setHash();
}

/**
 * Returns a list of items which are deals from the given list of priced items.
 */
async function findDeals(itemsList: Types.PricedItem[]): Promise<Types.PricedItem[]> {
    const region = Realms.getCurrentRegion();
    // Items must be in stock; skip region-wide commodities (Retail), but include per-house commodities in Forever.
    itemsList = itemsList.filter(pricedItem =>
        pricedItem.quantity > 0 && !Auctions.isRegionalCommodity(pricedItem, region)
    );

    let dealsData = await Auctions.getDeals();

    itemsList = itemsList.filter(item => {
        let itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
        if (!dealsData.items[itemKey] || item.price > dealsData.items[itemKey].dealPrice) {
            return false;
        }

        // Normally, the region median is taken from realms which currently have quantity > 0. This region
        // median comes from all realms which ever offered the item, including those with 0 quantity.
        item.regionMedian = dealsData.items[itemKey].regionMedian;

        return true;
    });

    return itemsList;
}

/**
 * Returns the checkbox for the option to use arbitrage mode.
 */
const getArbitrageModeControl = () => qs('.main .search-bar .filter [name="arbitrage-mode"]') as HTMLInputElement;

/**
 * Returns the checkbox for the option to show the region median price.
 */
const getRegionMedianControl = () => qs('.main .search-bar .filter [name="show-region-median"]') as HTMLInputElement;

/**
 * Returns the column we should use for the initial sort, based on the category class.
 */
function getPreferredSort(): {columnPos: SortableColumn, dir: SortDirection} {
    const result: {columnPos: SortableColumn, dir: SortDirection} = {columnPos: Column.Price, dir: SortDirection.Ascending};

    const categoryClass = Categories.getClassId();
    if (categoryClass == null) {
        return result;
    }

    const categorySorts: CategorySorts = Settings.get().categorySort ?? {};
    const storedValue = categorySorts[categoryClass];
    if (storedValue != null) {
        if (storedValue < 0) {
            result.dir = SortDirection.Descending;

            const flippedValue = storedValue * -1;
            if (isSortableColumn(flippedValue)) {
                result.columnPos = flippedValue;
            }
        } else if (isSortableColumn(storedValue)) {
            result.columnPos = storedValue;
        }
    }

    return result;
}

/**
 * Returns whether the given number is a valid locale Column enum value.
 */
function isSortableColumn(value: number): value is SortableColumn {
    return [1, 2, 3, 4, 5].includes(value);
}

/**
 * Sets a data attribute on the event target to indicate that it's being hovered by the mouse.
 */
function onRowEnter(event: MouseEvent) {
    if (event.target) {
        (event.target as HTMLTableRowElement).dataset.hover = '1';
    }
}

/**
 * Removes a data attribute on the event target indicating that it was being hovered by the mouse.
 */
function onRowLeave(event: MouseEvent) {
    if (event.target) {
        delete (event.target as HTMLTableRowElement).dataset.hover;
    }
}

/**
 * Saves the given list of favorites.
 *
 * @param {ItemKeyString[]} favorites
 */
function setFavorites(favorites: Types.ItemKeyString[]) {
    Settings.updateProduct(Realms.getCurrentProduct(), {favorites: favorites.slice()});
    updateFavoritesButton(favorites.length > 0);
}

/**
 * Saves the preferred column and order for the current category class.
 */
function setPreferredSort(columnPos: SortableColumn, dir: SortDirection) {
    const categoryClass = Categories.getClassId();
    if (categoryClass == null) {
        return;
    }

    const categorySorts: CategorySorts = {...(Settings.get().categorySort ?? {})};
    categorySorts[categoryClass] = columnPos * (dir === SortDirection.Ascending ? 1 : -1);
    Settings.update({categorySort: categorySorts});
}

/**
 * Given a pricing-hydrated list of items, show it in the UI.
 */
async function showItemList(itemsList: Types.PricedItem[], includeNeverSeen: boolean, showingDeals: boolean) {
    const paid = isPaid();
    const detailColumn = Categories.getDetailColumn();
    const arbitrage = Search.isArbitrageMode();
    const showOutOfStock = !paid || !arbitrage && (qs('.main .search-bar .filter [name="out-of-stock"]') as HTMLInputElement).checked;
    const vendorFlip = paid && !arbitrage && (qs('.main .search-bar .filter [name="vendor-flip"]') as HTMLInputElement).checked;
    const bonusStat = Categories.getBonusStat();
    const showingRedactedStatsList = !paid && bonusStat != null;

    my.clickForDetailsText = getProductGlobalStrings()[GlobalString.ClickToViewDetails];
    const wowheadDomain = getWowheadDomain();

    let itemKeyAllowList;
    const realmState = arbitrage ? undefined : await Auctions.getRealmState();
    const regionState = arbitrage ? await Auctions.getRegionState() : undefined;
    const hasRealmData = arbitrage ? true : !!realmState?.hasRealmData;
    const hasCommodityData = arbitrage ? false : !!realmState?.hasCommodityData;
    const hasArbitrageData = arbitrage ? Object.keys(regionState?.arbitrage ?? {}).length > 0 : true;
    const currentRealm = Realms.getCurrentRealm();
    const currentRealmName = currentRealm?.name ?? 'este reino';
    const currentRegion = currentRealm?.region ?? Realms.getCurrentRegion();
    const hasRegionalCommodities = Auctions.hasRegionalCommodities(currentRegion);

    if (bonusStat != null && realmState) {
        itemKeyAllowList = realmState.bonusStatItems[bonusStat] || [];
    }

    const parent = qs('.main .search-result-target') as HTMLDivElement;
    const searchResultTargetParent = parent.parentNode as HTMLDivElement;

    let tr: HTMLTableRowElement;
    let td: HTMLTableCellElement;

    const table = ce('table');
    parent.appendChild(table);
    const thead = ce('thead');
    table.appendChild(thead);

    let colSpan = 0;
    let detailColumnOffset = detailColumn ? 1 : 0;
    const hasRegionMedian = itemsList.some(pricedItem => pricedItem.hasOwnProperty('regionMedian'));

    thead.appendChild(tr = ce('tr'));

    tr.appendChild(td = ce('td', {dataset: {colPos: Column.Price, colName: 'price'}}, ct('Price')));
    colSpan++;
    td.addEventListener('click', columnSort.bind(null, td));
    tr.appendChild(td = ce('td', {dataset: {colPos: Column.Name, colName: 'name'}}, ct('Name')));
    colSpan++;
    td.addEventListener('click', columnSort.bind(null, td));
    if (detailColumn) {
        tr.appendChild(td = ce('td', {dataset: {colPos: Column.Detail, colName: 'detail'}}, ct(detailColumn.name)));
        colSpan++;
        td.addEventListener('click', columnSort.bind(null, td));
    }
    tr.appendChild(td = ce(
        'td',
        {dataset: {colPos: 3 + detailColumnOffset, colName: 'quantity'}},
        ct(showingDeals ? '% of Region' :'Available')
    ));
    colSpan++;
    td.addEventListener('click', columnSort.bind(null, td));

    delete searchResultTargetParent.dataset.withMedian;
    if (hasRegionMedian) {
        searchResultTargetParent.dataset.withMedian = '1';
        tr.appendChild(td = ce(
            'td',
            {dataset: {colPos: 4 + detailColumnOffset, colName: 'median'}},
            ct('Region Median'),
        ));
        colSpan++;
        td.addEventListener('click', columnSort.bind(null, td));
    }

    my.rows = [];
    let shownHasMissingCommodity = false;
    const tbody = ce('tbody');
    table.appendChild(tbody);
    for (let itemIndex = 0; itemIndex < itemsList.length; itemIndex++) {
        let item = itemsList[itemIndex];
        if (itemKeyAllowList != null) {
            const itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
            if (!itemKeyAllowList.includes(itemKey)) {
                continue;
            }
        }
        const restricted = !paid && !!(item.bonusSuffix || (item.bonusLevel && item.id !== ITEM_PET_CAGE));
        const isCommodity = item.isCommodity ?? Auctions.isRegionalCommodity(item, currentRegion);
        const noData = !restricted && (!!item.noData || ((item.quantity || 0) === 0 && (item.price || 0) === 0 && (item.snapshot || 0) === 0));
        const missingScanForItem = !showingDeals && noData && (
            arbitrage ? (!hasArbitrageData && includeNeverSeen) : (isCommodity ? !hasCommodityData : !hasRealmData)
        );

        const allowOutOfStock = showOutOfStock || (arbitrage && includeNeverSeen);
        if ((item.quantity || 0) === 0) {
            if (!missingScanForItem) {
                if (!allowOutOfStock) {
                    continue;
                }
                if (!includeNeverSeen && (item.price || 0) === 0 && !showingRedactedStatsList) {
                    continue;
                }
            }
        }
        if (vendorFlip) {
            const vendorPrice = Items.getVendorSellPrice(item);
            if (!vendorPrice || vendorPrice <= item.price) {
                continue;
            }
        }
        if (!arbitrage && isCommodity && !hasCommodityData && noData) {
            shownHasMissingCommodity = true;
        }

        let suffix;
        if (item.bonusSuffix) {
            suffix = Items.getSuffix(item.id, item.bonusSuffix);
        }

        const sortRow: SortRow = [
            createRow.bind(null, item, tbody, detailColumn, vendorFlip, showingDeals, hasRegionMedian, arbitrage, restricted, wowheadDomain, hasRealmData, hasCommodityData, hasArbitrageData),
            0, // Price
            '', // Name
        ];
        my.rows.push(sortRow);

        //
        // PRICE
        //
        sortRow[Column.Price] = restricted ? 0 : (item.price || 0);

        //
        // NAME
        //
        {
            let itemName: string = item.name;
            if (suffix) {
                itemName += ' ' + suffix.name;
            }
            if (item.bonusLevel && item.id !== ITEM_PET_CAGE && !(detailColumn && detailColumn.prop === 'itemLevel')) {
                itemName += ' (' + item.bonusLevel.toString().padStart(4, '0') + ')';
            }
            if (item.craftingQualityId) {
                const craftingQuality = Items.getCraftingQuality(item.craftingQualityId);
                if (craftingQuality) {
                    itemName += ' ' + craftingQuality.tier.toString().padStart(3, '0');
                }
            }
            sortRow[Column.Name] = itemName;
        }

        //
        // DETAIL
        //
        if (detailColumn) {
            let value = item[detailColumn.prop];
            if (detailColumn.prop === 'reqLevel' && value != null && value <= 1) {
                value = 1;
            }
            if (detailColumn.prop === 'itemLevel') {
                if (!paid && !restricted) {
                    value = 0;
                } else {
                    value = item.bonusLevel || item.squishedItemLevel || value;
                }
            }
            if (value == null) {
                value = 0;
            }
            sortRow.push(value);
        }

        //
        // QUANTITY / PERCENTAGE
        //
        if (restricted) {
            sortRow.push(0);
        } else if (showingDeals) {
            sortRow.push(item.price / (item.regionMedian ?? 1));
        } else {
            const quantity = item.quantity || 0;
            if (quantity === 0) {
                sortRow.push(quantity + item.snapshot / 10000000000000);
            } else {
                sortRow.push(quantity);
            }
        }

        //
        // REGION MEDIAN
        //
        if (hasRegionMedian) {
            sortRow.push(restricted ? 0 : (item.regionMedian ?? 0));
        }
    }

    if (my.rows.length === 0) {
        tbody.appendChild(ce('tr', {className: 'message'}, td = ce('td', {colSpan: colSpan})));
        if (!Items.hasCatalogData() && Realms.getCurrentProduct() === Types.Product.Forever) {
            td.appendChild(ct('Faltan los datos del catálogo de WoW Forever (frontend/json/forever/). Copia los archivos generados de Forever y recarga la página.'));
        } else if (showingDeals) {
            td.appendChild(ct('No hay ofertas disponibles: aun no hay datos de subastas escaneados. Haz un nuevo escaneo en Scan. '));
            td.appendChild(createOpenScanButton());
        } else if (arbitrage && !hasArbitrageData) {
            td.appendChild(ct('No hay datos de arbitraje guardados. Haz un nuevo escaneo en Scan para comparar precios entre mercados. '));
            td.appendChild(createOpenScanButton());
        } else if (itemsList.length > 0) {
            const noun = itemsList.length === 1 ? 'ítem del catálogo coincide' : 'ítems del catálogo coinciden';
            const hint = vendorFlip
                ? 'ninguno está listado por debajo de su precio de venta a vendedor'
                : (arbitrage
                    ? 'ninguno tiene datos activos en Modo Arbitraje'
                    : `ninguno tiene subastas activas en este escaneo de ${currentRealmName}`);
            td.appendChild(ct(`${itemsList.length} ${noun} con los filtros, pero ${hint}. `));
            td.appendChild(createOpenScanButton());
        } else {
            td.appendChild(ct('No results found. Double-check your category and filter settings.'));
        }
    } else {
        let bannerText = '';
        if (arbitrage && !hasArbitrageData) {
            bannerText = 'Sin datos de arbitraje guardados (mostrando catalogo de items). Haz un nuevo escaneo en Scan para ver precios.';
        } else if (!arbitrage && currentRealm?.upcoming && !hasRealmData) {
            bannerText = `Sin datos: ${currentRealmName} todavía no ha salido. Cuando Blizzard lo abra podrás escanearlo en Scan.`;
        } else if (!arbitrage && !hasRealmData && !hasCommodityData) {
            bannerText = hasRegionalCommodities
                ? `Sin datos de subastas para ${currentRealmName} (mostrando catalogo del juego). Haz un nuevo escaneo en Scan (con "Incluir commodities" si buscas commodities).`
                : `Sin datos de subastas para ${currentRealmName} (mostrando catalogo del juego). Haz un nuevo escaneo en Scan para descargar subastas y commodities de esta casa.`;
        } else if (!arbitrage && hasRegionalCommodities && !hasCommodityData && shownHasMissingCommodity) {
            bannerText = 'Commodities sin escanear: haz un nuevo escaneo con "Incluir commodities" habilitado para ver precios de materiales apilables.';
        } else if (!arbitrage && !hasRealmData && hasCommodityData) {
            bannerText = `${currentRealmName} no tiene datos escaneados todavia (solo commodities). Haz un nuevo escaneo en Scan para ver items del reino.`;
        }

        if (bannerText) {
            const bannerTd = ce('td', {colSpan: colSpan});
            bannerTd.appendChild(ct(bannerText + ' '));
            bannerTd.appendChild(createOpenScanButton());
            tbody.appendChild(ce('tr', {className: 'message no-data-banner'}, bannerTd));
        } else {
            const td = ce('td', {colSpan: colSpan});
            td.appendChild(ce('img', {src: 'images/line-chart-line.svg'}));
            td.appendChild(ct('Click an entry for more information.'));
            td.appendChild(ce('img', {src: 'images/line-chart-line.svg'}));

            tbody.appendChild(ce('tr', {className: 'message'}, td));
        }
        if (!paid && bonusStat != null) {
            // Note: this second message will always be at the bottom of the list.
            tbody.appendChild(
                ce('tr', {className: 'message'},
                    ce('td', {colSpan: colSpan},
                        ct(my.rows.length.toLocaleString() + ' results found. Become a patron to unlock their info!')
                    )));
        } else if (my.rows.length > MAX_RESULTS_SHOWN) {
            // Note: this second message will always be at the bottom of the list.
            tbody.appendChild(ce('tr', {className: 'message'}, ce('td', {colSpan: colSpan}, ct(
                my.rows.length.toLocaleString() + ' results found. Showing the first ' + MAX_RESULTS_SHOWN.toLocaleString() + '.',
            ))));
        }

        {
            const prefSort = getPreferredSort();
            const sortTd =
                (thead.querySelector(`td[data-col-pos="${prefSort.columnPos}"]`) ||
                thead.querySelector(`td[data-col-pos="${Column.Price}"]`)) as HTMLTableCellElement;

            // Will flip when we call the next sort.
            sortTd.dataset.sort = prefSort.dir === SortDirection.Descending ?
                SortDirection.Ascending :
                SortDirection.Descending;
            sortTd.dispatchEvent(new MouseEvent('click'));
        }
    }

    parent.scrollTop = 0;
}

/**
 * Enable/disable the favorites button in the search bar.
 */
function updateFavoritesButton(isEnabled: boolean) {
    if (isEnabled) {
        SEARCH_FAVORITES_BUTTON.dataset.enabled = '1';
        delete SEARCH_FAVORITES_BUTTON.dataset.simpleTooltip;
    } else {
        delete SEARCH_FAVORITES_BUTTON.dataset.enabled;
        SEARCH_FAVORITES_BUTTON.dataset.simpleTooltip = SEARCH_FAVORITES_BUTTON.dataset.defaultTooltip;
    }
}
