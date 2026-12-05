'use strict';

/**
 * Focused unit coverage for Forever regional averages by auction-house kind.
 * Mirrors frontend/src/ts/regionAuctionStats.ts (kept in sync manually).
 */

function classifyForeverHouseKind(faction) {
    if (faction === 'neutral') {
        return 'neutral';
    }
    return 'normal';
}

function collectRegionalPricesByAuctionKind(states) {
    const buckets = {normal: [], neutral: []};
    for (const state of states) {
        if (!(state.price > 0 && state.quantity > 0)) {
            continue;
        }
        buckets[classifyForeverHouseKind(state.realm.faction)].push(state.price);
    }
    return buckets;
}

function meanCopper(prices) {
    if (!prices.length) {
        return undefined;
    }
    let sum = 0;
    for (const price of prices) {
        sum += price;
    }
    return Math.round(sum / prices.length);
}

function assertEqual(actual, expected, label) {
    const ok = Object.is(actual, expected) ||
        (actual && expected && JSON.stringify(actual) === JSON.stringify(expected));
    if (!ok) {
        console.error(`FAIL ${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
        process.exitCode = 1;
        return;
    }
    console.log(`ok ${label}`);
}

assertEqual(classifyForeverHouseKind('alliance'), 'normal', 'alliance is normal');
assertEqual(classifyForeverHouseKind('horde'), 'normal', 'horde is normal');
assertEqual(classifyForeverHouseKind(undefined), 'normal', 'missing faction is normal');
assertEqual(classifyForeverHouseKind('neutral'), 'neutral', 'blackwater is neutral');

const buckets = collectRegionalPricesByAuctionKind([
    {price: 10000, quantity: 2, realm: {faction: 'alliance'}},
    {price: 20000, quantity: 1, realm: {faction: 'horde'}},
    {price: 30000, quantity: 4, realm: {faction: 'neutral'}},
    {price: 99999, quantity: 0, realm: {faction: 'neutral'}}, // out of stock — ignored
    {price: 0, quantity: 5, realm: {faction: 'alliance'}}, // no price — ignored
]);

assertEqual(buckets.normal, [10000, 20000], 'normal prices collected');
assertEqual(buckets.neutral, [30000], 'neutral prices collected');
assertEqual(meanCopper(buckets.normal), 15000, 'normal mean copper');
assertEqual(meanCopper(buckets.neutral), 30000, 'neutral mean copper');
assertEqual(meanCopper([]), undefined, 'empty mean is undefined');

// Exact copper: 14g 98s 80c = 1498800; 5g 95s = 595000 → mean 1046900
assertEqual(
    meanCopper([1498800, 595000]),
    Math.round((1498800 + 595000) / 2),
    'exact copper mean preserved'
);

if (process.exitCode) {
    console.error('region auction stats tests failed');
    process.exit(1);
}
console.log('all region auction stats tests passed');
