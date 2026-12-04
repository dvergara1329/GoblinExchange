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
import {COPPER_GOLD, COPPER_SILVER, ITEM_PET_CAGE} from "./constants";

import {isPaid, showBenefitsText} from "./Account";
import Auctions from "./Auctions";
import Categories, {DetailColumn} from "./Categories";
import Detail from "./Detail";
import Hash from "./Hash";
import * as Items from "./Items";
import {getWowheadDomain, getProductGlobalStrings, GlobalString} from "./Locales";
import Realms from "./Realms";
import ScanState from "./ScanState";
import Settings, {
    FlipHouseSide,
    ResolvedDealsFilterSettings,
    ResolvedNeutralFlipSettings,
    getDefaultDealsSettings,
    getDefaultNeutralFlipSettings,
    resolveNeutralFlipSettings,
} from "./Settings";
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

type SortableColumn = 1|2|3|4|5|6|7;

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

type DealsSection = {
    key: string;
    name: string;
    isFavorites?: boolean;
    rows: SortRow[];
    headerTr?: HTMLTableRowElement;
};

type DealsSearchMeta = {
    totalIndexed: number;
    staleFloorGold: number | null;
};

type NeutralFlipSearchMeta = {
    ruleset: string;
    rulesetLabel: string;
    buyRealm: Types.Realm;
    sellRealm: Types.Realm;
    buyHasData: boolean;
    sellHasData: boolean;
    buySnapshot: Types.Timestamp;
    sellSnapshot: Types.Timestamp;
    cutPct: number;
    usePersonalList: boolean;
    personalCount: number;
    combinedWithDeals: boolean;
    categoryScoped: boolean;
    candidateCount: number;
};

type ModuleVars = {
    clickForDetailsText: string,
    hash: string|undefined,
    hashRealm: Types.Realm|undefined,
    lastSearch: {favoritesOnly: boolean, dealsOnly: boolean}|undefined,
    rows: SortRow[],
    dealsSections: DealsSection[]|undefined,
    dealsMeta: DealsSearchMeta|undefined,
    dealsFlat: boolean,
    neutralFlipMeta: NeutralFlipSearchMeta|undefined,
}
const my: ModuleVars = {
    clickForDetailsText: '',
    hash: undefined,
    hashRealm: undefined,
    lastSearch: undefined,
    rows: [],
    dealsSections: undefined,
    dealsMeta: undefined,
    dealsFlat: false,
    neutralFlipMeta: undefined,
};

let restoringFilters = false;
let dealsPanelOpen = false;
let neutralFlipPanelOpen = false;
let activeSearchSeq = 0;
let autoDealsTimer: number | undefined;
let lastFlipBuySide: FlipHouseSide = 'alliance';
let lastFlipSellSide: FlipHouseSide = 'neutral';
let cachedPersonalFlipItems: string[] = [];

const RULESET_LABELS: Record<string, string> = {
    pve: 'PvE',
    pvp: 'PvP',
    rp: 'RP',
    rppvp: 'RP PvP',
};

const SIDE_LABELS: Record<FlipHouseSide, string> = {
    alliance: 'Alianza',
    horde: 'Horda',
    neutral: 'Blackwater (Neutral)',
};

function cancelAutoDealsSearch() {
    if (autoDealsTimer !== undefined) {
        window.clearTimeout(autoDealsTimer);
        autoDealsTimer = undefined;
    }
}

function isNeutralFlipAvailable(): boolean {
    return Realms.getCurrentProduct() === Types.Product.Forever;
}

function getNeutralFlipToggle(): HTMLInputElement | null {
    return qs('.main .search-bar .neutral-flip-panel input[name="nf-enabled"]') as HTMLInputElement | null;
}

function getResolvedNeutralFlipSettings(product: Types.Product): ResolvedNeutralFlipSettings {
    return resolveNeutralFlipSettings(Settings.getProduct(product).neutralFlip);
}

function getCurrentForeverRuleset(): string {
    const cur = Realms.getCurrentRealm();
    if (cur && cur.product === Types.Product.Forever && cur.ruleset && !cur.upcoming) {
        return cur.ruleset;
    }
    const connected = Realms.getRegionConnectedRealms('usf');
    const firstActive = connected.find(cr => !cr.canonical.upcoming && cr.canonical.ruleset);
    return firstActive?.canonical.ruleset ?? 'pve';
}

function resolveNeutralFlipHouses(cfg: ResolvedNeutralFlipSettings): {
    ruleset: string;
    rulesetLabel: string;
    buyRealm: Types.Realm | undefined;
    sellRealm: Types.Realm | undefined;
} {
    const ruleset = getCurrentForeverRuleset();
    return {
        ruleset,
        rulesetLabel: RULESET_LABELS[ruleset] ?? ruleset.toUpperCase(),
        buyRealm: Realms.getForeverHouseForRuleset(ruleset, cfg.buySide),
        sellRealm: Realms.getForeverHouseForRuleset(ruleset, cfg.sellSide),
    };
}

function parsePersonalFlipTokens(raw: string): string[] {
    const tokens = raw.split(/[\r\n,;]+/);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const part of tokens) {
        let s = part.trim();
        if (!s) continue;
        // Strip optional CSV surrounding quotes
        if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
            s = s.slice(1, -1).trim();
        }
        if (!s) continue;
        // Extract item ID from WoW/Wowhead snippets like "item=13444" or "i:13444"
        const idMatch = /^(?:item=|i:|#)(\d+)$/i.exec(s);
        if (idMatch) {
            s = idMatch[1];
        }
        // Strip bracketed WoW item links like [Black Lotus]
        if (s.startsWith('[') && s.endsWith(']') && s.length > 2) {
            s = s.slice(1, -1).trim();
        }
        if (!s) continue;
        const key = s.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
    }
    return out;
}

function matchesPersonalFlipEntry(item: Types.Item, entries: string[]): boolean {
    if (entries.length === 0) {
        return false;
    }
    const itemIdStr = String(item.id);
    const nameLower = item.name.toLowerCase();
    for (const entry of entries) {
        if (/^\d+$/.test(entry)) {
            if (itemIdStr === entry) {
                return true;
            }
        } else if (nameLower.includes(entry.toLowerCase())) {
            return true;
        }
    }
    return false;
}

function formatFlipMarginPct(marginPct: number): string {
    if (!Number.isFinite(marginPct)) {
        return '';
    }
    const rounded = Math.round(marginPct);
    if (rounded > 999) {
        return '>999%';
    }
    if (rounded < -999) {
        return '<-999%';
    }
    if (marginPct > 0 && rounded === 0) {
        return '<1%';
    }
    if (marginPct < 0 && rounded === 0) {
        return '>-1%';
    }
    return `${rounded >= 0 ? '+' : ''}${rounded}%`;
}

function syncNeutralFlipVisual(active: boolean) {
    const available = isNeutralFlipAvailable();
    const effectiveActive = available && active;
    const toggle = getNeutralFlipToggle();
    if (toggle && toggle.checked !== effectiveActive) {
        toggle.checked = effectiveActive;
    }
    const btn = qs('.main .search-bar .neutral-flip') as HTMLElement | null;
    if (btn) {
        if (!available) {
            delete btn.dataset.active;
            btn.dataset.unavailable = '1';
            btn.dataset.simpleTooltip = 'Flip Neutral: solo disponible en WoW Forever (Retail tiene una sola AH unificada)';
        } else {
            delete btn.dataset.unavailable;
            if (effectiveActive) {
                const cfg = readNeutralFlipFiltersFromUI();
                btn.dataset.active = '1';
                btn.dataset.simpleTooltip = `Flip Neutral: ACTIVO (${SIDE_LABELS[cfg.buySide]} → ${SIDE_LABELS[cfg.sellSide]})`;
            } else {
                delete btn.dataset.active;
                btn.dataset.simpleTooltip = 'Flip Neutral: inactivo (clic para configurar)';
            }
        }
    }
    const bar = qs('.main .search-bar') as HTMLElement | null;
    if (bar) {
        if (effectiveActive) {
            bar.dataset.neutralFlipMode = '1';
        } else {
            delete bar.dataset.neutralFlipMode;
        }
    }
    const stateLabel = qs('.main .search-bar .neutral-flip-panel .nf-mode-state') as HTMLElement | null;
    if (stateLabel) {
        stateLabel.textContent = effectiveActive ? 'Activo' : 'Inactivo';
        stateLabel.dataset.active = effectiveActive ? '1' : '0';
    }
}

function renderPersonalFlipListUI() {
    const countEl = qs('.main .search-bar .neutral-flip-panel .nf-personal-count') as HTMLElement | null;
    const listEl = qs('.main .search-bar .neutral-flip-panel .nf-personal-list') as HTMLElement | null;
    if (countEl) {
        countEl.textContent = `${cachedPersonalFlipItems.length} ${cachedPersonalFlipItems.length === 1 ? 'ítem' : 'ítems'}`;
    }
    if (!listEl) {
        return;
    }
    ee(listEl);
    if (cachedPersonalFlipItems.length === 0) {
        listEl.appendChild(ce('div', {className: 'nf-personal-empty'}, ct('Sin ítems guardados. Pega IDs o nombres arriba o importa un .txt/.csv.')));
        return;
    }
    for (const entry of cachedPersonalFlipItems) {
        let label = entry;
        if (/^\d+$/.test(entry)) {
            const resolved = Items.getItemByKey({itemId: parseInt(entry, 10), itemLevel: 0, itemSuffix: 0});
            if (resolved?.name) {
                label = `${resolved.name} (#${entry})`;
            } else {
                label = `#${entry}`;
            }
        }
        const removeBtn = ce('button', {
            type: 'button',
            className: 'nf-chip-remove',
            title: `Quitar ${label}`,
        }, ct('×'));
        removeBtn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            cachedPersonalFlipItems = cachedPersonalFlipItems.filter(v => v.toLowerCase() !== entry.toLowerCase());
            renderPersonalFlipListUI();
            if (!restoringFilters && !Settings.isApplyingHash()) {
                persistNeutralFlipFromUI(true);
            }
        });
        const chip = ce('span', {className: 'nf-chip'});
        chip.appendChild(ce('span', {className: 'nf-chip-label', title: label}, ct(label)));
        chip.appendChild(removeBtn);
        listEl.appendChild(chip);
    }
}

function refreshNeutralFlipPanelContext() {
    const retailNotice = qs('.main .search-bar .neutral-flip-panel .nf-retail-notice') as HTMLElement | null;
    const controls = qs('.main .search-bar .neutral-flip-panel .nf-controls') as HTMLElement | null;
    const available = isNeutralFlipAvailable();
    if (retailNotice) {
        retailNotice.style.display = available ? 'none' : '';
        const switchBtn = retailNotice.querySelector('.nf-switch-forever') as HTMLButtonElement | null;
        if (switchBtn) {
            const foreverOpt = qs('.main .search-bar select.product-select option[value="forever"]') as HTMLOptionElement | null;
            switchBtn.style.display = foreverOpt && !foreverOpt.disabled ? '' : 'none';
        }
    }
    if (controls) {
        controls.style.display = available ? '' : 'none';
    }
    if (!available) {
        syncNeutralFlipVisual(false);
        return;
    }

    const cfg = readNeutralFlipFiltersFromUI();
    const {rulesetLabel, buyRealm, sellRealm} = resolveNeutralFlipHouses(cfg);
    const cutPct = cfg.sellSide === 'neutral' ? cfg.neutralCutPct : cfg.normalCutPct;

    const cutNote = qs('.main .search-bar .neutral-flip-panel .nf-cut-note') as HTMLElement | null;
    if (cutNote) {
        cutNote.textContent = `Corte aplicado al vender en ${SIDE_LABELS[cfg.sellSide]}: ${cutPct}%`;
    }

    const statusEl = qs('.main .search-bar .neutral-flip-panel .nf-route-status') as HTMLElement | null;
    const scanBothBtn = qs('.main .search-bar .neutral-flip-panel .nf-scan-both-btn') as HTMLButtonElement | null;
    if (statusEl) {
        const lastStatus = ScanState.getLast('usf');
        const covRealms = lastStatus?.coverage?.realms ?? {};
        const buyScanned = !!(buyRealm && covRealms[String(buyRealm.connectedId)]);
        const sellScanned = !!(sellRealm && covRealms[String(sellRealm.connectedId)]);
        const buyName = buyRealm ? `${rulesetLabel} ${SIDE_LABELS[cfg.buySide]}` : SIDE_LABELS[cfg.buySide];
        const sellName = sellRealm ? `${rulesetLabel} ${SIDE_LABELS[cfg.sellSide]}` : SIDE_LABELS[cfg.sellSide];
        if (!buyRealm || !sellRealm) {
            statusEl.textContent = `Ruleset ${rulesetLabel}: casas no disponibles.`;
            statusEl.dataset.warn = '1';
            if (scanBothBtn) scanBothBtn.style.display = 'none';
        } else if (lastStatus && (!buyScanned || !sellScanned)) {
            const missing: string[] = [];
            if (!buyScanned) missing.push(SIDE_LABELS[cfg.buySide]);
            if (!sellScanned) missing.push(SIDE_LABELS[cfg.sellSide]);
            statusEl.textContent = `${buyName} → ${sellName} · Falta escaneo en: ${missing.join(' y ')}`;
            statusEl.dataset.warn = '1';
            if (scanBothBtn) scanBothBtn.style.display = '';
        } else {
            statusEl.textContent = `Ruleset ${rulesetLabel}: ${SIDE_LABELS[cfg.buySide]} → ${SIDE_LABELS[cfg.sellSide]}`;
            delete statusEl.dataset.warn;
            if (scanBothBtn) scanBothBtn.style.display = lastStatus ? 'none' : '';
        }
    }
    syncNeutralFlipVisual(cfg.enabled);
}

function readNeutralFlipFiltersFromUI(): ResolvedNeutralFlipSettings {
    const def = getDefaultNeutralFlipSettings();
    const panel = qs('.main .search-bar .neutral-flip-panel');
    const enabledEl = panel?.querySelector('input[name="nf-enabled"]') as HTMLInputElement | null;
    const buyEl = panel?.querySelector('select[name="nf-buy-side"]') as HTMLSelectElement | null;
    const sellEl = panel?.querySelector('select[name="nf-sell-side"]') as HTMLSelectElement | null;
    const normalCutEl = panel?.querySelector('input[name="nf-normal-cut"]') as HTMLInputElement | null;
    const neutralCutEl = panel?.querySelector('input[name="nf-neutral-cut"]') as HTMLInputElement | null;
    const minProfitEl = panel?.querySelector('input[name="nf-min-profit"]') as HTMLInputElement | null;
    const minMarginEl = panel?.querySelector('input[name="nf-min-margin"]') as HTMLInputElement | null;
    const levelMinEl = panel?.querySelector('input[name="nf-level-min"]') as HTMLInputElement | null;
    const levelMaxEl = panel?.querySelector('input[name="nf-level-max"]') as HTMLInputElement | null;
    const medianMinEl = panel?.querySelector('input[name="nf-median-min"]') as HTMLInputElement | null;
    const medianMaxEl = panel?.querySelector('input[name="nf-median-max"]') as HTMLInputElement | null;
    const rarityFromEl = panel?.querySelector('select[name="nf-rarity-from"]') as HTMLSelectElement | null;
    const rarityToEl = panel?.querySelector('select[name="nf-rarity-to"]') as HTMLSelectElement | null;
    const includeFavEl = panel?.querySelector('input[name="nf-include-favorites"]') as HTMLInputElement | null;
    const usePersonalEl = panel?.querySelector('input[name="nf-use-personal"]') as HTMLInputElement | null;

    const buySide = (buyEl?.value as FlipHouseSide) || def.buySide;
    let sellSide = (sellEl?.value as FlipHouseSide) || def.sellSide;
    if (sellSide === buySide) {
        sellSide = buySide === 'neutral' ? 'alliance' : 'neutral';
    }
    const normalCutNum = parseFloat(normalCutEl?.value ?? '');
    const neutralCutNum = parseFloat(neutralCutEl?.value ?? '');
    const fromNum = rarityFromEl ? parseInt(rarityFromEl.value, 10) : def.rarityFrom;
    const toNum = rarityToEl ? parseInt(rarityToEl.value, 10) : def.rarityTo;
    const safeFrom = Number.isFinite(fromNum) ? Math.min(5, Math.max(0, fromNum)) : def.rarityFrom;
    const safeTo = Number.isFinite(toNum) ? Math.min(5, Math.max(safeFrom, toNum)) : Math.max(safeFrom, def.rarityTo);

    return {
        enabled: !!enabledEl?.checked,
        buySide,
        sellSide,
        normalCutPct: Number.isFinite(normalCutNum) ? Math.max(0, Math.min(50, Math.round(normalCutNum * 100) / 100)) : def.normalCutPct,
        neutralCutPct: Number.isFinite(neutralCutNum) ? Math.max(0, Math.min(50, Math.round(neutralCutNum * 100) / 100)) : def.neutralCutPct,
        minProfitGold: minProfitEl ? minProfitEl.value.trim() : def.minProfitGold,
        minMarginPct: minMarginEl ? minMarginEl.value.trim() : def.minMarginPct,
        levelMin: levelMinEl ? levelMinEl.value.trim() : def.levelMin,
        levelMax: levelMaxEl ? levelMaxEl.value.trim() : def.levelMax,
        medianMin: medianMinEl ? medianMinEl.value.trim() : def.medianMin,
        medianMax: medianMaxEl ? medianMaxEl.value.trim() : def.medianMax,
        rarityFrom: safeFrom,
        rarityTo: safeTo,
        usePersonalList: !!usePersonalEl?.checked,
        personalItems: cachedPersonalFlipItems.slice(),
        includeFavorites: !!includeFavEl?.checked,
    };
}

function applyNeutralFlipFiltersFromSettings(product: Types.Product) {
    const cfg = getResolvedNeutralFlipSettings(product);
    const panel = qs('.main .search-bar .neutral-flip-panel');
    if (!panel) {
        return;
    }
    const enabledEl = panel.querySelector('input[name="nf-enabled"]') as HTMLInputElement | null;
    const buyEl = panel.querySelector('select[name="nf-buy-side"]') as HTMLSelectElement | null;
    const sellEl = panel.querySelector('select[name="nf-sell-side"]') as HTMLSelectElement | null;
    const normalCutEl = panel.querySelector('input[name="nf-normal-cut"]') as HTMLInputElement | null;
    const neutralCutEl = panel.querySelector('input[name="nf-neutral-cut"]') as HTMLInputElement | null;
    const minProfitEl = panel.querySelector('input[name="nf-min-profit"]') as HTMLInputElement | null;
    const minMarginEl = panel.querySelector('input[name="nf-min-margin"]') as HTMLInputElement | null;
    const levelMinEl = panel.querySelector('input[name="nf-level-min"]') as HTMLInputElement | null;
    const levelMaxEl = panel.querySelector('input[name="nf-level-max"]') as HTMLInputElement | null;
    const medianMinEl = panel.querySelector('input[name="nf-median-min"]') as HTMLInputElement | null;
    const medianMaxEl = panel.querySelector('input[name="nf-median-max"]') as HTMLInputElement | null;
    const rarityFromEl = panel.querySelector('select[name="nf-rarity-from"]') as HTMLSelectElement | null;
    const rarityToEl = panel.querySelector('select[name="nf-rarity-to"]') as HTMLSelectElement | null;
    const includeFavEl = panel.querySelector('input[name="nf-include-favorites"]') as HTMLInputElement | null;
    const usePersonalEl = panel.querySelector('input[name="nf-use-personal"]') as HTMLInputElement | null;

    if (enabledEl) enabledEl.checked = product === Types.Product.Forever && cfg.enabled;
    if (buyEl) selectOptionByValue(buyEl, cfg.buySide);
    if (sellEl) selectOptionByValue(sellEl, cfg.sellSide);
    lastFlipBuySide = cfg.buySide;
    lastFlipSellSide = cfg.sellSide;
    if (normalCutEl) normalCutEl.value = String(cfg.normalCutPct);
    if (neutralCutEl) neutralCutEl.value = String(cfg.neutralCutPct);
    if (minProfitEl) minProfitEl.value = cfg.minProfitGold;
    if (minMarginEl) minMarginEl.value = cfg.minMarginPct;
    if (levelMinEl) levelMinEl.value = cfg.levelMin;
    if (levelMaxEl) levelMaxEl.value = cfg.levelMax;
    if (medianMinEl) medianMinEl.value = cfg.medianMin;
    if (medianMaxEl) medianMaxEl.value = cfg.medianMax;
    if (rarityFromEl) {
        selectOptionByValue(rarityFromEl, String(cfg.rarityFrom));
        syncRaritySelectClass(rarityFromEl);
    }
    if (rarityToEl) {
        selectOptionByValue(rarityToEl, String(cfg.rarityTo));
        syncRaritySelectClass(rarityToEl);
    }
    if (includeFavEl) includeFavEl.checked = cfg.includeFavorites;
    if (usePersonalEl) usePersonalEl.checked = cfg.usePersonalList;
    cachedPersonalFlipItems = cfg.personalItems.slice();

    renderPersonalFlipListUI();
    refreshNeutralFlipPanelContext();
}

function persistNeutralFlipFromUI(rerunIfActive = false) {
    if (restoringFilters || Settings.isApplyingHash() || !isNeutralFlipAvailable()) {
        return;
    }
    const prod = Realms.getCurrentProduct();
    const cfg = readNeutralFlipFiltersFromUI();
    Settings.updateProduct(prod, {neutralFlip: cfg});
    refreshNeutralFlipPanelContext();
    if (rerunIfActive) {
        triggerAutoDealsSearch(0);
    }
}

function setNeutralFlipPanelOpen(open: boolean) {
    const panel = qs('.main .search-bar .neutral-flip-panel') as HTMLDivElement | null;
    const btn = qs('.main .search-bar .neutral-flip') as HTMLElement | null;
    if (!panel || !btn) {
        return;
    }
    neutralFlipPanelOpen = open;
    panel.style.display = open ? '' : 'none';
    if (open) {
        btn.dataset.open = '1';
        refreshNeutralFlipPanelContext();
        renderPersonalFlipListUI();
        if (isNeutralFlipAvailable()) {
            ScanState.getStatus('usf').then(() => {
                if (neutralFlipPanelOpen) {
                    refreshNeutralFlipPanelContext();
                }
            }).catch(() => {});
        }
        setDealsPanelOpen(false);
        try {
            (window as any).WH?.Tooltips?.hide?.();
        } catch {
            // Ignore if Wowhead tooltips are unavailable.
        }
        document.dispatchEvent(new CustomEvent('undermine:close-scan'));
    } else {
        delete btn.dataset.open;
    }
}

async function startScanForBothFlipHouses(buyRealm: Types.Realm, sellRealm: Types.Realm) {
    const ids = Array.from(new Set([buyRealm.connectedId, sellRealm.connectedId]));
    const s = Settings.get();
    const ps = Settings.getProduct(Types.Product.Forever);
    try {
        await ScanState.start(
            'usf',
            ids,
            false,
            s.scanConcurrency,
            !!s.scanHistory,
            ps.scanCategories ?? 'all',
            false,
        );
        setNeutralFlipPanelOpen(false);
        document.dispatchEvent(new CustomEvent('undermine:open-scan'));
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        alert(`No se pudo iniciar el escaneo de ambas casas: ${msg}`);
    }
}

function getDealsModeInput(): HTMLInputElement | null {
    return qs('.main .search-bar .deals-panel input[name="deals-mode"]') as HTMLInputElement | null;
}

function syncDealsModeVisual(active: boolean) {
    const toggle = getDealsModeInput();
    if (toggle && toggle.checked !== active) {
        toggle.checked = active;
    }
    const btn = qs('.main .search-bar .deals') as HTMLElement | null;
    if (btn) {
        if (active) {
            btn.dataset.active = '1';
            btn.dataset.simpleTooltip = 'Modo Deals: ACTIVO (clic para configurar)';
        } else {
            delete btn.dataset.active;
            btn.dataset.simpleTooltip = 'Modo Deals: inactivo (clic para configurar)';
        }
    }
    const bar = qs('.main .search-bar') as HTMLElement | null;
    if (bar) {
        if (active) {
            bar.dataset.dealsMode = '1';
        } else {
            delete bar.dataset.dealsMode;
        }
    }
    const stateLabel = qs('.main .search-bar .deals-panel .deals-mode-state') as HTMLElement | null;
    if (stateLabel) {
        stateLabel.textContent = active ? 'Activo' : 'Inactivo';
        stateLabel.dataset.active = active ? '1' : '0';
    }
}

function triggerAutoDealsSearch(delayMs = 0) {
    const isAutoActive = Search.isDealsMode() || Search.isNeutralFlipMode();
    if (!isAutoActive || restoringFilters || Settings.isApplyingHash() || !Realms.getCurrentRealm()) {
        return;
    }
    cancelAutoDealsSearch();
    if (delayMs <= 0) {
        void Search.perform(false, Search.isDealsMode());
        return;
    }
    autoDealsTimer = window.setTimeout(() => {
        autoDealsTimer = undefined;
        if ((Search.isDealsMode() || Search.isNeutralFlipMode()) && !restoringFilters && !Settings.isApplyingHash() && Realms.getCurrentRealm()) {
            void Search.perform(false, Search.isDealsMode());
        }
    }, delayMs);
}

function syncVendorProfitFilterState() {
    const arbitrage = getArbitrageModeControl()?.checked ?? false;
    const vendorFlip = (qs('.main .search-bar .filter [name="vendor-flip"]') as HTMLInputElement | null)?.checked ?? false;
    const disabled = arbitrage || !vendorFlip;
    const container = qs('.main .search-bar .filter .vendor-profit-filter') as HTMLElement | null;
    if (container) {
        container.classList.toggle('disabled', disabled);
        const input = container.querySelector('input[name="vendor-profit-min"]') as HTMLInputElement | null;
        if (input) {
            input.disabled = disabled;
        }
    }
}

function syncArbitrageDisabledState(checked: boolean) {
    qsa('.main .search-bar .filter .arbitrage-mode-ignored').forEach(label => {
        label.classList.toggle('disabled', checked);
        const input = label.querySelector('input');
        if (input) {
            input.disabled = checked;
        }
    });
    syncVendorProfitFilterState();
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
        syncVendorProfitFilterState();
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
        const vendorProfitMin = qs('.main .search-bar .filter input[name="vendor-profit-min"]') as HTMLInputElement | null;
        if (vendorProfitMin) {
            vendorProfitMin.value = ps.vendorProfitMin ?? '';
        }
        syncVendorProfitFilterState();
        applyDealsFiltersFromSettings(product);
        applyNeutralFlipFiltersFromSettings(product);
    } finally {
        restoringFilters = false;
    }
}

function parseOptionalNonNegativeInt(raw: string | undefined): number | undefined {
    const trimmed = (raw ?? '').trim();
    if (!/^\d+$/.test(trimmed)) {
        return undefined;
    }
    const parsed = parseInt(trimmed, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseOptionalNonNegativeGoldToCopper(raw: string | undefined): number | undefined {
    const trimmed = (raw ?? '').trim().replace(',', '.');
    if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
        return undefined;
    }
    const parsed = parseFloat(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return undefined;
    }
    return Math.round(parsed * COPPER_GOLD);
}

function formatMoneyPlain(coppers: Types.Money): string {
    const rounded = Math.round(Math.abs(coppers));
    const gold = Math.floor(rounded / COPPER_GOLD);
    const silver = Math.floor(rounded / COPPER_SILVER) % COPPER_SILVER;
    const copper = rounded % COPPER_SILVER;
    const parts: string[] = [];
    if (gold > 0) parts.push(`${gold.toLocaleString()}g`);
    if (gold > 0 || silver > 0) parts.push(`${silver}s`);
    parts.push(`${copper}c`);
    return parts.join(' ');
}

function formatMoneyCompact(coppers: Types.Money): string {
    const rounded = Math.round(Math.abs(coppers));
    const gold = Math.floor(rounded / COPPER_GOLD);
    const silver = Math.floor(rounded / COPPER_SILVER) % COPPER_SILVER;
    const copper = rounded % COPPER_SILVER;
    const parts: string[] = [];
    if (gold > 0) parts.push(`${gold.toLocaleString()}g`);
    if (silver > 0 || (gold > 0 && copper > 0)) parts.push(`${silver}s`);
    if (copper > 0 || (gold === 0 && silver === 0)) parts.push(`${copper}c`);
    return parts.join(' ');
}

function tierPriceElement(coppers: Types.Money): HTMLSpanElement {
    const rounded = Math.round(Math.abs(coppers));
    const gold = Math.floor(rounded / COPPER_GOLD);
    const silver = Math.floor(rounded / COPPER_SILVER) % COPPER_SILVER;
    const copper = rounded % COPPER_SILVER;

    const wrap = ce('span', {className: 'tier-price'}) as HTMLSpanElement;
    wrap.setAttribute('aria-label', formatMoneyCompact(rounded));
    if (gold > 0) {
        wrap.appendChild(ce('span', {className: 'gold'}, ct(gold.toLocaleString())));
    }
    if (silver > 0 || (gold > 0 && copper > 0)) {
        wrap.appendChild(ce('span', {className: 'silver'}, ct(`${silver}`)));
    }
    if (copper > 0 || (gold === 0 && silver === 0)) {
        wrap.appendChild(ce('span', {className: 'copper'}, ct(`${copper}`)));
    }
    return wrap;
}

const COPY_TOAST_DURATION_MS = 1600;
let copyToastEl: HTMLDivElement | null = null;
let copyToastTimer: number | undefined;

async function writeTextToClipboard(text: string): Promise<boolean> {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall back to execCommand for non-secure origins (e.g. http://localhost or LAN).
        }
    }

    try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        textarea.style.top = '0';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.focus({preventScroll: true});
        textarea.select();
        textarea.setSelectionRange(0, text.length);
        const copied = document.execCommand('copy');
        textarea.remove();
        return !!copied;
    } catch {
        return false;
    }
}

function showCopyToast(name: string, clientX?: number, clientY?: number, row?: HTMLTableRowElement | null) {
    if (!copyToastEl) {
        copyToastEl = ce('div', {
            id: 'copy-name-toast',
            className: 'copy-name-toast',
        }) as HTMLDivElement;
        copyToastEl.setAttribute('role', 'status');
        copyToastEl.setAttribute('aria-live', 'polite');
        document.body.appendChild(copyToastEl);
    }

    window.clearTimeout(copyToastTimer);
    ee(copyToastEl);
    copyToastEl.appendChild(ce('span', {className: 'copy-toast-dot'}));
    copyToastEl.appendChild(ct(`Copiado: ${name}`));

    copyToastEl.classList.remove('visible');
    // Force reflow so rapid consecutive right-clicks restart the entrance transition cleanly.
    void copyToastEl.offsetWidth;
    copyToastEl.classList.add('visible');

    const margin = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tipRect = copyToastEl.getBoundingClientRect();

    let left: number;
    let top: number;
    if (typeof clientX === 'number' && typeof clientY === 'number' && (clientX > 0 || clientY > 0)) {
        left = clientX + 12;
        top = clientY - tipRect.height - 10;
        if (top < margin) {
            top = clientY + 14;
        }
    } else if (row) {
        const rect = row.getBoundingClientRect();
        left = rect.left + Math.min(rect.width * 0.35, 160);
        top = rect.top - tipRect.height - 8;
        if (top < margin) {
            top = rect.bottom + 8;
        }
    } else {
        left = Math.round((vw - tipRect.width) / 2);
        top = 24;
    }

    if (left + tipRect.width > vw - margin) {
        left = vw - tipRect.width - margin;
    }
    if (left < margin) {
        left = margin;
    }
    if (top + tipRect.height > vh - margin) {
        top = vh - tipRect.height - margin;
    }
    if (top < margin) {
        top = margin;
    }

    copyToastEl.style.left = `${Math.round(left)}px`;
    copyToastEl.style.top = `${Math.round(top)}px`;

    copyToastTimer = window.setTimeout(() => {
        copyToastEl?.classList.remove('visible');
        copyToastTimer = undefined;
    }, COPY_TOAST_DURATION_MS);
}

async function copyItemNameWithToast(
    name: string,
    clientX?: number,
    clientY?: number,
    row?: HTMLTableRowElement | null,
) {
    const ok = await writeTextToClipboard(name);
    if (!ok) {
        return;
    }
    if (row) {
        row.classList.remove('row-copied');
        void row.offsetWidth;
        row.classList.add('row-copied');
        window.setTimeout(() => row.classList.remove('row-copied'), 450);
    }
    showCopyToast(name, clientX, clientY, row);
}

const MAX_DISPLAY_TIERS = 6;
let tiersTooltipEl: HTMLDivElement | null = null;
let tiersHoverSeq = 0;
let tiersTooltipListenersBound = false;

function ensureTiersTooltipEl(): HTMLDivElement {
    if (!tiersTooltipEl) {
        tiersTooltipEl = ce('div', {
            id: 'available-tiers-tooltip',
            className: 'available-tiers-tooltip',
        }) as HTMLDivElement;
        tiersTooltipEl.setAttribute('role', 'tooltip');
        document.body.appendChild(tiersTooltipEl);
    }
    if (!tiersTooltipListenersBound) {
        tiersTooltipListenersBound = true;
        window.addEventListener('scroll', hideTiersTooltip, true);
        window.addEventListener('resize', hideTiersTooltip);
        window.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                hideTiersTooltip();
            }
        });
    }
    return tiersTooltipEl;
}

function hideTiersTooltip() {
    tiersHoverSeq++;
    if (tiersTooltipEl) {
        tiersTooltipEl.classList.remove('visible');
    }
}

function positionTiersTooltip(anchor: HTMLElement) {
    if (!tiersTooltipEl || !tiersTooltipEl.classList.contains('visible')) {
        return;
    }
    const rect = anchor.getBoundingClientRect();
    const tipRect = tiersTooltipEl.getBoundingClientRect();
    const margin = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Prefer placing to the left of the Available column so it doesn't obscure the right side or get clipped.
    let left = rect.left - tipRect.width - 12;
    if (left < margin) {
        left = rect.right + 12;
    }
    if (left + tipRect.width > vw - margin) {
        left = Math.max(margin, vw - tipRect.width - margin);
    }

    let top = rect.top - 6;
    if (top + tipRect.height > vh - margin) {
        top = vh - tipRect.height - margin;
    }
    if (top < margin) {
        top = margin;
    }

    tiersTooltipEl.style.left = `${Math.round(left)}px`;
    tiersTooltipEl.style.top = `${Math.round(top)}px`;
}

function buildTiersSummaryElement(itemName: string, tiers: Types.ItemPriceTier[], hasMore: boolean): HTMLDivElement {
    const summary = ce('div', {className: 'tiers-summary'}) as HTMLDivElement;
    const shown = tiers.slice(0, 3);
    for (let idx = 0; idx < shown.length; idx++) {
        const [price, qty] = shown[idx];
        if (idx > 0) {
            summary.appendChild(ct(', '));
        }
        const prefix = idx === 0
            ? `${qty.toLocaleString()} ${itemName} a `
            : `${qty.toLocaleString()} a `;
        summary.appendChild(ct(prefix));
        summary.appendChild(tierPriceElement(price));
    }
    if (tiers.length > shown.length || hasMore) {
        summary.appendChild(ct(', …'));
    }
    return summary;
}

function renderTiersBlock(
    container: HTMLElement,
    sectionTitle: string | null,
    data: Types.ItemTiersResult,
    itemDisplayName: string,
    fallbackPrice: Types.Money,
    fallbackQty: number,
) {
    const block = ce('div', {className: 'tiers-section'});
    const totalQty = data.totalQuantity > 0 ? data.totalQuantity : fallbackQty;

    if (sectionTitle) {
        const head = ce('div', {className: 'tiers-section-head'});
        head.appendChild(ce('span', {className: 'tiers-section-title'}, ct(sectionTitle)));
        head.appendChild(ce('span', {className: 'tiers-section-total'}, ct(`${totalQty.toLocaleString()} disp.`)));
        block.appendChild(head);
    }

    const tiers = data.tiers.slice(0, MAX_DISPLAY_TIERS);
    if (tiers.length > 0) {
        const hasMorePrices = data.totalPriceCount > tiers.length;
        block.appendChild(buildTiersSummaryElement(itemDisplayName, tiers, hasMorePrices));

        const table = ce('table', {className: 'tiers-table'});
        const thead = ce('thead');
        const headRow = ce('tr');
        headRow.appendChild(ce('th', {className: 'col-qty'}, ct('Cant.')));
        headRow.appendChild(ce('th', {className: 'col-price'}, ct('Precio')));
        headRow.appendChild(ce('th', {className: 'col-cum'}, ct('Acum.')));
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = ce('tbody');
        let cumulative = 0;
        for (let i = 0; i < tiers.length; i++) {
            const [price, qty] = tiers[i];
            cumulative += qty;
            const tr = ce('tr', {className: i === 0 ? 'tier-row is-min' : 'tier-row'});
            tr.appendChild(ce('td', {className: 'col-qty'}, ct(qty.toLocaleString())));
            const priceTd = ce('td', {className: 'col-price'});
            priceTd.appendChild(tierPriceElement(price));
            tr.appendChild(priceTd);
            tr.appendChild(ce('td', {className: 'col-cum'}, ct(cumulative.toLocaleString())));
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        block.appendChild(table);

        if (hasMorePrices) {
            const extraPrices = data.totalPriceCount - tiers.length;
            const remainingQty = Math.max(0, totalQty - cumulative);
            const priceLabel = extraPrices === 1 ? 'precio más' : 'precios más';
            const remainingText = remainingQty > 0
                ? `+${extraPrices.toLocaleString()} ${priceLabel} (${remainingQty.toLocaleString()} uds. restantes)`
                : `+${extraPrices.toLocaleString()} ${priceLabel}`;
            block.appendChild(ce('div', {className: 'tiers-more'}, ct(remainingText)));
        }
    } else if (data.source === 'summary-only' && (data.minPrice || fallbackPrice)) {
        const minP = data.minPrice || fallbackPrice;
        const note = ce('div', {className: 'tiers-fallback'});
        note.appendChild(ct('Desde '));
        note.appendChild(tierPriceElement(minP));
        note.appendChild(ct(` · ${totalQty.toLocaleString()} disponibles`));
        block.appendChild(note);
        block.appendChild(ce('div', {className: 'tiers-hint'}, ct('Re-escanea el reino para ver todos los escalones de precio.')));
    } else {
        block.appendChild(ce('div', {className: 'tiers-empty'}, ct('Sin subastas activas')));
    }

    container.appendChild(block);
}

function bindSingleHouseTiersHover(
    triggerEl: HTMLElement,
    item: Types.PricedItem,
    itemDisplayName: string,
    fallbackPrice: Types.Money,
    fallbackQty: number,
) {
    const show = () => {
        const seq = ++tiersHoverSeq;
        const tip = ensureTiersTooltipEl();
        ee(tip);

        const header = ce('div', {className: 'tiers-header'});
        header.appendChild(ce('span', {className: `tiers-item-name q${item.quality}`}, ct(itemDisplayName)));
        header.appendChild(ce('span', {className: 'tiers-total-badge'}, ct(`${fallbackQty.toLocaleString()} disp.`)));
        tip.appendChild(header);
        tip.appendChild(ce('div', {className: 'tiers-loading'}, ct('Cargando escalones…')));

        tip.classList.add('visible');
        positionTiersTooltip(triggerEl);

        Auctions.getItemTiers(item).then(data => {
            if (seq !== tiersHoverSeq || !tiersTooltipEl) {
                return;
            }
            ee(tiersTooltipEl);
            const totalQty = data.totalQuantity > 0 ? data.totalQuantity : fallbackQty;
            const nextHeader = ce('div', {className: 'tiers-header'});
            nextHeader.appendChild(ce('span', {className: `tiers-item-name q${item.quality}`}, ct(itemDisplayName)));
            nextHeader.appendChild(ce('span', {className: 'tiers-total-badge'}, ct(`${totalQty.toLocaleString()} disp.`)));
            tiersTooltipEl.appendChild(nextHeader);

            renderTiersBlock(tiersTooltipEl, null, data, itemDisplayName, fallbackPrice, fallbackQty);
            positionTiersTooltip(triggerEl);
        });
    };

    triggerEl.addEventListener('mouseenter', show);
    triggerEl.addEventListener('mouseleave', hideTiersTooltip);
    triggerEl.addEventListener('focus', show);
    triggerEl.addEventListener('blur', hideTiersTooltip);
    triggerEl.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        hideTiersTooltip();
        Detail.show(Auctions.strip(item), null);
    });
}

function bindNeutralFlipTiersHover(
    triggerEl: HTMLElement,
    item: Types.PricedItem,
    itemDisplayName: string,
    meta: NeutralFlipSearchMeta,
    buyPrice: Types.Money,
    buyQty: number,
    sellPrice: Types.Money,
    sellQty: number,
) {
    const buyLabel = meta.buyRealm.faction ? SIDE_LABELS[meta.buyRealm.faction as FlipHouseSide] : meta.buyRealm.name;
    const sellLabel = meta.sellRealm.faction ? SIDE_LABELS[meta.sellRealm.faction as FlipHouseSide] : meta.sellRealm.name;

    const show = () => {
        const seq = ++tiersHoverSeq;
        const tip = ensureTiersTooltipEl();
        ee(tip);

        const header = ce('div', {className: 'tiers-header'});
        header.appendChild(ce('span', {className: `tiers-item-name q${item.quality}`}, ct(itemDisplayName)));
        tip.appendChild(header);
        tip.appendChild(ce('div', {className: 'tiers-loading'}, ct('Cargando escalones…')));

        tip.classList.add('visible');
        positionTiersTooltip(triggerEl);

        Auctions.getFlipItemTiers(item, meta.buyRealm, meta.sellRealm).then(({buy, sell}) => {
            if (seq !== tiersHoverSeq || !tiersTooltipEl) {
                return;
            }
            ee(tiersTooltipEl);
            const nextHeader = ce('div', {className: 'tiers-header'});
            nextHeader.appendChild(ce('span', {className: `tiers-item-name q${item.quality}`}, ct(itemDisplayName)));
            tiersTooltipEl.appendChild(nextHeader);

            renderTiersBlock(tiersTooltipEl, `Compra · ${buyLabel}`, buy, itemDisplayName, buyPrice, buyQty);
            renderTiersBlock(tiersTooltipEl, `Venta · ${sellLabel}`, sell, itemDisplayName, sellPrice, sellQty);
            positionTiersTooltip(triggerEl);
        });
    };

    triggerEl.addEventListener('mouseenter', show);
    triggerEl.addEventListener('mouseleave', hideTiersTooltip);
    triggerEl.addEventListener('focus', show);
    triggerEl.addEventListener('blur', hideTiersTooltip);
    triggerEl.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        hideTiersTooltip();
        Detail.show(Auctions.strip(item), meta.buyRealm);
    });
}

function formatVendorProfitPercent(profit: Types.Money, price: Types.Money): string {
    if (price <= 0 || profit <= 0) {
        return '';
    }
    const pct = Math.round((profit / price) * 100);
    if (pct === 0) {
        return '(<1%)';
    }
    if (pct > 999) {
        return '(>999%)';
    }
    return `(+${pct}%)`;
}

function syncRaritySelectClass(select: HTMLSelectElement | null) {
    if (!select) {
        return;
    }
    select.querySelectorAll('option').forEach(option => {
        if (option.selected) {
            select.classList.add(option.className);
        } else {
            select.classList.remove(option.className);
        }
    });
}

function getResolvedDealsSettings(product: Types.Product): ResolvedDealsFilterSettings {
    const defaults = getDefaultDealsSettings(product);
    const saved = Settings.getProduct(product).deals;
    if (!saved) {
        return defaults;
    }
    return {
        levelMin: saved.levelMin ?? defaults.levelMin,
        levelMax: saved.levelMax ?? defaults.levelMax,
        medianMin: saved.medianMin ?? defaults.medianMin,
        medianMax: saved.medianMax ?? defaults.medianMax,
        rarityFrom: saved.rarityFrom ?? defaults.rarityFrom,
        rarityTo: saved.rarityTo ?? defaults.rarityTo,
        includeFavorites: saved.includeFavorites ?? defaults.includeFavorites,
    };
}

function applyDealsFiltersFromSettings(product: Types.Product) {
    const cfg = getResolvedDealsSettings(product);
    const levelMin = qs('.main .search-bar .deals-panel input[name="deals-level-min"]') as HTMLInputElement | null;
    const levelMax = qs('.main .search-bar .deals-panel input[name="deals-level-max"]') as HTMLInputElement | null;
    const medianMin = qs('.main .search-bar .deals-panel input[name="deals-median-min"]') as HTMLInputElement | null;
    const medianMax = qs('.main .search-bar .deals-panel input[name="deals-median-max"]') as HTMLInputElement | null;
    const rarityFrom = qs('.main .search-bar .deals-panel select[name="deals-rarity-from"]') as HTMLSelectElement | null;
    const rarityTo = qs('.main .search-bar .deals-panel select[name="deals-rarity-to"]') as HTMLSelectElement | null;
    const includeFavorites = qs('.main .search-bar .deals-panel input[name="deals-include-favorites"]') as HTMLInputElement | null;

    if (levelMin) levelMin.value = cfg.levelMin;
    if (levelMax) levelMax.value = cfg.levelMax;
    if (medianMin) medianMin.value = cfg.medianMin;
    if (medianMax) medianMax.value = cfg.medianMax;
    if (rarityFrom) {
        selectOptionByValue(rarityFrom, String(cfg.rarityFrom));
        syncRaritySelectClass(rarityFrom);
    }
    if (rarityTo) {
        selectOptionByValue(rarityTo, String(cfg.rarityTo));
        syncRaritySelectClass(rarityTo);
    }
    if (includeFavorites) {
        includeFavorites.checked = cfg.includeFavorites;
    }
    syncDealsModeVisual(!!Settings.getProduct(product).dealsMode);
}

function readDealsFiltersFromUI(product: Types.Product): ResolvedDealsFilterSettings {
    const defaults = getDefaultDealsSettings(product);
    const levelMin = qs('.main .search-bar .deals-panel input[name="deals-level-min"]') as HTMLInputElement | null;
    const levelMax = qs('.main .search-bar .deals-panel input[name="deals-level-max"]') as HTMLInputElement | null;
    const medianMin = qs('.main .search-bar .deals-panel input[name="deals-median-min"]') as HTMLInputElement | null;
    const medianMax = qs('.main .search-bar .deals-panel input[name="deals-median-max"]') as HTMLInputElement | null;
    const rarityFrom = qs('.main .search-bar .deals-panel select[name="deals-rarity-from"]') as HTMLSelectElement | null;
    const rarityTo = qs('.main .search-bar .deals-panel select[name="deals-rarity-to"]') as HTMLSelectElement | null;
    const includeFavorites = qs('.main .search-bar .deals-panel input[name="deals-include-favorites"]') as HTMLInputElement | null;

    const fromNum = rarityFrom ? parseInt(rarityFrom.value, 10) : defaults.rarityFrom;
    const toNum = rarityTo ? parseInt(rarityTo.value, 10) : defaults.rarityTo;
    const safeFrom = Number.isFinite(fromNum) ? Math.min(5, Math.max(0, fromNum)) : defaults.rarityFrom;
    const safeTo = Number.isFinite(toNum) ? Math.min(5, Math.max(safeFrom, toNum)) : Math.max(safeFrom, defaults.rarityTo);

    return {
        levelMin: levelMin ? levelMin.value.trim() : defaults.levelMin,
        levelMax: levelMax ? levelMax.value.trim() : defaults.levelMax,
        medianMin: medianMin ? medianMin.value.trim() : defaults.medianMin,
        medianMax: medianMax ? medianMax.value.trim() : defaults.medianMax,
        rarityFrom: safeFrom,
        rarityTo: safeTo,
        includeFavorites: includeFavorites ? includeFavorites.checked : defaults.includeFavorites,
    };
}

function setDealsPanelOpen(open: boolean) {
    const panel = qs('.main .search-bar .deals-panel') as HTMLDivElement | null;
    const btn = qs('.main .search-bar .deals') as HTMLElement | null;
    if (!panel || !btn) {
        return;
    }
    dealsPanelOpen = open;
    panel.style.display = open ? '' : 'none';
    if (open) {
        btn.dataset.open = '1';
        setNeutralFlipPanelOpen(false);
        try {
            (window as any).WH?.Tooltips?.hide?.();
        } catch {
            // Ignore if Wowhead tooltips are unavailable.
        }
        document.dispatchEvent(new CustomEvent('undermine:close-scan'));
    } else {
        delete btn.dataset.open;
    }
}

function getDealsCollapsedSet(product: Types.Product): Set<string> {
    return new Set(Settings.getProduct(product).dealsCollapsed ?? []);
}

function toggleDealsSectionCollapsed(sectionKey: string): boolean {
    const product = Realms.getCurrentProduct();
    const set = getDealsCollapsedSet(product);
    const nowCollapsed = !set.has(sectionKey);
    if (nowCollapsed) {
        set.add(sectionKey);
    } else {
        set.delete(sectionKey);
    }
    Settings.updateProduct(product, {dealsCollapsed: Array.from(set)});
    return nowCollapsed;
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
                Search.perform(true, Search.isDealsMode());
            }
        });

        qs('.main .search-bar .deals')?.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            setDealsPanelOpen(!dealsPanelOpen);
        });

        qs('.main .search-bar .neutral-flip')?.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            setNeutralFlipPanelOpen(!neutralFlipPanelOpen);
        });

        document.addEventListener('click', event => {
            if (dealsPanelOpen) {
                const wrap = qs('.main .search-bar .deals-wrap');
                if (wrap && !wrap.contains(event.target as Node)) {
                    setDealsPanelOpen(false);
                }
            }
            if (neutralFlipPanelOpen) {
                const nfWrap = qs('.main .search-bar .neutral-flip-wrap');
                if (nfWrap && !nfWrap.contains(event.target as Node)) {
                    setNeutralFlipPanelOpen(false);
                }
            }
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                if (dealsPanelOpen) {
                    setDealsPanelOpen(false);
                }
                if (neutralFlipPanelOpen) {
                    setNeutralFlipPanelOpen(false);
                }
            }
        });
        document.addEventListener('undermine:open-deals', () => {
            setDealsPanelOpen(true);
        });
        document.addEventListener('undermine:open-neutral-flip', () => {
            setNeutralFlipPanelOpen(true);
        });
        document.addEventListener('undermine:open-scan', () => {
            setDealsPanelOpen(false);
            setNeutralFlipPanelOpen(false);
        });
        qs('.main .search-bar button.scan')?.addEventListener('click', () => {
            setDealsPanelOpen(false);
            setNeutralFlipPanelOpen(false);
        });

        applyGlobalFiltersFromSettings();
        applyProductFiltersFromSettings(Realms.getCurrentProduct());

        const canPersist = () => !restoringFilters && !Settings.isApplyingHash();

        {
            const dealsModeToggle = getDealsModeInput();
            const dealsLevelMin = qs('.main .search-bar .deals-panel input[name="deals-level-min"]') as HTMLInputElement | null;
            const dealsLevelMax = qs('.main .search-bar .deals-panel input[name="deals-level-max"]') as HTMLInputElement | null;
            const dealsMedianMin = qs('.main .search-bar .deals-panel input[name="deals-median-min"]') as HTMLInputElement | null;
            const dealsMedianMax = qs('.main .search-bar .deals-panel input[name="deals-median-max"]') as HTMLInputElement | null;
            const dealsRarityFrom = qs('.main .search-bar .deals-panel select[name="deals-rarity-from"]') as HTMLSelectElement | null;
            const dealsRarityTo = qs('.main .search-bar .deals-panel select[name="deals-rarity-to"]') as HTMLSelectElement | null;
            const dealsIncludeFav = qs('.main .search-bar .deals-panel input[name="deals-include-favorites"]') as HTMLInputElement | null;
            const dealsResetBtn = qs('.main .search-bar .deals-panel button.deals-reset') as HTMLButtonElement | null;

            dealsModeToggle?.addEventListener('change', () => {
                const active = dealsModeToggle.checked;
                syncDealsModeVisual(active);
                if (canPersist()) {
                    Settings.updateProduct(Realms.getCurrentProduct(), {dealsMode: active});
                }
                cancelAutoDealsSearch();
                if (!Realms.getCurrentRealm() || Settings.isApplyingHash()) {
                    return;
                }
                if (active) {
                    void Search.perform(false, true);
                } else if (my.hash) {
                    void Search.perform(my.lastSearch?.favoritesOnly ?? false, false);
                }
            });

            let dealsTimer: number | undefined;
            const persistDeals = (rerunIfActive = false) => {
                window.clearTimeout(dealsTimer);
                dealsTimer = undefined;
                if (canPersist()) {
                    const prod = Realms.getCurrentProduct();
                    const prev = getResolvedDealsSettings(prod);
                    const cfg = readDealsFiltersFromUI(prod);
                    const changed = prev.levelMin !== cfg.levelMin
                        || prev.levelMax !== cfg.levelMax
                        || prev.medianMin !== cfg.medianMin
                        || prev.medianMax !== cfg.medianMax
                        || prev.rarityFrom !== cfg.rarityFrom
                        || prev.rarityTo !== cfg.rarityTo
                        || prev.includeFavorites !== cfg.includeFavorites;
                    Settings.updateProduct(prod, {deals: cfg});
                    if (rerunIfActive && changed) {
                        triggerAutoDealsSearch(0);
                    }
                }
            };
            const scheduleDeals = () => {
                if (!canPersist()) {
                    return;
                }
                window.clearTimeout(dealsTimer);
                dealsTimer = window.setTimeout(() => persistDeals(true), 300);
            };

            for (const input of [dealsLevelMin, dealsLevelMax, dealsMedianMin, dealsMedianMax]) {
                input?.addEventListener('input', scheduleDeals);
                input?.addEventListener('change', () => persistDeals(true));
                input?.addEventListener('keydown', event => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        persistDeals(false);
                        if (Search.isDealsMode() && Realms.getCurrentRealm()) {
                            setDealsPanelOpen(false);
                            void Search.perform(false, true);
                        }
                    }
                });
            }

            dealsRarityFrom?.addEventListener('change', () => {
                if (dealsRarityTo) {
                    dealsRarityTo.selectedIndex = Math.max(dealsRarityFrom.selectedIndex, dealsRarityTo.selectedIndex);
                    syncRaritySelectClass(dealsRarityTo);
                }
                syncRaritySelectClass(dealsRarityFrom);
                persistDeals(false);
                triggerAutoDealsSearch(120);
            });
            dealsRarityTo?.addEventListener('change', () => {
                if (dealsRarityFrom) {
                    dealsRarityFrom.selectedIndex = Math.min(dealsRarityFrom.selectedIndex, dealsRarityTo.selectedIndex);
                    syncRaritySelectClass(dealsRarityFrom);
                }
                syncRaritySelectClass(dealsRarityTo);
                persistDeals(false);
                triggerAutoDealsSearch(120);
            });
            dealsIncludeFav?.addEventListener('change', () => {
                persistDeals(false);
                triggerAutoDealsSearch(120);
            });

            dealsResetBtn?.addEventListener('click', () => {
                const prod = Realms.getCurrentProduct();
                const defaults = getDefaultDealsSettings(prod);
                Settings.updateProduct(prod, {deals: defaults});
                restoringFilters = true;
                try {
                    applyDealsFiltersFromSettings(prod);
                } finally {
                    restoringFilters = false;
                }
                triggerAutoDealsSearch(0);
            });
        }

        {
            const nfPanel = qs('.main .search-bar .neutral-flip-panel') as HTMLDivElement | null;
            const nfSwitchForever = nfPanel?.querySelector('button.nf-switch-forever') as HTMLButtonElement | null;
            const nfEnabled = nfPanel?.querySelector('input[name="nf-enabled"]') as HTMLInputElement | null;
            const nfBuySide = nfPanel?.querySelector('select[name="nf-buy-side"]') as HTMLSelectElement | null;
            const nfSellSide = nfPanel?.querySelector('select[name="nf-sell-side"]') as HTMLSelectElement | null;
            const nfSwapBtn = nfPanel?.querySelector('button.nf-swap-btn') as HTMLButtonElement | null;
            const nfScanBothBtn = nfPanel?.querySelector('button.nf-scan-both-btn') as HTMLButtonElement | null;
            const nfNormalCut = nfPanel?.querySelector('input[name="nf-normal-cut"]') as HTMLInputElement | null;
            const nfNeutralCut = nfPanel?.querySelector('input[name="nf-neutral-cut"]') as HTMLInputElement | null;
            const nfMinProfit = nfPanel?.querySelector('input[name="nf-min-profit"]') as HTMLInputElement | null;
            const nfMinMargin = nfPanel?.querySelector('input[name="nf-min-margin"]') as HTMLInputElement | null;
            const nfLevelMin = nfPanel?.querySelector('input[name="nf-level-min"]') as HTMLInputElement | null;
            const nfLevelMax = nfPanel?.querySelector('input[name="nf-level-max"]') as HTMLInputElement | null;
            const nfMedianMin = nfPanel?.querySelector('input[name="nf-median-min"]') as HTMLInputElement | null;
            const nfMedianMax = nfPanel?.querySelector('input[name="nf-median-max"]') as HTMLInputElement | null;
            const nfRarityFrom = nfPanel?.querySelector('select[name="nf-rarity-from"]') as HTMLSelectElement | null;
            const nfRarityTo = nfPanel?.querySelector('select[name="nf-rarity-to"]') as HTMLSelectElement | null;
            const nfIncludeFav = nfPanel?.querySelector('input[name="nf-include-favorites"]') as HTMLInputElement | null;
            const nfUsePersonal = nfPanel?.querySelector('input[name="nf-use-personal"]') as HTMLInputElement | null;
            const nfPersonalInput = nfPanel?.querySelector('textarea[name="nf-personal-input"]') as HTMLTextAreaElement | null;
            const nfPersonalAdd = nfPanel?.querySelector('button.nf-personal-add') as HTMLButtonElement | null;
            const nfPersonalImport = nfPanel?.querySelector('button.nf-personal-import') as HTMLButtonElement | null;
            const nfPersonalClear = nfPanel?.querySelector('button.nf-personal-clear') as HTMLButtonElement | null;
            const nfPersonalFile = nfPanel?.querySelector('input[name="nf-personal-file"]') as HTMLInputElement | null;
            const nfResetBtn = nfPanel?.querySelector('button.nf-reset') as HTMLButtonElement | null;

            nfSwitchForever?.addEventListener('click', () => {
                setNeutralFlipPanelOpen(false);
                Realms.setProduct(Types.Product.Forever).catch(e => console.error('Could not switch to WoW Forever', e));
            });

            nfEnabled?.addEventListener('change', () => {
                if (!isNeutralFlipAvailable()) {
                    nfEnabled.checked = false;
                    syncNeutralFlipVisual(false);
                    return;
                }
                const active = nfEnabled.checked;
                if (canPersist()) {
                    persistNeutralFlipFromUI(false);
                } else {
                    syncNeutralFlipVisual(active);
                }
                cancelAutoDealsSearch();
                if (!Realms.getCurrentRealm() || Settings.isApplyingHash()) {
                    return;
                }
                if (active) {
                    void Search.perform(false, Search.isDealsMode());
                } else if (my.hash || Search.isDealsMode()) {
                    void Search.perform(my.lastSearch?.favoritesOnly ?? false, Search.isDealsMode());
                }
            });

            nfBuySide?.addEventListener('change', () => {
                const nextBuy = nfBuySide.value as FlipHouseSide;
                if (nfSellSide && nfSellSide.value === nextBuy) {
                    const fallback = lastFlipBuySide !== nextBuy
                        ? lastFlipBuySide
                        : (nextBuy === 'neutral' ? 'alliance' : 'neutral');
                    selectOptionByValue(nfSellSide, fallback);
                }
                lastFlipBuySide = nextBuy;
                lastFlipSellSide = (nfSellSide?.value as FlipHouseSide) || lastFlipSellSide;
                persistNeutralFlipFromUI(true);
            });

            nfSellSide?.addEventListener('change', () => {
                const nextSell = nfSellSide.value as FlipHouseSide;
                if (nfBuySide && nfBuySide.value === nextSell) {
                    const fallback = lastFlipSellSide !== nextSell
                        ? lastFlipSellSide
                        : (nextSell === 'neutral' ? 'alliance' : 'neutral');
                    selectOptionByValue(nfBuySide, fallback);
                }
                lastFlipSellSide = nextSell;
                lastFlipBuySide = (nfBuySide?.value as FlipHouseSide) || lastFlipBuySide;
                persistNeutralFlipFromUI(true);
            });

            nfSwapBtn?.addEventListener('click', () => {
                if (!nfBuySide || !nfSellSide) return;
                const oldBuy = nfBuySide.value as FlipHouseSide;
                const oldSell = nfSellSide.value as FlipHouseSide;
                selectOptionByValue(nfBuySide, oldSell);
                selectOptionByValue(nfSellSide, oldBuy);
                lastFlipBuySide = oldSell;
                lastFlipSellSide = oldBuy;
                persistNeutralFlipFromUI(true);
            });

            nfScanBothBtn?.addEventListener('click', () => {
                if (!isNeutralFlipAvailable()) return;
                const cfg = readNeutralFlipFiltersFromUI();
                const {buyRealm, sellRealm} = resolveNeutralFlipHouses(cfg);
                if (buyRealm && sellRealm) {
                    void startScanForBothFlipHouses(buyRealm, sellRealm);
                }
            });

            let nfInputTimer: number | undefined;
            const flushNfInputs = (rerunIfActive = false) => {
                window.clearTimeout(nfInputTimer);
                nfInputTimer = undefined;
                if (canPersist() && isNeutralFlipAvailable()) {
                    persistNeutralFlipFromUI(rerunIfActive);
                }
            };
            const scheduleNfInputs = () => {
                if (!canPersist() || !isNeutralFlipAvailable()) return;
                window.clearTimeout(nfInputTimer);
                nfInputTimer = window.setTimeout(() => flushNfInputs(true), 300);
            };

            for (const input of [nfNormalCut, nfNeutralCut, nfMinProfit, nfMinMargin, nfLevelMin, nfLevelMax, nfMedianMin, nfMedianMax]) {
                input?.addEventListener('input', scheduleNfInputs);
                input?.addEventListener('change', () => flushNfInputs(true));
                input?.addEventListener('keydown', event => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        flushNfInputs(false);
                        if (Search.isNeutralFlipMode() && Realms.getCurrentRealm()) {
                            setNeutralFlipPanelOpen(false);
                            void Search.perform(false, Search.isDealsMode());
                        }
                    }
                });
            }

            nfRarityFrom?.addEventListener('change', () => {
                if (nfRarityTo) {
                    nfRarityTo.selectedIndex = Math.max(nfRarityFrom.selectedIndex, nfRarityTo.selectedIndex);
                    syncRaritySelectClass(nfRarityTo);
                }
                syncRaritySelectClass(nfRarityFrom);
                persistNeutralFlipFromUI(false);
                triggerAutoDealsSearch(120);
            });
            nfRarityTo?.addEventListener('change', () => {
                if (nfRarityFrom) {
                    nfRarityFrom.selectedIndex = Math.min(nfRarityFrom.selectedIndex, nfRarityTo.selectedIndex);
                    syncRaritySelectClass(nfRarityFrom);
                }
                syncRaritySelectClass(nfRarityTo);
                persistNeutralFlipFromUI(false);
                triggerAutoDealsSearch(120);
            });

            nfIncludeFav?.addEventListener('change', () => {
                persistNeutralFlipFromUI(false);
                triggerAutoDealsSearch(120);
            });

            nfUsePersonal?.addEventListener('change', () => {
                persistNeutralFlipFromUI(false);
                triggerAutoDealsSearch(120);
            });

            const addPersonalEntries = (raw: string) => {
                const parsed = parsePersonalFlipTokens(raw);
                if (parsed.length === 0) {
                    return;
                }
                const existing = new Set(cachedPersonalFlipItems.map(v => v.toLowerCase()));
                let added = false;
                for (const token of parsed) {
                    const key = token.toLowerCase();
                    if (!existing.has(key) && cachedPersonalFlipItems.length < 500) {
                        existing.add(key);
                        cachedPersonalFlipItems.push(token);
                        added = true;
                    }
                }
                if (added) {
                    renderPersonalFlipListUI();
                    persistNeutralFlipFromUI(true);
                }
            };

            nfPersonalAdd?.addEventListener('click', () => {
                if (!nfPersonalInput) return;
                const val = nfPersonalInput.value.trim();
                if (!val) return;
                addPersonalEntries(val);
                nfPersonalInput.value = '';
            });

            nfPersonalInput?.addEventListener('keydown', event => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    const val = nfPersonalInput.value.trim();
                    if (val) {
                        addPersonalEntries(val);
                        nfPersonalInput.value = '';
                    }
                }
            });

            nfPersonalImport?.addEventListener('click', () => {
                nfPersonalFile?.click();
            });

            nfPersonalFile?.addEventListener('change', () => {
                const file = nfPersonalFile.files?.[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = () => {
                    const text = typeof reader.result === 'string' ? reader.result : '';
                    if (text) {
                        addPersonalEntries(text);
                    }
                    nfPersonalFile.value = '';
                };
                reader.readAsText(file);
            });

            nfPersonalClear?.addEventListener('click', () => {
                if (cachedPersonalFlipItems.length === 0) return;
                cachedPersonalFlipItems = [];
                renderPersonalFlipListUI();
                persistNeutralFlipFromUI(true);
            });

            nfResetBtn?.addEventListener('click', () => {
                if (!isNeutralFlipAvailable()) return;
                const prod = Realms.getCurrentProduct();
                const keepEnabled = !!getNeutralFlipToggle()?.checked;
                const defaults = {
                    ...getDefaultNeutralFlipSettings(),
                    enabled: keepEnabled,
                };
                Settings.updateProduct(prod, {neutralFlip: defaults});
                restoringFilters = true;
                try {
                    applyNeutralFlipFiltersFromSettings(prod);
                } finally {
                    restoringFilters = false;
                }
                triggerAutoDealsSearch(0);
            });
        }

        {
            const checkbox = getArbitrageModeControl();
            checkbox.addEventListener('change', () => {
                syncArbitrageDisabledState(checkbox.checked);
                if (canPersist()) {
                    Settings.update({arbitrageMode: checkbox.checked});
                    triggerAutoDealsSearch(120);
                }
            });
        }

        {
            const regionMedian = getRegionMedianControl();
            regionMedian?.addEventListener('change', () => {
                if (canPersist()) {
                    Settings.update({showRegionMedian: regionMedian.checked});
                    triggerAutoDealsSearch(120);
                }
            });
        }

        {
            const transmog = qs('.main .search-bar .filter [name="transmog-mode"]') as HTMLInputElement | null;
            transmog?.addEventListener('change', () => {
                if (canPersist()) {
                    Settings.update({transmogMode: transmog.checked});
                    triggerAutoDealsSearch(120);
                }
            });
            const vendorFlip = qs('.main .search-bar .filter [name="vendor-flip"]') as HTMLInputElement | null;
            vendorFlip?.addEventListener('change', () => {
                syncVendorProfitFilterState();
                if (canPersist()) {
                    Settings.update({vendorFlip: vendorFlip.checked});
                    triggerAutoDealsSearch(120);
                }
            });
            const vendorProfitMin = qs('.main .search-bar .filter input[name="vendor-profit-min"]') as HTMLInputElement | null;
            let vendorProfitTimer: number | undefined;
            const persistVendorProfitMin = (rerunIfActive = false) => {
                window.clearTimeout(vendorProfitTimer);
                vendorProfitTimer = undefined;
                if (canPersist() && vendorProfitMin) {
                    const prod = Realms.getCurrentProduct();
                    const prevVal = Settings.getProduct(prod).vendorProfitMin ?? '';
                    const val = vendorProfitMin.value.trim();
                    Settings.updateProduct(prod, {
                        vendorProfitMin: val,
                    });
                    if (rerunIfActive && val !== prevVal) {
                        triggerAutoDealsSearch(0);
                    }
                }
            };
            const scheduleVendorProfitMin = () => {
                if (!canPersist()) {
                    return;
                }
                window.clearTimeout(vendorProfitTimer);
                vendorProfitTimer = window.setTimeout(() => persistVendorProfitMin(true), 300);
            };
            vendorProfitMin?.addEventListener('input', scheduleVendorProfitMin);
            vendorProfitMin?.addEventListener('change', () => persistVendorProfitMin(true));
            vendorProfitMin?.addEventListener('keydown', event => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    persistVendorProfitMin(false);
                    Search.perform(false, Search.isDealsMode());
                }
            });
            const outOfStock = qs('.main .search-bar .filter [name="out-of-stock"]') as HTMLInputElement | null;
            outOfStock?.addEventListener('change', () => {
                if (canPersist()) {
                    Settings.update({outOfStock: outOfStock.checked});
                    triggerAutoDealsSearch(120);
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
                    triggerAutoDealsSearch(120);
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
                    triggerAutoDealsSearch(120);
                }
            });
        }

        {
            const levelMin = qs('.main .search-bar .filter input[name="level-min"]') as HTMLInputElement | null;
            const levelMax = qs('.main .search-bar .filter input[name="level-max"]') as HTMLInputElement | null;
            let levelTimer: number | undefined;
            const persistLevels = (rerunIfActive = false) => {
                window.clearTimeout(levelTimer);
                levelTimer = undefined;
                if (canPersist()) {
                    const prod = Realms.getCurrentProduct();
                    const ps = Settings.getProduct(prod);
                    const lmin = levelMin?.value.trim() ?? '';
                    const lmax = levelMax?.value.trim() ?? '';
                    const changed = (ps.levelMin ?? '') !== lmin || (ps.levelMax ?? '') !== lmax;
                    Settings.updateProduct(prod, {
                        levelMin: lmin,
                        levelMax: lmax,
                    });
                    if (rerunIfActive && changed) {
                        triggerAutoDealsSearch(0);
                    }
                }
            };
            const scheduleLevels = () => {
                if (!canPersist()) {
                    return;
                }
                window.clearTimeout(levelTimer);
                levelTimer = window.setTimeout(() => persistLevels(true), 300);
            };
            levelMin?.addEventListener('input', scheduleLevels);
            levelMin?.addEventListener('change', () => persistLevels(true));
            levelMax?.addEventListener('input', scheduleLevels);
            levelMax?.addEventListener('change', () => persistLevels(true));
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
                    void copyItemNameWithToast(hoveredRow.dataset.copyName, undefined, undefined, hoveredRow);
                }
            }
        };
        document.addEventListener('keyup', copyNameToClipboard);

        /**
         * Right-clicking an auction result row copies the item name (without item-level parentheses)
         * and suppresses the browser context menu only on item rows.
         */
        const searchResultTarget = qs('.main .search-result-target') as HTMLDivElement | null;
        searchResultTarget?.addEventListener('contextmenu', event => {
            const target = event.target as HTMLElement | null;
            const row = target?.closest('tr.result[data-copy-name]') as HTMLTableRowElement | null;
            const copyName = row?.dataset.copyName?.trim();
            if (!row || !copyName) {
                return;
            }
            event.preventDefault();
            void copyItemNameWithToast(copyName, event.clientX, event.clientY, row);
        });

        qs('.main .search-bar button.search')?.addEventListener('click', () => {
            Search.perform(false, Search.isDealsMode());
        });
        const searchBox = qs('.main .search-bar input[type="text"]') as HTMLInputElement;
        searchBox.addEventListener('input', () => {
            triggerAutoDealsSearch(300);
        });
        searchBox.addEventListener('keyup', event => {
            if (event.key === 'Enter') {
                Search.perform(false, Search.isDealsMode());
            }
        });
        qs('.main .search-bar .text-reset')?.addEventListener('click', () => {
            searchBox.value = '';
            searchBox.focus();
            searchBox.dispatchEvent(new FocusEvent('focus'));
            triggerAutoDealsSearch(0);
        });

        Categories.registerChangeCallback(() => {
            triggerAutoDealsSearch(0);
        });

        qs('.main .search-bar select.realm-select')?.addEventListener('change', () => {
            refreshNeutralFlipPanelContext();
            triggerAutoDealsSearch(0);
        });

        Suggestions.init();
        Realms.registerProductCallback(product => {
            cancelAutoDealsSearch();
            updateFavoritesButton(Search.getFavorites().length > 0);
            applyProductFiltersFromSettings(product);
        });
        document.addEventListener('undermine:scan-finished', () => {
            refreshNeutralFlipPanelContext();
        });
    },

    /**
     * Returns whether persistent Deals Mode is active for the current product.
     */
    isDealsMode(): boolean {
        return !!Settings.getProduct(Realms.getCurrentProduct()).dealsMode;
    },

    /**
     * Returns whether Neutral Flip Mode is active (only available on WoW Forever).
     */
    isNeutralFlipMode(): boolean {
        if (!isNeutralFlipAvailable()) {
            return false;
        }
        return !!Settings.getProduct(Types.Product.Forever).neutralFlip?.enabled;
    },

    /**
     * Repeats the last search if its results are currently on screen, e.g. after new data was scanned.
     */
    async refresh() {
        if (my.hash && my.lastSearch && Realms.getCurrentRealm()) {
            await Search.perform(my.lastSearch.favoritesOnly, Search.isDealsMode() || my.lastSearch.dealsOnly);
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
        cancelAutoDealsSearch();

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
        const searchSeq = ++activeSearchSeq;
        Realms.savePreferredRealm();
        if (!Settings.isApplyingHash()) {
            Settings.update({showRegionMedian: getRegionMedianControl().checked});
        }

        const neutralFlipActive = Search.isNeutralFlipMode();
        let searchTypeName = 'search';
        if (favoritesOnly) searchTypeName = 'favorites';
        if (dealsOnly) searchTypeName = 'deals';
        if (neutralFlipActive) searchTypeName = 'neutral-flip';
        my.hash = Hash.getSearchHash(searchTypeName);
        my.hashRealm = thisRealm;
        Search.setHash();

        const searchBox = qs('.main .search-bar input[type="text"]') as HTMLInputElement;
        const hasSearchText = /\S/.test(searchBox.value);

        my.lastSearch = {favoritesOnly, dealsOnly};
        my.dealsSections = undefined;
        my.dealsMeta = undefined;
        my.dealsFlat = false;
        my.neutralFlipMeta = undefined;

        if (neutralFlipActive) {
            const product = Realms.getCurrentProduct();
            const nfCfg = readNeutralFlipFiltersFromUI();
            const combinedWithDeals = dealsOnly || Search.isDealsMode();
            const dealsCfg = combinedWithDeals ? readDealsFiltersFromUI(product) : undefined;
            const {ruleset, rulesetLabel, buyRealm, sellRealm} = resolveNeutralFlipHouses(nfCfg);
            const categoryScoped = Categories.getClassId() !== undefined;
            my.dealsFlat = categoryScoped;

            if (!buyRealm || !sellRealm) {
                const parent = qs('.main .search-result-target') as HTMLDivElement;
                ee(parent);
                parent.appendChild(ce(
                    'table',
                    {},
                    ce('tbody', {}, ce(
                        'tr',
                        {className: 'message'},
                        ce('td', {}, ct(`No se encontraron casas de subastas activas para el ruleset ${rulesetLabel}.`)),
                    )),
                ));
                return;
            }

            const [buyState, sellState, regionState] = await Promise.all([
                Auctions.getRealmStateFor(buyRealm),
                Auctions.getRealmStateFor(sellRealm),
                Auctions.getRegionState().catch(() => undefined),
            ]);
            if (searchSeq !== activeSearchSeq) return;

            const favoritesSet = new Set(Search.getFavorites());
            const filterRarityFromEl = qs('.main .search-bar .filter select.rarity[name="rarity-from"]') as HTMLSelectElement | null;
            const filterRarityToEl = qs('.main .search-bar .filter select.rarity[name="rarity-to"]') as HTMLSelectElement | null;
            const parsedRarityFrom = filterRarityFromEl ? parseInt(filterRarityFromEl.value, 10) : 0;
            const parsedRarityTo = filterRarityToEl ? parseInt(filterRarityToEl.value, 10) : 5;
            const filterRarityFrom = Number.isFinite(parsedRarityFrom) ? parsedRarityFrom : 0;
            const filterRarityTo = Number.isFinite(parsedRarityTo) ? parsedRarityTo : 5;

            const filterLevelMin = parseOptionalNonNegativeInt((qs('.main .search-bar .filter input[name="level-min"]') as HTMLInputElement | null)?.value);
            const filterLevelMax = parseOptionalNonNegativeInt((qs('.main .search-bar .filter input[name="level-max"]') as HTMLInputElement | null)?.value);
            const nfLevelMin = parseOptionalNonNegativeInt(nfCfg.levelMin);
            const nfLevelMax = parseOptionalNonNegativeInt(nfCfg.levelMax);
            const dealsLevelMin = dealsCfg ? parseOptionalNonNegativeInt(dealsCfg.levelMin) : undefined;
            const dealsLevelMax = dealsCfg ? parseOptionalNonNegativeInt(dealsCfg.levelMax) : undefined;

            const levelMinCandidates = [filterLevelMin, nfLevelMin, dealsLevelMin].filter((v): v is number => v !== undefined);
            const levelMaxCandidates = [filterLevelMax, nfLevelMax, dealsLevelMax].filter((v): v is number => v !== undefined);
            const effectiveLevelMin = levelMinCandidates.length > 0 ? Math.max(...levelMinCandidates) : undefined;
            const effectiveLevelMax = levelMaxCandidates.length > 0 ? Math.min(...levelMaxCandidates) : undefined;

            const effectiveRarityFrom = Math.max(filterRarityFrom, nfCfg.rarityFrom, dealsCfg?.rarityFrom ?? 0);
            const effectiveRarityTo = Math.min(filterRarityTo, nfCfg.rarityTo, dealsCfg?.rarityTo ?? 5);
            const includeFavorites = nfCfg.includeFavorites || !!dealsCfg?.includeFavorites;

            const nfMedianMinCopper = parseOptionalNonNegativeGoldToCopper(nfCfg.medianMin);
            const nfMedianMaxCopper = parseOptionalNonNegativeGoldToCopper(nfCfg.medianMax);
            const dealsMedianMinCopper = dealsCfg ? parseOptionalNonNegativeGoldToCopper(dealsCfg.medianMin) : undefined;
            const dealsMedianMaxCopper = dealsCfg ? parseOptionalNonNegativeGoldToCopper(dealsCfg.medianMax) : undefined;
            const medianMinCandidates = [nfMedianMinCopper, dealsMedianMinCopper].filter((v): v is number => v !== undefined);
            const medianMaxCandidates = [nfMedianMaxCopper, dealsMedianMaxCopper].filter((v): v is number => v !== undefined);
            const effectiveMedianMinCopper = medianMinCandidates.length > 0 ? Math.max(...medianMinCandidates) : undefined;
            const effectiveMedianMaxCopper = medianMaxCandidates.length > 0 ? Math.min(...medianMaxCandidates) : undefined;

            const minProfitCopper = parseOptionalNonNegativeGoldToCopper(nfCfg.minProfitGold);
            const minMarginParsed = nfCfg.minMarginPct.trim() !== ''
                ? parseFloat(nfCfg.minMarginPct.trim().replace(',', '.'))
                : NaN;
            const minMarginPct = Number.isFinite(minMarginParsed) && minMarginParsed >= 0 ? minMarginParsed : undefined;

            const cutPct = nfCfg.sellSide === 'neutral' ? nfCfg.neutralCutPct : nfCfg.normalCutPct;
            const buyHouseName = `${rulesetLabel} — ${SIDE_LABELS[nfCfg.buySide]}`;
            const sellHouseName = `${rulesetLabel} — ${SIDE_LABELS[nfCfg.sellSide]}`;
            const buyHasData = !!buyState.hasRealmData || buyState.snapshot > 0;
            const sellHasData = !!sellState.hasRealmData || sellState.snapshot > 0;

            let matchedItems: Types.Item[] = [];
            if (buyHasData && sellHasData && effectiveRarityFrom <= effectiveRarityTo && (effectiveLevelMin === undefined || effectiveLevelMax === undefined || effectiveLevelMin <= effectiveLevelMax)) {
                const overrides: Items.SearchOverrides = {
                    ignoreCategory: !categoryScoped,
                    ignoreText: false,
                    ignoreEra: false,
                    useVariants: true,
                    variantsRealmState: buyState,
                    rarityFrom: effectiveRarityFrom,
                    rarityTo: effectiveRarityTo,
                    levelMin: effectiveLevelMin,
                    levelMax: effectiveLevelMax,
                    alwaysIncludeKeys: includeFavorites && favoritesSet.size > 0 ? favoritesSet : undefined,
                };
                matchedItems = await Items.search(
                    favoritesOnly ? Items.SearchMode.Favorites : Items.SearchMode.Normal,
                    overrides,
                );
                if (searchSeq !== activeSearchSeq) return;
            }

            const personalEntries = nfCfg.personalItems;
            const flipItems: Types.PricedItem[] = [];
            const bonusStat = Categories.getBonusStat();
            const bonusStatAllow = bonusStat != null ? (buyState.bonusStatItems[bonusStat] || []) : null;

            for (const item of matchedItems) {
                if (nfCfg.usePersonalList && !matchesPersonalFlipEntry(item, personalEntries)) {
                    continue;
                }
                const itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
                if (bonusStatAllow !== null && !bonusStatAllow.includes(itemKey)) {
                    continue;
                }
                const buyLine = buyState.summary[itemKey];
                const sellLine = sellState.summary[itemKey];
                if (!buyLine || buyLine.price <= 0 || buyLine.quantity <= 0) {
                    continue;
                }
                if (!sellLine || sellLine.price <= 0) {
                    continue;
                }

                const cutBps = Math.round(cutPct * 100);
                const netSell = Math.floor((sellLine.price * (10000 - cutBps)) / 10000);
                const netProfit = netSell - buyLine.price;
                const marginPct = buyLine.price > 0 ? (netProfit / buyLine.price) * 100 : 0;
                const regionMedian = regionState?.items?.[itemKey];
                const medianRef = regionMedian || sellLine.price;
                const isFavOverride = includeFavorites && favoritesSet.has(itemKey);

                if (!isFavOverride) {
                    if (minProfitCopper !== undefined) {
                        if (netProfit < minProfitCopper) continue;
                    } else if (netProfit <= 0) {
                        continue;
                    }
                    if (minMarginPct !== undefined && marginPct < minMarginPct) {
                        continue;
                    }
                    if (effectiveMedianMinCopper !== undefined && medianRef < effectiveMedianMinCopper) {
                        continue;
                    }
                    if (effectiveMedianMaxCopper !== undefined && medianRef > effectiveMedianMaxCopper) {
                        continue;
                    }
                }

                flipItems.push({
                    ...item,
                    price: buyLine.price,
                    quantity: buyLine.quantity,
                    snapshot: buyLine.snapshot,
                    regionMedian,
                    flipBuyPrice: buyLine.price,
                    flipBuyQty: buyLine.quantity,
                    flipSellPrice: sellLine.price,
                    flipSellQty: sellLine.quantity,
                    flipNetSell: netSell,
                    flipProfit: netProfit,
                    flipMarginPct: marginPct,
                    flipCutPct: cutPct,
                    flipBuyHouseName: buyHouseName,
                    flipSellHouseName: sellHouseName,
                });
            }

            my.neutralFlipMeta = {
                ruleset,
                rulesetLabel,
                buyRealm,
                sellRealm,
                buyHasData,
                sellHasData,
                buySnapshot: buyState.snapshot,
                sellSnapshot: sellState.snapshot,
                cutPct,
                usePersonalList: nfCfg.usePersonalList,
                personalCount: personalEntries.length,
                combinedWithDeals,
                categoryScoped,
                candidateCount: matchedItems.length,
            };

            await showNeutralFlipList(flipItems, my.neutralFlipMeta, searchSeq);
            return;
        }

        // Grouped collapsible sections only make sense from the main menu. Inside a left-menu category,
        // Deals searches that category and shows a flat list, like the original behaviour.
        const dealsCategoryScoped = dealsOnly && Categories.getClassId() !== undefined;
        my.dealsFlat = dealsCategoryScoped;

        let itemsList: Types.PricedItem[];
        if (dealsOnly) {
            const product = Realms.getCurrentProduct();
            const dealsCfg = readDealsFiltersFromUI(product);
            const favoritesSet = new Set(Search.getFavorites());

            const filterRarityFromEl = qs('.main .search-bar .filter select.rarity[name="rarity-from"]') as HTMLSelectElement | null;
            const filterRarityToEl = qs('.main .search-bar .filter select.rarity[name="rarity-to"]') as HTMLSelectElement | null;
            const parsedRarityFrom = filterRarityFromEl ? parseInt(filterRarityFromEl.value, 10) : 0;
            const parsedRarityTo = filterRarityToEl ? parseInt(filterRarityToEl.value, 10) : 5;
            const filterRarityFrom = Number.isFinite(parsedRarityFrom) ? parsedRarityFrom : 0;
            const filterRarityTo = Number.isFinite(parsedRarityTo) ? parsedRarityTo : 5;
            const filterLevelMin = parseOptionalNonNegativeInt((qs('.main .search-bar .filter input[name="level-min"]') as HTMLInputElement | null)?.value);
            const filterLevelMax = parseOptionalNonNegativeInt((qs('.main .search-bar .filter input[name="level-max"]') as HTMLInputElement | null)?.value);
            const dealsLevelMin = parseOptionalNonNegativeInt(dealsCfg.levelMin);
            const dealsLevelMax = parseOptionalNonNegativeInt(dealsCfg.levelMax);

            const effectiveLevelMin = (filterLevelMin !== undefined && dealsLevelMin !== undefined)
                ? Math.max(filterLevelMin, dealsLevelMin)
                : (filterLevelMin ?? dealsLevelMin);
            const effectiveLevelMax = (filterLevelMax !== undefined && dealsLevelMax !== undefined)
                ? Math.min(filterLevelMax, dealsLevelMax)
                : (filterLevelMax ?? dealsLevelMax);

            const overrides: Items.SearchOverrides = {
                ignoreCategory: !dealsCategoryScoped,
                ignoreText: false,
                ignoreEra: false,
                useVariants: true,
                rarityFrom: Math.max(filterRarityFrom, dealsCfg.rarityFrom),
                rarityTo: Math.min(filterRarityTo, dealsCfg.rarityTo),
                levelMin: effectiveLevelMin,
                levelMax: effectiveLevelMax,
                alwaysIncludeKeys: dealsCfg.includeFavorites && favoritesSet.size > 0 ? favoritesSet : undefined,
            };
            const matchedItems = await Items.search(
                favoritesOnly ? Items.SearchMode.Favorites : Items.SearchMode.Normal,
                overrides,
            );
            if (searchSeq !== activeSearchSeq) return;
            itemsList = await Auctions.hydrateList(
                matchedItems,
                {arbitrage: Search.isArbitrageMode(), regionMedian: false},
            );
            if (searchSeq !== activeSearchSeq) return;
            const dealsResult = await findDeals(itemsList, dealsCfg, favoritesSet);
            if (searchSeq !== activeSearchSeq) return;
            itemsList = dealsResult.items;
            my.dealsMeta = dealsResult.meta;
        } else {
            itemsList = await Auctions.hydrateList(
                await Items.search(favoritesOnly ? Items.SearchMode.Favorites : Items.SearchMode.Normal),
                {arbitrage: Search.isArbitrageMode(), regionMedian: isPaid() && getRegionMedianControl().checked},
            );
            if (searchSeq !== activeSearchSeq) return;
        }

        await showItemList(itemsList, hasSearchText || favoritesOnly, dealsOnly, searchSeq, dealsOnly && !dealsCategoryScoped);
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
        const nowFav = pos < 0;
        if (pos >= 0) {
            favorites.splice(pos, 1);
        } else {
            favorites.push(itemKeyString);
        }
        const syncEl = (el: HTMLElement) => {
            if (nowFav) {
                el.dataset.favorite = '1';
            } else {
                delete el.dataset.favorite;
            }
        };
        if (favSpan) {
            syncEl(favSpan);
        }
        qsa('.main .search-result-target span.favorite').forEach(el => {
            if ((el as HTMLElement).dataset.itemKey === itemKeyString) {
                syncEl(el as HTMLElement);
            }
        });
        setFavorites(favorites);
    },
};
export default Search;

/**
 * Sorts the result table by the given column.
 */
function sortRowsArray(rows: SortRow[], columnPos: SortableColumn, dir: SortDirection, hasDetail: boolean) {
    rows.sort(function (a, b) {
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
        rows.reverse();
    }
}

function updateDealsSectionHeaderVisual(section: DealsSection, collapsed: boolean) {
    const headerTr = section.headerTr;
    if (!headerTr) {
        return;
    }
    if (collapsed) {
        headerTr.dataset.collapsed = '1';
    } else {
        delete headerTr.dataset.collapsed;
    }
    const chevron = headerTr.querySelector('.deals-section-chevron');
    if (chevron) {
        chevron.textContent = collapsed ? '▸' : '▾';
    }
}

function renderDealsSectionRows(section: DealsSection, tbody: HTMLTableSectionElement, collapsed: boolean, colSpan: number) {
    const headerTr = section.headerTr;
    if (!headerTr || headerTr.parentNode !== tbody) {
        return;
    }
    // Remove any existing rows belonging to this section.
    let cursor = headerTr.nextElementSibling;
    while (cursor && !cursor.classList.contains('deals-section-header')) {
        const next = cursor.nextElementSibling;
        if (cursor.classList.contains('result') || cursor.classList.contains('deals-section-more')) {
            tbody.removeChild(cursor);
        }
        cursor = next;
    }

    updateDealsSectionHeaderVisual(section, collapsed);
    if (collapsed) {
        return;
    }

    const favorites = Search.getFavorites();
    const insertBeforeNode = headerTr.nextSibling;
    const limit = Math.min(MAX_RESULTS_SHOWN, section.rows.length);
    for (let x = 0; x < limit; x++) {
        let tr = section.rows[x][0];
        if (typeof tr === 'function') {
            tr = tr(favorites);
            section.rows[x][0] = tr;
        }
        tbody.insertBefore(tr, insertBeforeNode);
    }
    if (section.rows.length > MAX_RESULTS_SHOWN) {
        const moreTr = ce(
            'tr',
            {className: 'message deals-section-more'},
            ce('td', {colSpan}, ct(`Mostrando los primeros ${MAX_RESULTS_SHOWN.toLocaleString()} de ${section.rows.length.toLocaleString()} deals en ${section.name}.`)),
        );
        tbody.insertBefore(moreTr, insertBeforeNode);
    }
}

function renderGroupedDealsTbody(tbody: HTMLTableSectionElement, sections: DealsSection[], colSpan: number) {
    const topMessages = Array.from(tbody.querySelectorAll(':scope > tr.message:not(.deals-section-more)'));
    ee(tbody);
    topMessages.forEach(tr => tbody.appendChild(tr));

    const collapsedSet = getDealsCollapsedSet(Realms.getCurrentProduct());
    for (const section of sections) {
        const isCollapsed = collapsedSet.has(section.key);
        if (!section.headerTr) {
            const td = ce('td', {colSpan});
            td.appendChild(ce('span', {className: 'deals-section-chevron'}, ct(isCollapsed ? '▸' : '▾')));
            if (section.isFavorites) {
                td.appendChild(ce('span', {className: 'deals-section-star'}, ct('★')));
            }
            td.appendChild(ct(section.name));
            td.appendChild(ce('span', {className: 'deals-section-count'}, ct(`(${section.rows.length.toLocaleString()})`)));

            const headerTr = ce('tr', {
                className: 'deals-section-header' + (section.isFavorites ? ' deals-section-favorites' : ''),
                dataset: {sectionKey: section.key},
            }, td);
            headerTr.addEventListener('click', () => {
                const nowCollapsed = toggleDealsSectionCollapsed(section.key);
                renderDealsSectionRows(section, tbody, nowCollapsed, colSpan);
                updateDeltaTimestamps();
            });
            section.headerTr = headerTr;
        }
        tbody.appendChild(section.headerTr);
        renderDealsSectionRows(section, tbody, isCollapsed, colSpan);
    }

    updateDeltaTimestamps();
}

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

    headerTd.dataset.sort = dir;

    if (my.dealsSections) {
        const colSpan = headerTr.children.length;
        for (const section of my.dealsSections) {
            sortRowsArray(section.rows, columnPos, dir, hasDetail);
        }
        renderGroupedDealsTbody(tbody, my.dealsSections, colSpan);
        return;
    }

    if (headerTd.dataset.colName !== 'vendor-profit' && !my.dealsFlat && !my.neutralFlipMeta) {
        setPreferredSort(columnPos, dir);
    }
    sortRowsArray(my.rows, columnPos, dir, hasDetail);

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

function createOpenDealsButton(): HTMLButtonElement {
    const btn = ce('button', {type: 'button', className: 'scan-open-inline'}, ct('Ajustar Deals'));
    btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        document.dispatchEvent(new CustomEvent('undermine:open-deals'));
    });

    return btn;
}

function createOpenNeutralFlipButton(): HTMLButtonElement {
    const btn = ce('button', {type: 'button', className: 'scan-open-inline'}, ct('Ajustar Flip'));
    btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        document.dispatchEvent(new CustomEvent('undermine:open-neutral-flip'));
    });

    return btn;
}

function createScanBothHousesButton(buyRealm: Types.Realm, sellRealm: Types.Realm): HTMLButtonElement {
    const btn = ce('button', {type: 'button', className: 'scan-open-inline'}, ct('Escanear ambas casas'));
    btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        void startScanForBothFlipHouses(buyRealm, sellRealm);
    });

    return btn;
}

function createNeutralFlipRow(
    item: Types.PricedItem,
    tbody: HTMLTableSectionElement,
    meta: NeutralFlipSearchMeta,
    wowheadDomain: string,
    favorites: Types.ItemKeyString[],
): HTMLTableRowElement {
    const suffix = item.bonusSuffix ? Items.getSuffix(item.id, item.bonusSuffix) : undefined;
    const buyPrice = item.flipBuyPrice ?? item.price ?? 0;
    const sellPrice = item.flipSellPrice ?? 0;
    const netSell = item.flipNetSell ?? sellPrice;
    const profit = item.flipProfit ?? 0;
    const marginPct = item.flipMarginPct ?? 0;
    const cutPct = item.flipCutPct ?? meta.cutPct;
    const buyQty = item.flipBuyQty ?? item.quantity ?? 0;
    const sellQty = item.flipSellQty ?? 0;

    const tr: HTMLTableRowElement = document.createElement('tr');
    tr.addEventListener('mouseenter', onRowEnter);
    tr.addEventListener('mouseleave', onRowLeave);
    tr.classList.add('result', 'neutral-flip-row');

    // BUY PRICE
    {
        const td = document.createElement('td');
        td.className = 'price flip-buy';
        td.appendChild(priceElement(buyPrice));

        const rowLink = document.createElement('a') as WowheadAnchor;
        const fixes: ((html: string, type: number, typeId: string, element: HTMLAnchorElement) => string)[] = [];
        const profitLine = `${profit >= 0 ? '+' : '-'}${formatMoneyPlain(profit)} (${formatFlipMarginPct(marginPct)})`;
        fixes.push(html => html + `<div class="q2">Flip: Comprar ${formatMoneyPlain(buyPrice)} → Vender ${formatMoneyPlain(sellPrice)} (neto ${formatMoneyPlain(netSell)} tras ${cutPct}%) = ${profitLine}</div>`);

        if (canHover()) {
            if (item.id === ITEM_PET_CAGE) {
                rowLink.dataset.wowhead = `npc=${item.npc}&domain=${wowheadDomain}`;
            } else {
                rowLink.dataset.wowhead = `item=${item.id}&domain=${wowheadDomain}`;
                if (item.bonusLevel) {
                    rowLink.dataset.wowhead += `&ilvl=${item.bonusLevel}`;
                    fixes.push(html => html.replace(/[^<>]*<!--rlvl-->\d+[^<>]*(<br>)?/, ''));
                }
                if (suffix && suffix.bonus) {
                    rowLink.dataset.wowhead += `&bonus=${suffix.bonus}`;
                }
            }
        }
        rowLink.href = '#' + Hash.getItemDetailHash(item, meta.buyRealm);
        rowLink.addEventListener('click', event => {
            event.preventDefault();
            Detail.show(Auctions.strip(item), meta.buyRealm);
        });
        fixes.push(html => {
            const div = ce('div', {className: 'q2'}, ce('br'));
            div.appendChild(ct(my.clickForDetailsText));
            return html + div.outerHTML;
        });
        rowLink._fixTooltip = (html: string, type: number, typeId: string, element: HTMLAnchorElement): string =>
            fixes.reduce((acc, cb) => cb(acc, type, typeId, element), html);
        td.appendChild(rowLink);
        tr.appendChild(td);
    }

    // NAME
    let displayItemName = item.name;
    {
        let itemName = item.name;
        if (suffix) {
            itemName += ` ${suffix.name}`;
        }
        tr.dataset.copyName = itemName;
        if (item.bonusLevel && item.id !== ITEM_PET_CAGE) {
            itemName += ` (${item.bonusLevel})`;
        }
        displayItemName = itemName;
        const td = document.createElement('td');
        td.className = 'name';
        if (item.side === Side.Alliance) {
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.src = Items.getIconUrl('ui_allianceicon', Items.IconSize.Large);
            img.classList.add('icon');
            td.appendChild(img);
            td.dataset.sideIcon = '1';
            tbody.dataset.sideIcon = '1';
        } else if (item.side === Side.Horde) {
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.src = Items.getIconUrl('ui_hordeicon', Items.IconSize.Medium);
            img.classList.add('icon');
            td.appendChild(img);
            td.dataset.sideIcon = '1';
            tbody.dataset.sideIcon = '1';
        }
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = Items.getIconUrl(item.icon, Items.IconSize.Medium);
        img.classList.add('icon');
        td.appendChild(img);

        const span = document.createElement('span');
        span.className = 'q' + item.quality;
        span.appendChild(ct(itemName));
        td.appendChild(span);
        tr.appendChild(td);
    }

    // SELL PRICE
    {
        const td = document.createElement('td');
        td.className = 'price flip-sell';
        td.title = `Venta bruta: ${formatMoneyPlain(sellPrice)} · Neto tras corte ${cutPct}%: ${formatMoneyPlain(netSell)}`;
        td.appendChild(priceElement(sellPrice));
        tr.appendChild(td);
    }

    // NET PROFIT & MARGIN
    {
        const td = document.createElement('td');
        td.className = 'flip-profit' + (profit < 0 ? ' flip-profit-neg' : '');
        if (profit < 0) {
            td.appendChild(ce('span', {className: 'flip-neg-sign'}, ct('-')));
        }
        td.appendChild(priceElement(Math.abs(profit), true));
        const marginText = formatFlipMarginPct(marginPct);
        if (marginText) {
            td.appendChild(ce('span', {className: 'flip-margin-badge' + (profit < 0 ? ' neg' : '')}, ct(marginText)));
        }
        tr.appendChild(td);
    }

    // STOCK (Buy / Sell) + FAVORITE
    {
        const td = document.createElement('td');
        td.className = 'quantity flip-stock';
        const stockText = `${buyQty.toLocaleString()} / ${sellQty.toLocaleString()}`;
        if (canHover() && (buyQty > 0 || sellQty > 0)) {
            const trigger = ce('span', {className: 'quantity-trigger'}, ct(stockText));
            trigger.tabIndex = 0;
            bindNeutralFlipTiersHover(trigger, item, displayItemName, meta, buyPrice, buyQty, sellPrice, sellQty);
            td.appendChild(trigger);
        } else {
            td.title = `Disponible en compra: ${buyQty.toLocaleString()} · En venta: ${sellQty.toLocaleString()}`;
            td.appendChild(ct(stockText));
        }

        const itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
        const favSpan = document.createElement('span');
        favSpan.className = 'favorite';
        favSpan.dataset.itemKey = itemKey;
        if (favorites.includes(itemKey)) {
            favSpan.dataset.favorite = '1';
        }
        favSpan.addEventListener('click', Search.toggleFavorite.bind(self, itemKey, favSpan));
        td.appendChild(favSpan);
        tr.appendChild(td);
    }

    return tr;
}

async function showNeutralFlipList(
    itemsList: Types.PricedItem[],
    meta: NeutralFlipSearchMeta,
    searchSeq?: number,
) {
    if (searchSeq !== undefined && searchSeq !== activeSearchSeq) {
        return;
    }

    my.clickForDetailsText = getProductGlobalStrings()[GlobalString.ClickToViewDetails];
    const wowheadDomain = getWowheadDomain();

    const parent = qs('.main .search-result-target') as HTMLDivElement;
    const searchResultTargetParent = parent.parentNode as HTMLDivElement;
    delete searchResultTargetParent.dataset.withMedian;
    delete searchResultTargetParent.dataset.withVendorProfit;
    ee(parent);

    const table = ce('table', {className: 'neutral-flip-table'});
    parent.appendChild(table);
    const thead = ce('thead');
    table.appendChild(thead);

    const headerTr = ce('tr');
    thead.appendChild(headerTr);

    const colDefs: Array<{pos: SortableColumn; name: string; label: string}> = [
        {pos: 1, name: 'flip-buy', label: 'Comprar'},
        {pos: 2, name: 'name', label: 'Name'},
        {pos: 3, name: 'flip-sell', label: 'Vender'},
        {pos: 4, name: 'flip-profit', label: 'Profit neto'},
        {pos: 5, name: 'flip-stock', label: 'Stock (C/V)'},
    ];
    for (const col of colDefs) {
        const td = ce('td', {dataset: {colPos: col.pos, colName: col.name}}, ct(col.label));
        td.addEventListener('click', columnSort.bind(null, td));
        headerTr.appendChild(td);
    }
    const colSpan = colDefs.length;

    const tbody = ce('tbody');
    table.appendChild(tbody);

    my.rows = [];
    my.dealsSections = undefined;

    const groupByCategory = !meta.categoryScoped;
    const favoritesSet = groupByCategory ? new Set(Search.getFavorites()) : undefined;
    const favoriteRows: SortRow[] = [];
    const rowsByClass = new Map<number, SortRow[]>();

    for (const item of itemsList) {
        const suffix = item.bonusSuffix ? Items.getSuffix(item.id, item.bonusSuffix) : undefined;
        const buildSortRow = (): SortRow => {
            let sortName = item.name;
            if (suffix) {
                sortName += ' ' + suffix.name;
            }
            if (item.bonusLevel && item.id !== ITEM_PET_CAGE) {
                sortName += ' (' + item.bonusLevel.toString().padStart(4, '0') + ')';
            }
            return [
                createNeutralFlipRow.bind(null, item, tbody, meta, wowheadDomain),
                item.flipBuyPrice ?? item.price ?? 0,
                sortName,
                item.flipSellPrice ?? 0,
                item.flipProfit ?? 0,
                item.flipBuyQty ?? item.quantity ?? 0,
            ];
        };

        const sortRow = buildSortRow();
        my.rows.push(sortRow);

        if (groupByCategory) {
            const cls = item['class'];
            let bucket = rowsByClass.get(cls);
            if (!bucket) {
                bucket = [];
                rowsByClass.set(cls, bucket);
            }
            bucket.push(sortRow);

            const itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
            if (favoritesSet?.has(itemKey)) {
                favoriteRows.push(buildSortRow());
            }
        }
    }

    if (groupByCategory && my.rows.length > 0) {
        const sections: DealsSection[] = [];
        if (favoriteRows.length > 0) {
            sections.push({
                key: 'favorites',
                name: 'Favoritos',
                isFavorites: true,
                rows: favoriteRows,
            });
        }
        const topCategories = Categories.getTopLevelCategories();
        for (const cat of topCategories) {
            const bucket = rowsByClass.get(cat.classId);
            if (bucket && bucket.length > 0) {
                sections.push({
                    key: String(cat.classId),
                    name: cat.name,
                    rows: bucket,
                });
                rowsByClass.delete(cat.classId);
            }
        }
        for (const [cls, bucket] of rowsByClass.entries()) {
            if (bucket.length > 0) {
                sections.push({
                    key: String(cls),
                    name: `Otros (${cls})`,
                    rows: bucket,
                });
            }
        }
        my.dealsSections = sections;
    }

    const buyLabel = meta.buyRealm.faction ? SIDE_LABELS[meta.buyRealm.faction as FlipHouseSide] : meta.buyRealm.name;
    const sellLabel = meta.sellRealm.faction ? SIDE_LABELS[meta.sellRealm.faction as FlipHouseSide] : meta.sellRealm.name;

    if (my.rows.length === 0) {
        const td = ce('td', {colSpan});
        tbody.appendChild(ce('tr', {className: 'message neutral-flip-banner'}, td));
        if (!Items.hasCatalogData()) {
            td.appendChild(ct('Faltan los datos del catálogo de WoW Forever (frontend/json/forever/).'));
        } else if (!meta.buyHasData || !meta.sellHasData) {
            const missing: string[] = [];
            if (!meta.buyHasData) missing.push(`${meta.rulesetLabel} ${buyLabel}`);
            if (!meta.sellHasData) missing.push(`${meta.rulesetLabel} ${sellLabel}`);
            td.appendChild(ct(`Faltan datos escaneados para ${missing.join(' y ')} en la ruta ${buyLabel} → ${sellLabel}. `));
            td.appendChild(createScanBothHousesButton(meta.buyRealm, meta.sellRealm));
            td.appendChild(ct(' '));
            td.appendChild(createOpenNeutralFlipButton());
        } else if (meta.usePersonalList && meta.personalCount === 0) {
            td.appendChild(ct('Activaste "Solo mi lista personal", pero tu lista está vacía. Agrega IDs o nombres en el panel Flip Neutral. '));
            td.appendChild(createOpenNeutralFlipButton());
        } else {
            const extra = meta.combinedWithDeals ? ' (con filtros de Modo Deals activos)' : '';
            td.appendChild(ct(`No se encontraron flips rentables en ${meta.rulesetLabel}: ${buyLabel} → ${sellLabel} (corte ${meta.cutPct}%)${extra} con los filtros actuales. `));
            td.appendChild(createOpenNeutralFlipButton());
        }
    } else {
        const bannerTd = ce('td', {colSpan});
        const bannerWrap = ce('div', {className: 'nf-banner-inner'});
        bannerWrap.appendChild(ce('span', {className: 'nf-banner-pill nf-banner-route'}, ct(`${meta.rulesetLabel}: ${buyLabel} → ${sellLabel}`)));
        bannerWrap.appendChild(ce('span', {className: 'nf-banner-pill'}, ct(`Corte venta: ${meta.cutPct}%`)));
        bannerWrap.appendChild(ce('span', {className: 'nf-banner-pill'}, ct(`${my.rows.length.toLocaleString()} ${my.rows.length === 1 ? 'flip' : 'flips'}`)));
        if (meta.combinedWithDeals) {
            bannerWrap.appendChild(ce('span', {className: 'nf-banner-pill nf-banner-deals'}, ct('Modo Deals combinado')));
        }
        if (meta.usePersonalList) {
            bannerWrap.appendChild(ce('span', {className: 'nf-banner-pill nf-banner-personal'}, ct(`Lista personal (${meta.personalCount})`)));
        }
        bannerWrap.appendChild(createOpenNeutralFlipButton());
        bannerTd.appendChild(bannerWrap);
        tbody.appendChild(ce('tr', {className: 'message neutral-flip-banner'}, bannerTd));

        if (!groupByCategory && my.rows.length > MAX_RESULTS_SHOWN) {
            tbody.appendChild(ce('tr', {className: 'message'}, ce('td', {colSpan}, ct(
                `${my.rows.length.toLocaleString()} flips encontrados. Mostrando los primeros ${MAX_RESULTS_SHOWN.toLocaleString()}.`,
            ))));
        }

        // Default sort: Net Profit descending (colPos 4).
        const sortTd = thead.querySelector('td[data-col-pos="4"]') as HTMLTableCellElement;
        if (sortTd) {
            sortTd.dataset.sort = SortDirection.Ascending; // flips to Descending on click
            sortTd.dispatchEvent(new MouseEvent('click'));
        }
    }

    parent.scrollTop = 0;
}

/**
 * Creates a search result row.
 */
function createRow(
    item: Types.PricedItem,
    tbody: HTMLTableSectionElement,
    detailColumn: DetailColumn|undefined,
    vendorFlip: boolean,
    showVendorProfit: boolean,
    vendorProfit: Types.Money,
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
            if (!restricted && vendorFlip && vendorProfit > 0) {
                const pctText = formatVendorProfitPercent(vendorProfit, price);
                const profitSummary = `+${formatMoneyPlain(vendorProfit)}${pctText ? ` ${pctText}` : ''}`;
                fixes.push(html => html + `<div class="q2">Vendor profit: ${profitSummary}</div>`);
            } else if (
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
    let displayItemName = item.name;
    {
        let itemName = item.name;
        if (suffix) {
            itemName += ` ${suffix.name}`;
        }
        if (!restrictedName) {
            tr.dataset.copyName = itemName;
        }
        if (item.bonusLevel && item.id !== ITEM_PET_CAGE && !(detailColumn && detailColumn.prop === 'itemLevel')) {
            itemName += ` (${item.bonusLevel})`;
        }
        displayItemName = itemName;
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
    // PERCENTAGE (Deals mode) + QUANTITY (Available)
    //
    if (showingDeals) {
        tr.appendChild(td = document.createElement('td'));
        td.className = 'price-percentage';
        item.regionMedian && td.appendChild(
            restricted ? createRestricted(ct('67%')) : ct(Math.round(item.price / item.regionMedian * 100) + '%')
        );
    }

    if (restricted) {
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
        const qtyText = quantity.toLocaleString() + (arbitrage ? '%' : '');
        if (!arbitrage && !restricted && quantity > 0 && canHover()) {
            const trigger = ce('span', {className: 'quantity-trigger'}, ct(qtyText));
            trigger.tabIndex = 0;
            bindSingleHouseTiersHover(trigger, item, displayItemName, item.price, quantity);
            td.appendChild(trigger);
        } else {
            td.appendChild(ct(qtyText));
        }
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
        favSpan.dataset.itemKey = itemKey;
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

    //
    // VENDOR PROFIT
    //
    if (showVendorProfit) {
        tr.appendChild(td = document.createElement('td'));
        td.className = 'vendor-profit';
        if (restricted) {
            td.appendChild(createRestricted(priceElement(123456, true)));
        } else if (vendorProfit > 0) {
            td.appendChild(priceElement(vendorProfit, true));
            const pctText = formatVendorProfitPercent(vendorProfit, item.price);
            if (pctText) {
                td.appendChild(ce('span', {className: 'vendor-profit-pct'}, ct(pctText)));
            }
        }
    }

    return tr;
}

/**
 * Empty the item list. This is done separately from showing the list so we can ensure old results are wiped out
 * while we build a new long list.
 */
function emptyItemList() {
    hideTiersTooltip();
    activeSearchSeq++;
    (qs('.main .welcome') as HTMLElement).style.display = 'none';
    ee(qs('.main .search-result-target') as HTMLElement);
    my.rows = [];
    my.dealsSections = undefined;
    my.dealsMeta = undefined;
    my.neutralFlipMeta = undefined;
    my.hash = undefined;
    my.hashRealm = undefined;
    Search.setHash();
}

/**
 * Returns a list of items which are deals from the given list of priced items, applying Deals panel filters.
 */
async function findDeals(
    itemsList: Types.PricedItem[],
    dealsCfg: ResolvedDealsFilterSettings,
    favoritesSet: Set<Types.ItemKeyString>,
): Promise<{items: Types.PricedItem[]; meta: DealsSearchMeta}> {
    const region = Realms.getCurrentRegion();
    const product = Realms.getCurrentProduct();
    // Items must be in stock; skip region-wide commodities (Retail), but include per-house commodities in Forever.
    itemsList = itemsList.filter(pricedItem =>
        pricedItem.quantity > 0 && !Auctions.isRegionalCommodity(pricedItem, region)
    );

    const medianMinCopper = parseOptionalNonNegativeGoldToCopper(dealsCfg.medianMin);
    const medianMaxCopper = parseOptionalNonNegativeGoldToCopper(dealsCfg.medianMax);
    const legacyFloorGold = product === Types.Product.Forever ? 5 : 150;
    const neededFloorGold = (dealsCfg.includeFavorites && favoritesSet.size > 0)
        ? 0
        : ((medianMinCopper ?? 0) / COPPER_GOLD);

    let staleFloorGold: number | null = null;
    try {
        const status = await ScanState.getStatus(region);
        const generatedFloor = status?.coverage?.dealsMinMedianGold ?? legacyFloorGold;
        const needsFormatUpgrade = !!status?.coverage?.needsDealsRebuild;
        const needsFloorRebuild = neededFloorGold < generatedFloor;
        if ((status?.coverage?.scanned ?? 0) > 0 && (needsFormatUpgrade || needsFloorRebuild)) {
            if (!status.running && !status.clearing) {
                const target = qs('.main .search-result-target') as HTMLDivElement | null;
                if (target) {
                    ee(target);
                    const msg = needsFormatUpgrade
                        ? 'Actualizando índice de deals a precisión exacta en copper...'
                        : `Reconstruyendo índice de deals para incluir medianas menores a ${generatedFloor}g...`;
                    target.appendChild(ce(
                        'table',
                        {},
                        ce('tbody', {}, ce(
                            'tr',
                            {className: 'message no-data-banner'},
                            ce('td', {}, ct(msg)),
                        )),
                    ));
                }
                try {
                    await ScanState.rebuildDeals(region);
                    Auctions.invalidateCaches();
                } catch (e) {
                    if (needsFloorRebuild) {
                        staleFloorGold = generatedFloor;
                    }
                } finally {
                    if (target) {
                        ee(target);
                    }
                }
            } else if (needsFloorRebuild) {
                staleFloorGold = generatedFloor;
            }
        }
    } catch (e) {
        // Status endpoint unavailable; proceed with existing deals-*.bin.
    }

    const dealsData = await Auctions.getDeals();
    const totalIndexed = Object.keys(dealsData.items).length;

    itemsList = itemsList.filter(item => {
        const itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
        const deal = dealsData.items[itemKey];
        if (!deal || item.price > deal.dealPrice) {
            return false;
        }

        // Normally, the region median is taken from realms which currently have quantity > 0. This region
        // median comes from all realms which ever offered the item, including those with 0 quantity.
        item.regionMedian = deal.regionMedian;

        if (dealsCfg.includeFavorites && favoritesSet.has(itemKey)) {
            return true;
        }
        if (medianMinCopper !== undefined && item.regionMedian < medianMinCopper) {
            return false;
        }
        if (medianMaxCopper !== undefined && item.regionMedian > medianMaxCopper) {
            return false;
        }

        return true;
    });

    return {
        items: itemsList,
        meta: {totalIndexed, staleFloorGold},
    };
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
    return [1, 2, 3, 4, 5, 6].includes(value);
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
async function showItemList(
    itemsList: Types.PricedItem[],
    includeNeverSeen: boolean,
    showingDeals: boolean,
    searchSeq?: number,
    groupDeals: boolean = showingDeals,
) {
    const paid = isPaid();
    const detailColumn = showingDeals ? undefined : Categories.getDetailColumn();
    const arbitrage = Search.isArbitrageMode();
    const showOutOfStock = !paid || !arbitrage && (qs('.main .search-bar .filter [name="out-of-stock"]') as HTMLInputElement).checked;
    const vendorFlip = paid && !arbitrage && (qs('.main .search-bar .filter [name="vendor-flip"]') as HTMLInputElement).checked;
    const vendorProfitMinRaw = (qs('.main .search-bar .filter input[name="vendor-profit-min"]') as HTMLInputElement | null)?.value;
    const vendorProfitMinCopper = vendorFlip ? (parseOptionalNonNegativeGoldToCopper(vendorProfitMinRaw) ?? 0) : 0;
    const showVendorProfit = vendorFlip;
    syncVendorProfitFilterState();
    const bonusStat = showingDeals ? undefined : Categories.getBonusStat();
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

    if (searchSeq !== undefined && searchSeq !== activeSearchSeq) {
        return;
    }

    const parent = qs('.main .search-result-target') as HTMLDivElement;
    const searchResultTargetParent = parent.parentNode as HTMLDivElement;
    ee(parent);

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
    const dealsExtraColOffset = showingDeals ? 1 : 0;
    if (showingDeals) {
        tr.appendChild(td = ce(
            'td',
            {dataset: {colPos: 3 + detailColumnOffset, colName: 'price-percentage'}},
            ct('% of Region'),
        ));
        colSpan++;
        td.addEventListener('click', columnSort.bind(null, td));
    }
    tr.appendChild(td = ce(
        'td',
        {dataset: {colPos: 3 + detailColumnOffset + dealsExtraColOffset, colName: 'quantity'}},
        ct('Available'),
    ));
    colSpan++;
    td.addEventListener('click', columnSort.bind(null, td));

    delete searchResultTargetParent.dataset.withMedian;
    if (hasRegionMedian) {
        searchResultTargetParent.dataset.withMedian = '1';
        tr.appendChild(td = ce(
            'td',
            {dataset: {colPos: 4 + detailColumnOffset + dealsExtraColOffset, colName: 'median'}},
            ct('Region Median'),
        ));
        colSpan++;
        td.addEventListener('click', columnSort.bind(null, td));
    }

    delete searchResultTargetParent.dataset.withVendorProfit;
    let vendorProfitColPos: SortableColumn | undefined;
    if (showVendorProfit) {
        searchResultTargetParent.dataset.withVendorProfit = '1';
        vendorProfitColPos = (4 + detailColumnOffset + dealsExtraColOffset + (hasRegionMedian ? 1 : 0)) as SortableColumn;
        tr.appendChild(td = ce(
            'td',
            {dataset: {colPos: vendorProfitColPos, colName: 'vendor-profit'}},
            ct('Vendor Profit'),
        ));
        colSpan++;
        td.addEventListener('click', columnSort.bind(null, td));
    }

    my.rows = [];
    my.dealsSections = undefined;
    let shownHasMissingCommodity = false;
    const tbody = ce('tbody');
    table.appendChild(tbody);
    const dealsFavoritesSet = showingDeals && groupDeals ? new Set(Search.getFavorites()) : undefined;
    const dealsFavoriteRows: SortRow[] = [];
    const dealsRowsByClass = new Map<number, SortRow[]>();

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
        const vendorPrice = vendorFlip ? Items.getVendorSellPrice(item) : 0;
        const vendorProfit = (vendorFlip && !noData && (item.price || 0) > 0 && vendorPrice > item.price)
            ? (vendorPrice - item.price)
            : 0;
        if (vendorFlip) {
            if (vendorProfit <= 0 || (vendorProfitMinCopper > 0 && vendorProfit < vendorProfitMinCopper)) {
                continue;
            }
        }
        if (!arbitrage && isCommodity && !hasCommodityData && noData) {
            shownHasMissingCommodity = true;
        }

        const suffix = item.bonusSuffix ? Items.getSuffix(item.id, item.bonusSuffix) : undefined;

        const buildSortRow = (): SortRow => {
            const row: SortRow = [
                createRow.bind(null, item, tbody, detailColumn, vendorFlip, showVendorProfit, vendorProfit, showingDeals, hasRegionMedian, arbitrage, restricted, wowheadDomain, hasRealmData, hasCommodityData, hasArbitrageData),
                0, // Price
                '', // Name
            ];

            // PRICE
            row[Column.Price] = restricted ? 0 : (item.price || 0);

            // NAME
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
                row[Column.Name] = itemName;
            }

            // DETAIL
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
                row.push(value);
            }

            // PERCENTAGE (Deals mode) + QUANTITY (Available)
            if (showingDeals) {
                row.push(restricted ? 0 : (item.price / (item.regionMedian ?? 1)));
            }
            if (restricted) {
                row.push(0);
            } else {
                const quantity = item.quantity || 0;
                if (quantity === 0) {
                    row.push(quantity + item.snapshot / 10000000000000);
                } else {
                    row.push(quantity);
                }
            }

            // REGION MEDIAN
            if (hasRegionMedian) {
                row.push(restricted ? 0 : (item.regionMedian ?? 0));
            }

            // VENDOR PROFIT
            if (showVendorProfit) {
                row.push(restricted ? 0 : vendorProfit);
            }

            return row;
        };

        const sortRow = buildSortRow();
        my.rows.push(sortRow);

        if (showingDeals && groupDeals) {
            const cls = item['class'];
            let bucket = dealsRowsByClass.get(cls);
            if (!bucket) {
                bucket = [];
                dealsRowsByClass.set(cls, bucket);
            }
            bucket.push(sortRow);

            const itemKey = Items.stringifyKeyParts(item.id, item.bonusLevel, item.bonusSuffix);
            if (dealsFavoritesSet?.has(itemKey)) {
                // Separate row generator so the favorite row renders independently in Favoritos AND its category.
                dealsFavoriteRows.push(buildSortRow());
            }
        }
    }

    if (showingDeals && groupDeals && my.rows.length > 0) {
        const sections: DealsSection[] = [];
        if (dealsFavoriteRows.length > 0) {
            sections.push({
                key: 'favorites',
                name: 'Favoritos',
                isFavorites: true,
                rows: dealsFavoriteRows,
            });
        }
        const topCategories = Categories.getTopLevelCategories();
        for (const cat of topCategories) {
            const bucket = dealsRowsByClass.get(cat.classId);
            if (bucket && bucket.length > 0) {
                sections.push({
                    key: String(cat.classId),
                    name: cat.name,
                    rows: bucket,
                });
                dealsRowsByClass.delete(cat.classId);
            }
        }
        for (const [cls, bucket] of dealsRowsByClass.entries()) {
            if (bucket.length > 0) {
                sections.push({
                    key: String(cls),
                    name: `Otros (${cls})`,
                    rows: bucket,
                });
            }
        }
        my.dealsSections = sections;
    }

    if (my.rows.length === 0) {
        tbody.appendChild(ce('tr', {className: 'message'}, td = ce('td', {colSpan: colSpan})));
        if (!Items.hasCatalogData() && Realms.getCurrentProduct() === Types.Product.Forever) {
            td.appendChild(ct('Faltan los datos del catálogo de WoW Forever (frontend/json/forever/). Copia los archivos generados de Forever y recarga la página.'));
        } else if (showingDeals) {
            const totalIndexed = my.dealsMeta?.totalIndexed ?? 0;
            if (totalIndexed === 0) {
                td.appendChild(ct('No hay ofertas disponibles: aún no hay datos de subastas escaneados. Haz un nuevo escaneo en Scan. '));
                td.appendChild(createOpenScanButton());
            } else {
                const staleHint = my.dealsMeta?.staleFloorGold != null
                    ? ` (el índice actual conserva el piso anterior de ${my.dealsMeta.staleFloorGold}g hasta terminar el escaneo en curso)`
                    : '';
                td.appendChild(ct(`Ningún deal coincide con los filtros actuales del panel Deals${groupDeals ? '' : ' en esta categoría'} (${totalIndexed.toLocaleString()} ítems indexados en la región)${staleHint}. `));
                td.appendChild(createOpenDealsButton());
                td.appendChild(ct(' '));
                td.appendChild(createOpenScanButton());
            }
        } else if (arbitrage && !hasArbitrageData) {
            td.appendChild(ct('No hay datos de arbitraje guardados. Haz un nuevo escaneo en Scan para comparar precios entre mercados. '));
            td.appendChild(createOpenScanButton());
        } else if (itemsList.length > 0) {
            const noun = itemsList.length === 1 ? 'ítem del catálogo coincide' : 'ítems del catálogo coinciden';
            const hint = vendorFlip
                ? (vendorProfitMinCopper > 0
                    ? `ninguno tiene un profit por vendor de al menos ${formatMoneyPlain(vendorProfitMinCopper)}`
                    : 'ninguno está listado por debajo de su precio de venta a vendedor')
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
        if (showingDeals && my.dealsMeta?.staleFloorGold != null) {
            bannerText = `El índice de deals actual aún usa el mínimo anterior de ${my.dealsMeta.staleFloorGold}g (hay un escaneo en curso o no se pudo reconstruir ahora). Se actualizará automáticamente al finalizar el escaneo.`;
        } else if (arbitrage && !hasArbitrageData) {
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
        if (!showingDeals) {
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
        }
        if (showingDeals && !groupDeals && my.rows.length > MAX_RESULTS_SHOWN) {
            tbody.appendChild(ce('tr', {className: 'message'}, ce('td', {colSpan: colSpan}, ct(
                my.rows.length.toLocaleString() + ' deals found. Showing the first ' + MAX_RESULTS_SHOWN.toLocaleString() + '.',
            ))));
        }

        {
            const prefSort = showingDeals
                ? {columnPos: (3 + detailColumnOffset) as SortableColumn, dir: SortDirection.Ascending}
                : (showVendorProfit && vendorProfitColPos
                    ? {columnPos: vendorProfitColPos, dir: SortDirection.Descending}
                    : getPreferredSort());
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
