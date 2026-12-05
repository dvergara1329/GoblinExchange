/**
 * Smoke checks for Forever craft recipe catalog + profit math helpers.
 * Run: node tools/test-craft-profit.js
 */
const fs = require('fs');
const path = require('path');

const catalogPath = path.join(__dirname, '..', 'frontend', 'public', 'craft-recipes.forever.json');
const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

function assert(cond, msg) {
    if (!cond) {
        throw new Error(msg);
    }
}

assert(raw.game === 'forever', 'catalog game must be forever');
assert(Array.isArray(raw.recipes) && raw.recipes.length > 1000, 'expected a full Forever recipe catalog');

const bySpell = new Map(raw.recipes.map(r => [r.spell, r]));
const sampleSpells = [2666, 2670, 3918, 3919, 3922, 2389, 2392, 2393];
for (const spell of sampleSpells) {
    assert(bySpell.has(spell), `missing sample spell ${spell}`);
    const recipe = bySpell.get(spell);
    assert(recipe.itemId > 0, `spell ${spell} missing itemId`);
    assert(Array.isArray(recipe.reagents) && recipe.reagents.length > 0, `spell ${spell} missing reagents`);
}

function pickCheapest(itemId, houses) {
    let best = null;
    for (const house of houses) {
        const hit = house.prices.get(itemId);
        if (!hit || hit <= 0) continue;
        if (!best || hit < best.price) {
            best = {house: house.name, price: hit};
        }
    }
    return best;
}

function craftCost(recipe, houses, bags) {
    let cost = 0;
    for (const reagent of recipe.reagents) {
        const owned = bags.get(reagent.id) || 0;
        const need = Math.max(0, reagent.count - owned);
        if (need <= 0) continue;
        const buy = pickCheapest(reagent.id, houses);
        if (!buy) return null;
        cost += buy.price * need;
    }
    return cost;
}

const recipe = bySpell.get(3918); // Rough Blasting Powder
const houses = [
    {name: 'alliance', prices: new Map([[recipe.reagents[0].id, 100], [recipe.itemId, 500]])},
    {name: 'neutral', prices: new Map([[recipe.reagents[0].id, 80], [recipe.itemId, 450]])},
];
const bags = new Map();
const cost = craftCost(recipe, houses, bags);
assert(cost === 80 * recipe.reagents[0].count, `expected cheapest buy house cost, got ${cost}`);
const sell = 500 * (recipe.itemCount || 1);
const gross = sell - cost;
const after = sell * (1 - 0.05) - cost;
assert(gross > after, 'after-fees profit should be lower than gross when cut > 0');

const partialBags = new Map([[recipe.reagents[0].id, recipe.reagents[0].count]]);
assert(craftCost(recipe, houses, partialBags) === 0, 'bag-covered reagents should cost 0');

console.log('test-craft-profit: ok', {
    recipes: raw.recipes.length,
    sample: recipe.name,
    cost,
    gross,
    after,
});

// Auctionator string formats
function caretString(listName, names) {
  return [listName, ...names].join('^');
}
function classicString(listName, names) {
  return [`*** ${listName}`, ...names].join('\n');
}
assert(caretString('Goblin Craft Alliance', ['Copper Bar', 'Rough Stone']) === 'Goblin Craft Alliance^Copper Bar^Rough Stone', 'caret format');
assert(classicString('Goblin Craft Alliance', ['Copper Bar']).startsWith('*** Goblin Craft Alliance\n'), 'classic format');
console.log('auctionator formats: ok');
