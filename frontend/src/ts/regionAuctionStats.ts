import * as Types from "./Types";

/** Forever auction-house kind for regional aggregates. */
export type AuctionHouseKind = 'normal' | 'neutral';

/**
 * Classifies a Forever house by auction type.
 * Neutral = Blackwater (Neutral); everything else (Alliance/Horde/unknown) is normal.
 * Retail has no separate neutral house — callers should skip this split there.
 */
export function classifyForeverHouseKind(faction?: Types.FactionSlug | string): AuctionHouseKind {
    if (faction === Types.FactionSlug.Neutral || faction === 'neutral') {
        return 'neutral';
    }
    return 'normal';
}

export type RegionalPriceBuckets = {
    normal: Types.Money[];
    neutral: Types.Money[];
};

type PricedHouseState = {
    price: Types.Money;
    quantity: number;
    realm: {faction?: Types.FactionSlug | string};
};

/**
 * Collects current listing prices by Forever auction-house kind.
 * Only houses with quantity > 0 and price > 0 are included (same rule as Base Stats Mean).
 */
export function collectRegionalPricesByAuctionKind(states: PricedHouseState[]): RegionalPriceBuckets {
    const buckets: RegionalPriceBuckets = {normal: [], neutral: []};
    for (const state of states) {
        if (!(state.price > 0 && state.quantity > 0)) {
            continue;
        }
        buckets[classifyForeverHouseKind(state.realm.faction)].push(state.price);
    }
    return buckets;
}

/**
 * Arithmetic mean in copper, rounded to the nearest copper. Undefined when empty.
 */
export function meanCopper(prices: Types.Money[]): Types.Money | undefined {
    if (!prices.length) {
        return undefined;
    }
    let sum = 0;
    for (const price of prices) {
        sum += price;
    }
    return Math.round(sum / prices.length);
}
