/**
 * Goblin Craft Forever profit engine.
 * Costs from selected buy-house scan prices; sell from sell house; dual profits + ranking.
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
    type CraftUserSettings,
} from './CraftSettings';
import {loadCraftRecipes, type CraftRecipe} from './CraftRecipes';
import type {CraftCharacter} from './CraftExport';
import type {CraftStoredState} from './CraftStorage';
import * as Types from './Types';

export type CraftPriceSource = {
    kind: CraftHouseKind;
    realm: Types.Realm;
    cutPct: number;
    unitPrice: Types.Money;
    quantity: number;
};

export type CraftOpportunity = {
    spellId: number;
    name: string;
    itemId: number;
    itemName: string;
    itemCount: number;
    profession: string;
    professionId: number;
    characterName: string;
    characterClass: string;
    craftCost: Types.Money | null;
    sellPrice: Types.Money | null;
    sellCutPct: number;
    profitGross: Types.Money | null;
    profitAfterFees: Types.Money | null;
    marginGrossPct: number | null;
    marginAfterFeesPct: number | null;
    missingPrices: boolean;
    missingParts: string[];
    bagCovered: boolean;
    reagentBuyNotes: string[];
};

export type CraftProfitResult = {
    opportunities: CraftOpportunity[];
    context: CraftResolvedContext;
    knownRecipeCount: number;
    matchedRecipeCount: number;
    skippedNoItem: number;
    skippedHidden: number;
};

type PriceMap = Map<number, {price: Types.Money; quantity: number}>;

function itemKey(itemId: number): Types.ItemKeyString {
    return stringifyKeyParts(itemId, 0, 0);
}

function buildPriceMap(state: Types.RealmState | undefined): PriceMap {
    const map: PriceMap = new Map();
    if (!state?.summary) {
        return map;
    }
    for (const [key, line] of Object.entries(state.summary)) {
        const id = parseInt(key.split('-')[0] || '', 10);
        if (!Number.isInteger(id) || id <= 0) {
            continue;
        }
        // Prefer exact base key (no bonus) when present; otherwise first seen.
        if (key === itemKey(id) || !map.has(id)) {
            map.set(id, {
                price: line.price || 0,
                quantity: line.quantity || 0,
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

function pickCheapestBuy(
    itemId: number,
    buySources: Array<{kind: CraftHouseKind; realm: Types.Realm; cutPct: number; prices: PriceMap}>,
): CraftPriceSource | null {
    let best: CraftPriceSource | null = null;
    for (const source of buySources) {
        const hit = source.prices.get(itemId);
        if (!hit || hit.price <= 0) {
            continue;
        }
        if (!best || hit.price < best.unitPrice) {
            best = {
                kind: source.kind,
                realm: source.realm,
                cutPct: source.cutPct,
                unitPrice: hit.price,
                quantity: hit.quantity,
            };
        }
    }
    return best;
}

function marginPct(profit: Types.Money | null, cost: Types.Money | null): number | null {
    if (profit === null || cost === null) {
        return null;
    }
    if (cost <= 0) {
        return profit > 0 ? 100 : 0;
    }
    return (profit / cost) * 100;
}

function sortKey(opp: CraftOpportunity, optimize: CraftUserSettings['profitTarget']): number {
    if (opp.missingPrices) {
        return Number.NEGATIVE_INFINITY;
    }
    const profit = optimize === 'gross' ? opp.profitGross : opp.profitAfterFees;
    return profit ?? Number.NEGATIVE_INFINITY;
}

function sortMargin(opp: CraftOpportunity, optimize: CraftUserSettings['profitTarget']): number {
    if (opp.missingPrices) {
        return Number.NEGATIVE_INFINITY;
    }
    const margin = optimize === 'gross' ? opp.marginGrossPct : opp.marginAfterFeesPct;
    return margin ?? Number.NEGATIVE_INFINITY;
}

type KnownCraft = {
    spellId: number;
    recipe: CraftRecipe;
    character: CraftCharacter;
    professionId: number;
    professionName: string;
};

function collectKnownCrafts(
    state: CraftStoredState,
    recipes: Map<number, CraftRecipe>,
): {known: KnownCraft[]; knownRecipeCount: number; skippedHidden: number; skippedNoItem: number} {
    const known: KnownCraft[] = [];
    let knownRecipeCount = 0;
    let skippedHidden = 0;
    let skippedNoItem = 0;
    const seen = new Set<string>();

    for (const character of state.characters) {
        if (!isCharacterEnabled(state.settings, character.name)) {
            continue;
        }
        for (const profession of character.professions) {
            if (!isProfessionVisible(state.settings, profession.id)) {
                skippedHidden += profession.knownRecipeIds?.length || 0;
                continue;
            }
            for (const spellId of profession.knownRecipeIds || []) {
                knownRecipeCount += 1;
                const recipe = recipes.get(spellId);
                if (!recipe) {
                    skippedNoItem += 1;
                    continue;
                }
                const dedupe = `${spellId}::${character.name.toLowerCase()}`;
                if (seen.has(dedupe)) {
                    continue;
                }
                seen.add(dedupe);
                known.push({
                    spellId,
                    recipe,
                    character,
                    professionId: profession.id,
                    professionName: profession.name || recipe.prof,
                });
            }
        }
    }

    return {known, knownRecipeCount, skippedHidden, skippedNoItem};
}

function scoreRecipe(
    craft: KnownCraft,
    ctx: CraftResolvedContext,
    buySources: Array<{kind: CraftHouseKind; realm: Types.Realm; cutPct: number; prices: PriceMap}>,
    sellPrices: PriceMap,
    bags: Map<number, number>,
): CraftOpportunity {
    const missingParts: string[] = [];
    const reagentBuyNotes: string[] = [];
    let craftCost = 0;
    let missingPrices = false;
    let needsBuy = false;

    for (const reagent of craft.recipe.reagents) {
        const owned = bags.get(reagent.id) || 0;
        const need = Math.max(0, reagent.count - owned);
        if (need <= 0) {
            reagentBuyNotes.push(`${reagent.name || reagent.id}: covered by bags`);
            continue;
        }
        needsBuy = true;
        const buy = pickCheapestBuy(reagent.id, buySources);
        if (!buy) {
            missingPrices = true;
            missingParts.push(reagent.name || `item ${reagent.id}`);
            continue;
        }
        craftCost += buy.unitPrice * need;
        const houseLabel = formatHouseLabel(buy.kind, ctx.normalFaction);
        reagentBuyNotes.push(
            `${reagent.name || reagent.id}×${need} @ ${houseLabel}`,
        );
    }

    const sellLine = sellPrices.get(craft.recipe.itemId);
    let sellPrice: Types.Money | null = null;
    if (!sellLine || sellLine.price <= 0) {
        missingPrices = true;
        missingParts.push(`sell ${craft.recipe.itemName}`);
    } else {
        sellPrice = sellLine.price * craft.recipe.itemCount;
    }

    // Any reagent still needing a buy without a house price → unknown craft cost.
    const resolvedCost: Types.Money | null = missingParts.some(part => !part.startsWith('sell '))
        ? null
        : craftCost;

    const profitGross = resolvedCost !== null && sellPrice !== null ? sellPrice - resolvedCost : null;
    const netSell = sellPrice !== null ? sellPrice * (1 - ctx.sellCutPct / 100) : null;
    const profitAfterFees = resolvedCost !== null && netSell !== null ? netSell - resolvedCost : null;

    return {
        spellId: craft.spellId,
        name: craft.recipe.name,
        itemId: craft.recipe.itemId,
        itemName: craft.recipe.itemName,
        itemCount: craft.recipe.itemCount,
        profession: craft.professionName,
        professionId: craft.professionId,
        characterName: craft.character.name,
        characterClass: craft.character.class,
        craftCost: resolvedCost,
        sellPrice,
        sellCutPct: ctx.sellCutPct,
        profitGross,
        profitAfterFees,
        marginGrossPct: marginPct(profitGross, resolvedCost),
        marginAfterFeesPct: marginPct(profitAfterFees, resolvedCost),
        missingPrices: resolvedCost === null || sellPrice === null,
        missingParts,
        bagCovered: !needsBuy,
        reagentBuyNotes,
    };
}

/**
 * Compute ranked craft opportunities for the current Craft settings + imported characters.
 */
export async function computeCraftOpportunities(state: CraftStoredState): Promise<CraftProfitResult> {
    const ctx = resolveCraftContext(state.settings);
    const recipes = await loadCraftRecipes();
    const {known, knownRecipeCount, skippedHidden, skippedNoItem} = collectKnownCrafts(state, recipes);

    const enabledCharacters = state.characters.filter(c => isCharacterEnabled(state.settings, c.name));
    const bags = aggregateBags(enabledCharacters);

    const buySources: Array<{kind: CraftHouseKind; realm: Types.Realm; cutPct: number; prices: PriceMap}> = [];
    for (const buy of ctx.buyRealms) {
        const realmState = await Auctions.getRealmStateFor(buy.realm).catch(() => undefined);
        buySources.push({
            kind: buy.kind,
            realm: buy.realm,
            cutPct: buy.cutPct,
            prices: buildPriceMap(realmState),
        });
    }

    let sellPrices: PriceMap = new Map();
    if (ctx.sellRealm) {
        const sellState = await Auctions.getRealmStateFor(ctx.sellRealm).catch(() => undefined);
        sellPrices = buildPriceMap(sellState);
    }

    const opportunities = known.map(craft => scoreRecipe(craft, ctx, buySources, sellPrices, bags));
    const optimize = state.settings.profitTarget;
    opportunities.sort((a, b) => {
        const profitDiff = sortKey(b, optimize) - sortKey(a, optimize);
        if (profitDiff !== 0) {
            return profitDiff;
        }
        const marginDiff = sortMargin(b, optimize) - sortMargin(a, optimize);
        if (marginDiff !== 0) {
            return marginDiff;
        }
        return a.name.localeCompare(b.name);
    });

    return {
        opportunities,
        context: ctx,
        knownRecipeCount,
        matchedRecipeCount: known.length,
        skippedNoItem,
        skippedHidden,
    };
}
