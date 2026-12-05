/**
 * Goblin Craft Forever workflow: craft-vs-buy, shopping split, Auctionator strings,
 * guided multi-alt steps, freshness checks.
 */

import Auctions from './Auctions';
import {stringifyKeyParts} from './Items';
import {
    formatHouseLabel,
    isCharacterEnabled,
    isProfessionVisible,
    resolveCraftContext,
    type CraftHouseKind,
    type CraftResolvedContext,
} from './CraftSettings';
import {loadCraftRecipes, type CraftRecipe} from './CraftRecipes';
import type {CraftCharacter} from './CraftExport';
import type {CraftStoredState} from './CraftStorage';
import type {CraftCartLine, CraftChainChoice, CraftShoppingMeta} from './CraftCart';
import * as Types from './Types';
import {MS_MINUTE} from './constants';

export const CRAFT_FRESHNESS_MS = 30 * MS_MINUTE;

type PriceMap = Map<number, {price: Types.Money; quantity: number; snapshot: number}>;

export type CraftBuySource = {
    kind: CraftHouseKind;
    realm: Types.Realm;
    cutPct: number;
    prices: PriceMap;
    snapshot: number;
};

export type CraftPriceContext = {
    context: CraftResolvedContext;
    buySources: CraftBuySource[];
    sellPrices: PriceMap;
    sellSnapshot: number;
    recipes: Map<number, CraftRecipe>;
    /** itemId → known craft that produces it (enabled characters only) */
    craftableByItem: Map<number, {recipe: CraftRecipe; character: CraftCharacter; professionName: string}>;
    bags: Map<number, number>;
};

export type CraftVsBuyOption = {
    itemId: number;
    itemName: string;
    need: number;
    ahUnit: Types.Money | null;
    ahTotal: Types.Money | null;
    ahHouse?: CraftHouseKind;
    craftUnit: Types.Money | null;
    craftTotal: Types.Money | null;
    craftCharacter?: string;
    craftCharacterClass?: string;
    craftSpellId?: number;
    suggested: CraftChainChoice;
    choice: CraftChainChoice;
};

export type CraftShoppingLine = {
    itemId: number;
    itemName: string;
    qty: number;
    unitPrice: Types.Money | null;
    house: CraftHouseKind;
    houseLabel: string;
};

export type CraftAuctionatorList = {
    house: CraftHouseKind;
    houseLabel: string;
    listName: string;
    lines: CraftShoppingLine[];
    caretString: string;
    classicString: string;
};

export type CraftGuidedStep = {
    id: string;
    text: string;
    characterName?: string;
    characterClass?: string;
    done?: boolean;
};

export type CraftFreshness = {
    exportStale: boolean;
    exportAgeMs: number | null;
    scanStale: boolean;
    scanAgeMs: number | null;
    shoppingStale: boolean;
    messages: string[];
};

export type CraftDetailModel = {
    spellId: number;
    recipe: CraftRecipe;
    characterName: string;
    characterClass: string;
    profession: string;
    reagents: Array<{
        itemId: number;
        name: string;
        need: number;
        owned: number;
        toBuy: number;
        ahUnit: Types.Money | null;
        ahHouse?: CraftHouseKind;
        chain?: CraftVsBuyOption;
    }>;
    craftCost: Types.Money | null;
    sellPrice: Types.Money | null;
    profitGross: Types.Money | null;
    profitAfterFees: Types.Money | null;
    recommended: Array<{spellId: number; itemName: string; characterName: string; characterClass: string; profit: Types.Money | null}>;
};

function itemKey(itemId: number): string {
    return stringifyKeyParts(itemId, 0, 0);
}

function buildPriceMap(state: Types.RealmState | undefined): PriceMap {
    const map: PriceMap = new Map();
    if (!state?.summary) {
        return map;
    }
    const snapshot = state.snapshot || 0;
    for (const [key, line] of Object.entries(state.summary)) {
        const id = parseInt(key.split('-')[0] || '', 10);
        if (!Number.isInteger(id) || id <= 0) {
            continue;
        }
        if (key === itemKey(id) || !map.has(id)) {
            map.set(id, {
                price: line.price || 0,
                quantity: line.quantity || 0,
                snapshot: line.snapshot || snapshot,
            });
        }
    }
    return map;
}

function aggregateBags(characters: CraftCharacter[]): Map<number, number> {
    const bags = new Map<number, number>();
    for (const character of characters) {
        for (const stack of character.bags || []) {
            bags.set(stack.itemId, (bags.get(stack.itemId) || 0) + (stack.count || 0));
        }
    }
    return bags;
}

function pickCheapest(
    itemId: number,
    buySources: CraftBuySource[],
): {kind: CraftHouseKind; unitPrice: Types.Money; quantity: number} | null {
    let best: {kind: CraftHouseKind; unitPrice: Types.Money; quantity: number} | null = null;
    for (const source of buySources) {
        const hit = source.prices.get(itemId);
        if (!hit || hit.price <= 0) {
            continue;
        }
        if (!best || hit.price < best.unitPrice) {
            best = {kind: source.kind, unitPrice: hit.price, quantity: hit.quantity};
        }
    }
    return best;
}

function leafCraftCost(
    recipe: CraftRecipe,
    buySources: CraftBuySource[],
    bags: Map<number, number>,
    qty: number,
): Types.Money | null {
    let total = 0;
    for (const reagent of recipe.reagents) {
        const need = reagent.count * qty;
        const owned = bags.get(reagent.id) || 0;
        // Bags are shared; for estimate don't mutate — treat owned as available once.
        const buyNeed = Math.max(0, need - owned);
        if (buyNeed <= 0) {
            continue;
        }
        const buy = pickCheapest(reagent.id, buySources);
        if (!buy) {
            return null;
        }
        total += buy.unitPrice * buyNeed;
    }
    return total;
}

/**
 * Load Forever buy/sell price maps + craftable intermediate index for workflow math.
 */
export async function loadCraftPriceContext(state: CraftStoredState): Promise<CraftPriceContext> {
    const context = resolveCraftContext(state.settings);
    const recipes = await loadCraftRecipes();
    const enabled = state.characters.filter(c => isCharacterEnabled(state.settings, c.name));
    const bags = aggregateBags(enabled);

    const buySources: CraftBuySource[] = [];
    for (const buy of context.buyRealms) {
        const realmState = await Auctions.getRealmStateFor(buy.realm).catch(() => undefined);
        buySources.push({
            kind: buy.kind,
            realm: buy.realm,
            cutPct: buy.cutPct,
            prices: buildPriceMap(realmState),
            snapshot: realmState?.snapshot || 0,
        });
    }

    let sellPrices: PriceMap = new Map();
    let sellSnapshot = 0;
    if (context.sellRealm) {
        const sellState = await Auctions.getRealmStateFor(context.sellRealm).catch(() => undefined);
        sellPrices = buildPriceMap(sellState);
        sellSnapshot = sellState?.snapshot || 0;
    }

    const craftableByItem = new Map<number, {recipe: CraftRecipe; character: CraftCharacter; professionName: string}>();
    for (const character of enabled) {
        for (const profession of character.professions) {
            if (!isProfessionVisible(state.settings, profession.id)) {
                continue;
            }
            for (const spellId of profession.knownRecipeIds || []) {
                const recipe = recipes.get(spellId);
                if (!recipe) {
                    continue;
                }
                if (!craftableByItem.has(recipe.itemId)) {
                    craftableByItem.set(recipe.itemId, {
                        recipe,
                        character,
                        professionName: profession.name || recipe.prof,
                    });
                }
            }
        }
    }

    return {context, buySources, sellPrices, sellSnapshot, recipes, craftableByItem, bags};
}

function resolveChoice(
    itemId: number,
    suggested: CraftChainChoice,
    choices: Record<string, CraftChainChoice>,
): CraftChainChoice {
    return choices[String(itemId)] || suggested;
}

export function buildCraftVsBuyOption(
    itemId: number,
    itemName: string,
    need: number,
    ctx: CraftPriceContext,
    choices: Record<string, CraftChainChoice>,
): CraftVsBuyOption | null {
    const craftable = ctx.craftableByItem.get(itemId);
    if (!craftable || need <= 0) {
        return null;
    }
    const ah = pickCheapest(itemId, ctx.buySources);
    const craftsNeeded = Math.ceil(need / Math.max(1, craftable.recipe.itemCount));
    const craftTotal = leafCraftCost(craftable.recipe, ctx.buySources, ctx.bags, craftsNeeded);
    const ahTotal = ah ? ah.unitPrice * need : null;
    let suggested: CraftChainChoice = 'buy';
    if (craftTotal !== null && ahTotal !== null) {
        suggested = craftTotal <= ahTotal ? 'craft' : 'buy';
    } else if (craftTotal !== null) {
        suggested = 'craft';
    }
    return {
        itemId,
        itemName,
        need,
        ahUnit: ah?.unitPrice ?? null,
        ahTotal,
        ahHouse: ah?.kind,
        craftUnit: craftTotal !== null ? Math.round(craftTotal / need) : null,
        craftTotal,
        craftCharacter: craftable.character.name,
        craftCharacterClass: craftable.character.class,
        craftSpellId: craftable.recipe.spell,
        suggested,
        choice: resolveChoice(itemId, suggested, choices),
    };
}

/**
 * Expand cart into net AH purchases (after bags + craft-yourself intermediates) split by house.
 */
export function buildShoppingPlan(
    state: CraftStoredState,
    ctx: CraftPriceContext,
): {
    lists: CraftAuctionatorList[];
    craftSteps: Array<{characterName: string; characterClass: string; itemName: string; spellId: number; qty: number}>;
    missing: string[];
} {
    const need = new Map<number, {qty: number; name: string}>();
    const craftSteps: Array<{characterName: string; characterClass: string; itemName: string; spellId: number; qty: number}> = [];
    const missing: string[] = [];
    const bags = new Map(ctx.bags);

    const addNeed = (itemId: number, qty: number, name: string) => {
        const prev = need.get(itemId);
        need.set(itemId, {qty: (prev?.qty || 0) + qty, name: prev?.name || name});
    };

    const expandRecipe = (recipe: CraftRecipe, times: number, depth: number) => {
        if (times <= 0 || depth > 6) {
            return;
        }
        for (const reagent of recipe.reagents) {
            let remaining = reagent.count * times;
            const owned = bags.get(reagent.id) || 0;
            const useBag = Math.min(owned, remaining);
            if (useBag > 0) {
                bags.set(reagent.id, owned - useBag);
                remaining -= useBag;
            }
            if (remaining <= 0) {
                continue;
            }
            const chain = buildCraftVsBuyOption(
                reagent.id,
                reagent.name || `Item ${reagent.id}`,
                remaining,
                ctx,
                state.chainChoices,
            );
            if (chain && chain.choice === 'craft' && chain.craftSpellId) {
                const craftsNeeded = Math.ceil(remaining / Math.max(1, ctx.craftableByItem.get(reagent.id)!.recipe.itemCount));
                const maker = ctx.craftableByItem.get(reagent.id)!;
                craftSteps.push({
                    characterName: maker.character.name,
                    characterClass: maker.character.class,
                    itemName: maker.recipe.itemName,
                    spellId: maker.recipe.spell,
                    qty: craftsNeeded,
                });
                expandRecipe(maker.recipe, craftsNeeded, depth + 1);
                continue;
            }
            addNeed(reagent.id, remaining, reagent.name || `Item ${reagent.id}`);
        }
    };

    for (const line of state.cart) {
        const recipe = ctx.recipes.get(line.spellId);
        if (!recipe) {
            missing.push(`${line.itemName} (unknown recipe)`);
            continue;
        }
        expandRecipe(recipe, line.qty, 0);
    }

    const byHouse = new Map<CraftHouseKind, CraftShoppingLine[]>();
    for (const [itemId, info] of need) {
        const buy = pickCheapest(itemId, ctx.buySources);
        if (!buy) {
            missing.push(info.name);
            // Still put on first selected buy house as unpriced guidance.
            const fallback = ctx.buySources[0];
            if (!fallback) {
                continue;
            }
            const list = byHouse.get(fallback.kind) || [];
            list.push({
                itemId,
                itemName: info.name,
                qty: info.qty,
                unitPrice: null,
                house: fallback.kind,
                houseLabel: formatHouseLabel(fallback.kind, ctx.context.normalFaction),
            });
            byHouse.set(fallback.kind, list);
            continue;
        }
        const list = byHouse.get(buy.kind) || [];
        list.push({
            itemId,
            itemName: info.name,
            qty: info.qty,
            unitPrice: buy.unitPrice,
            house: buy.kind,
            houseLabel: formatHouseLabel(buy.kind, ctx.context.normalFaction),
        });
        byHouse.set(buy.kind, list);
    }

    const lists: CraftAuctionatorList[] = [];
    for (const source of ctx.buySources) {
        const lines = (byHouse.get(source.kind) || []).sort((a, b) => a.itemName.localeCompare(b.itemName));
        if (!lines.length) {
            continue;
        }
        const short = source.kind === 'neutral'
            ? 'Blackwater'
            : (ctx.context.normalFaction === 'horde' ? 'Horde' : 'Alliance');
        const listName = `Goblin Craft ${short}`;
        const names = lines.map(l => l.itemName);
        lists.push({
            house: source.kind,
            houseLabel: formatHouseLabel(source.kind, ctx.context.normalFaction),
            listName,
            lines,
            caretString: [listName, ...names].join('^'),
            classicString: [`*** ${listName}`, ...names].join('\n'),
        });
    }

    return {lists, craftSteps, missing};
}

export function buildGuidedSteps(
    state: CraftStoredState,
    shopping: ReturnType<typeof buildShoppingPlan>,
    ctx: CraftPriceContext,
): CraftGuidedStep[] {
    const steps: CraftGuidedStep[] = [];
    for (const list of shopping.lists) {
        steps.push({
            id: `buy-${list.house}`,
            text: `Buy shopping list at ${list.houseLabel} AH (${list.lines.length} items). Paste the Auctionator string for “${list.listName}”.`,
        });
    }

    // Deduplicate intermediate craft steps by character+spell.
    const seenCraft = new Set<string>();
    for (const step of shopping.craftSteps) {
        const key = `${step.characterName.toLowerCase()}::${step.spellId}`;
        if (seenCraft.has(key)) {
            continue;
        }
        seenCraft.add(key);
        const totalQty = shopping.craftSteps
            .filter(s => s.characterName === step.characterName && s.spellId === step.spellId)
            .reduce((sum, s) => sum + s.qty, 0);
        steps.push({
            id: `midcraft-${key}`,
            text: `Craft intermediate ${step.itemName} ×${totalQty}.`,
            characterName: step.characterName,
            characterClass: step.characterClass,
        });
    }

    // Group cart crafts by character.
    const byChar = new Map<string, CraftCartLine[]>();
    for (const line of state.cart) {
        const key = line.characterName.toLowerCase();
        const arr = byChar.get(key) || [];
        arr.push(line);
        byChar.set(key, arr);
    }

    const characters = Array.from(byChar.values());
    if (characters.length > 1 || shopping.lists.length) {
        for (const lines of characters) {
            const first = lines[0];
            steps.push({
                id: `send-${first.characterName.toLowerCase()}`,
                text: `Send / gather mats for ${first.characterName}, then log in to craft.`,
                characterName: first.characterName,
                characterClass: first.characterClass,
            });
        }
    }

    for (const lines of characters) {
        for (const line of lines) {
            steps.push({
                id: `craft-${line.spellId}-${line.characterName.toLowerCase()}`,
                text: `Craft ${line.itemName} ×${line.qty}${line.itemCount > 1 ? ` (${line.itemCount}/craft)` : ''}.`,
                characterName: line.characterName,
                characterClass: line.characterClass,
            });
        }
    }

    if (state.cart.length) {
        const sellLabel = formatHouseLabel(ctx.context.sellKind, ctx.context.normalFaction);
        steps.push({
            id: 'sell',
            text: `List finished crafts on ${sellLabel} AH (${ctx.context.sellCutPct}% cut).`,
        });
    }

    return steps;
}

export function evaluateFreshness(
    state: CraftStoredState,
    ctx: CraftPriceContext,
): CraftFreshness {
    const now = Date.now();
    const messages: string[] = [];
    const exportIso = state.lastExportAt || state.importedAt;
    const exportTs = Date.parse(exportIso);
    const exportAgeMs = Number.isFinite(exportTs) ? now - exportTs : null;
    const exportStale = exportAgeMs !== null && exportAgeMs > CRAFT_FRESHNESS_MS;
    if (exportStale) {
        const mins = Math.round((exportAgeMs || 0) / MS_MINUTE);
        messages.push(`Profession export is ~${mins} minutes old. Re-export in-game (/gcf) and paste again.`);
    }

    const snapshots = [
        ...ctx.buySources.map(s => s.snapshot),
        ctx.sellSnapshot,
    ].filter(s => s > 0);
    const newestScan = snapshots.length ? Math.max(...snapshots) : 0;
    const oldestScan = snapshots.length ? Math.min(...snapshots.filter(Boolean)) : 0;
    const scanAgeMs = oldestScan > 0 ? now - oldestScan : null;
    const scanStale = scanAgeMs !== null && scanAgeMs > CRAFT_FRESHNESS_MS;
    if (!snapshots.length) {
        messages.push('No Forever AH scan data yet for the selected houses. Run Scan, then Recalculate.');
    } else if (scanStale) {
        const mins = Math.round((scanAgeMs || 0) / MS_MINUTE);
        messages.push(`AH scan data is ~${mins} minutes old. Rescan selected houses, then regenerate Auctionator strings.`);
    }

    let shoppingStale = !!state.shoppingMeta?.stale;
    if (state.shoppingMeta && state.cart.length) {
        for (const source of ctx.buySources) {
            const recorded = state.shoppingMeta.scanSnapshots[source.kind];
            if (recorded !== undefined && source.snapshot && recorded !== source.snapshot) {
                shoppingStale = true;
            }
        }
        const sellRecorded = state.shoppingMeta.scanSnapshots.sell;
        if (sellRecorded !== undefined && ctx.sellSnapshot && sellRecorded !== ctx.sellSnapshot) {
            shoppingStale = true;
        }
        if (shoppingStale) {
            messages.push('Auctionator shopping strings are stale after an AH rescan or cart/settings change. Regenerate them.');
        }
    }

    // Silence unused newestScan warning by referencing in comment path — used for future.
    void newestScan;

    return {exportStale, exportAgeMs, scanStale, scanAgeMs, shoppingStale, messages};
}

export function makeShoppingMeta(ctx: CraftPriceContext): CraftShoppingMeta {
    const scanSnapshots: CraftShoppingMeta['scanSnapshots'] = {};
    for (const source of ctx.buySources) {
        scanSnapshots[source.kind] = source.snapshot;
    }
    scanSnapshots.sell = ctx.sellSnapshot;
    return {
        generatedAt: new Date().toISOString(),
        scanSnapshots,
        stale: false,
    };
}

export async function buildCraftDetail(
    state: CraftStoredState,
    spellId: number,
    characterName: string,
    ctx: CraftPriceContext,
    recommendedSource: Array<{spellId: number; itemName: string; characterName: string; characterClass: string; profitGross: Types.Money | null; profitAfterFees: Types.Money | null}>,
): Promise<CraftDetailModel | null> {
    const recipe = ctx.recipes.get(spellId);
    if (!recipe) {
        return null;
    }
    const character = state.characters.find(c => c.name.toLowerCase() === characterName.toLowerCase());
    if (!character) {
        return null;
    }
    const profession = character.professions.find(p => (p.knownRecipeIds || []).includes(spellId));
    const reagents = recipe.reagents.map(reagent => {
        const owned = ctx.bags.get(reagent.id) || 0;
        const toBuy = Math.max(0, reagent.count - owned);
        const ah = pickCheapest(reagent.id, ctx.buySources);
        const chain = buildCraftVsBuyOption(
            reagent.id,
            reagent.name || `Item ${reagent.id}`,
            toBuy,
            ctx,
            state.chainChoices,
        );
        return {
            itemId: reagent.id,
            name: reagent.name || `Item ${reagent.id}`,
            need: reagent.count,
            owned: Math.min(owned, reagent.count),
            toBuy,
            ahUnit: ah?.unitPrice ?? null,
            ahHouse: ah?.kind,
            chain: chain || undefined,
        };
    });

    // Cost with chain choices (one craft).
    let craftCost: Types.Money | null = 0;
    for (const reagent of reagents) {
        if (reagent.toBuy <= 0) {
            continue;
        }
        if (reagent.chain && reagent.chain.choice === 'craft') {
            if (reagent.chain.craftTotal === null) {
                craftCost = null;
                break;
            }
            craftCost += reagent.chain.craftTotal;
            continue;
        }
        if (reagent.ahUnit === null) {
            craftCost = null;
            break;
        }
        craftCost += reagent.ahUnit * reagent.toBuy;
    }

    const sellLine = ctx.sellPrices.get(recipe.itemId);
    const sellPrice = sellLine && sellLine.price > 0 ? sellLine.price * recipe.itemCount : null;
    const profitGross = craftCost !== null && sellPrice !== null ? sellPrice - craftCost : null;
    const netSell = sellPrice !== null ? sellPrice * (1 - ctx.context.sellCutPct / 100) : null;
    const profitAfterFees = craftCost !== null && netSell !== null ? netSell - craftCost : null;

    const optimize = state.settings.profitTarget;
    const recommended = recommendedSource
        .filter(r => !(r.spellId === spellId && r.characterName.toLowerCase() === characterName.toLowerCase()))
        .slice(0, 5)
        .map(r => ({
            spellId: r.spellId,
            itemName: r.itemName,
            characterName: r.characterName,
            characterClass: r.characterClass,
            profit: optimize === 'gross' ? r.profitGross : r.profitAfterFees,
        }));

    return {
        spellId,
        recipe,
        characterName: character.name,
        characterClass: character.class,
        profession: profession?.name || recipe.prof,
        reagents,
        craftCost,
        sellPrice,
        profitGross,
        profitAfterFees,
        recommended,
    };
}

/**
 * Auctionator shopping import helpers (Forever / Classic-compatible).
 * Modern: ListName^Item1^Item2
 * Classic export style: *** ListName\\nItem1\\nItem2
 */
export function formatAuctionatorHint(): string {
    return 'Paste into Auctionator Shopping → Import. Caret format (List^Item^Item) and classic *** List blocks are both generated.';
}
