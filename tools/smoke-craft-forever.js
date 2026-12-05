#!/usr/bin/env node
/**
 * Smoke-test Goblin Craft Forever: sample export JSON + local Forever house scan data.
 * Seeds PvE Alliance + Blackwater state.bin summaries for sample reagents/outputs,
 * then asserts bag-aware costs, cheapest-house shopping, and Auctionator string shapes.
 *
 * Run: node tools/smoke-craft-forever.js
 * Cleanup of seeded dirs: SMOKE_CLEAN=1 node tools/smoke-craft-forever.js
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const Constants = require(path.join(REPO, 'backend/src/constants'));
const RealmState = require(path.join(REPO, 'backend/src/realmState'));
const ItemKeySerialize = require(path.join(REPO, 'backend/src/itemKeySerialize'));

const SAMPLE_PATH = path.join(REPO, 'frontend/public/craft-sample-export.json');
const CATALOG_PATH = path.join(REPO, 'frontend/public/craft-recipes.forever.json');

const CUT_NORMAL = 0.05;
const CUT_NEUTRAL = 0.15;

function assert(cond, msg) {
    if (!cond) {
        throw new Error(msg);
    }
}

function encodeHouse(houseId) {
    return Constants.FOREVER_ID_BASE + houseId;
}

function keyOf(itemId) {
    return ItemKeySerialize.stringify({itemId, itemLevel: 0, itemSuffix: 0});
}

function loadSampleAndRecipes() {
    const sample = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));
    const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
    assert(sample.schemaVersion === 1, 'sample schemaVersion must be 1');
    assert(sample.game === 'forever', 'sample game must be forever');
    assert(catalog.game === 'forever', 'catalog game must be forever');

    const known = new Set();
    const bags = new Map();
    for (const ch of sample.characters) {
        for (const p of ch.professions) {
            for (const id of p.knownRecipeIds) {
                known.add(id);
            }
        }
        for (const stack of ch.bags) {
            bags.set(stack.itemId, (bags.get(stack.itemId) || 0) + stack.count);
        }
    }

    const bySpell = new Map(catalog.recipes.map(r => [r.spell, r]));
    const recipes = [];
    const skipped = [];
    for (const spell of known) {
        const recipe = bySpell.get(spell);
        if (!recipe) {
            // Sample may include trainer/skill-up ids not in the sellable catalog (UI skips these).
            skipped.push(spell);
            continue;
        }
        recipes.push(recipe);
    }
    return {sample, recipes, bags, skipped};
}

/** Deterministic copper prices so Alliance is cheaper for some mats, Blackwater for others. */
function buildPriceTables(recipes) {
    const itemIds = new Set();
    for (const recipe of recipes) {
        itemIds.add(recipe.itemId);
        for (const reagent of recipe.reagents) {
            itemIds.add(reagent.id);
        }
    }

    const alliance = new Map();
    const neutral = new Map();
    for (const itemId of itemIds) {
        // Base ~1–5g scaled by id so values stay stable across runs.
        const base = 10000 + (itemId % 97) * 250;
        // Prefer Alliance for even ids, Blackwater for odd (forces multi-house split).
        if (itemId % 2 === 0) {
            alliance.set(itemId, base);
            neutral.set(itemId, Math.round(base * 1.35));
        } else {
            alliance.set(itemId, Math.round(base * 1.4));
            neutral.set(itemId, base);
        }
    }
    return {alliance, neutral, itemIds};
}

async function seedHouse(connectedId, priceMap, nowMs) {
    const summary = {};
    for (const [itemId, price] of priceMap) {
        summary[keyOf(itemId)] = [nowMs, price, 40 + (itemId % 20)];
    }
    await RealmState.put(connectedId, {
        snapshot: nowMs,
        lastCheck: nowMs,
        snapshots: [nowMs - 3600_000, nowMs],
        summary,
        bonusStatItems: {},
    });
    const loaded = await RealmState.get(connectedId);
    assert(loaded && loaded.summary, `failed to round-trip state for house ${connectedId}`);
    for (const [itemId, price] of priceMap) {
        const row = loaded.summary[keyOf(itemId)];
        assert(row && row[1] === price, `price mismatch for ${itemId} on ${connectedId}`);
    }
}

function pickCheapest(itemId, houses) {
    let best = null;
    for (const house of houses) {
        const price = house.prices.get(itemId);
        if (!price || price <= 0) {
            continue;
        }
        if (!best || price < best.price) {
            best = {house: house.kind, label: house.label, price};
        }
    }
    return best;
}

function craftCost(recipe, houses, bags) {
    let cost = 0;
    const buys = [];
    for (const reagent of recipe.reagents) {
        const owned = bags.get(reagent.id) || 0;
        const need = Math.max(0, reagent.count - owned);
        if (need <= 0) {
            continue;
        }
        const buy = pickCheapest(reagent.id, houses);
        if (!buy) {
            return {cost: null, buys};
        }
        cost += buy.price * need;
        buys.push({
            itemId: reagent.id,
            name: reagent.name || String(reagent.id),
            qty: need,
            house: buy.house,
            label: buy.label,
            unit: buy.price,
        });
    }
    return {cost, buys};
}

function auctionatorLists(buyLines) {
    const byHouse = new Map();
    for (const line of buyLines) {
        const list = byHouse.get(line.house) || [];
        list.push(line);
        byHouse.set(line.house, list);
    }
    const out = [];
    for (const [house, lines] of byHouse) {
        const short = house === 'neutral' ? 'Blackwater' : 'Alliance';
        const listName = `Goblin Craft ${short}`;
        const names = [...new Set(lines.map(l => l.name))].sort((a, b) => a.localeCompare(b));
        out.push({
            house,
            listName,
            caretString: [listName, ...names].join('^'),
            classicString: [`*** ${listName}`, ...names].join('\n'),
            lines,
        });
    }
    return out;
}

async function maybeCleanup(ids) {
    if (process.env.SMOKE_CLEAN !== '1') {
        return;
    }
    for (const id of ids) {
        const dir = path.join(Constants.DATA_DIR, String(id));
        await fsp.rm(dir, {recursive: true, force: true});
    }
    console.log('smoke-craft-forever: cleaned seeded house dirs');
}

async function main() {
    const {sample, recipes, bags, skipped} = loadSampleAndRecipes();
    assert(recipes.length >= 7, `expected >=7 matched recipes, got ${recipes.length}`);

    const pveAllianceId = encodeHouse(111);
    const pveNeutralId = encodeHouse(117);
    const nowMs = Date.now() - 60_000; // fresh within 30m window
    const {alliance, neutral} = buildPriceTables(recipes);

    await seedHouse(pveAllianceId, alliance, nowMs);
    await seedHouse(pveNeutralId, neutral, nowMs);

    const houses = [
        {kind: 'normal', label: 'Alliance', prices: alliance, cut: CUT_NORMAL},
        {kind: 'neutral', label: 'Blackwater', prices: neutral, cut: CUT_NEUTRAL},
    ];

    const allBuys = [];
    const ranked = [];
    for (const recipe of recipes) {
        const {cost, buys} = craftCost(recipe, houses, bags);
        assert(cost !== null, `missing AH price for reagents of ${recipe.name}`);
        const sellUnit = alliance.get(recipe.itemId);
        assert(sellUnit > 0, `missing sell price for ${recipe.name}`);
        const sell = sellUnit * (recipe.itemCount || 1);
        const gross = sell - cost;
        const after = sell * (1 - CUT_NORMAL) - cost;
        ranked.push({name: recipe.name, spell: recipe.spell, cost, sell, gross, after});
        allBuys.push(...buys);
    }

    ranked.sort((a, b) => b.after - a.after);
    assert(ranked[0].after >= ranked[ranked.length - 1].after, 'rank order broken');

    // Bag cover: Rough Stone (2835) — sample has 12; Rough Blasting Powder needs 1 → zero buy qty.
    const blasting = recipes.find(r => r.spell === 3918);
    assert(blasting, 'missing Rough Blasting Powder');
    const blastingNeed = Math.max(0, blasting.reagents[0].count - (bags.get(2835) || 0));
    assert(blastingNeed === 0, 'sample bags should cover Rough Stone for one craft');
    const blastingCost = craftCost(blasting, houses, bags);
    assert(blastingCost.cost === 0, 'bag-covered craft should cost 0 copper');
    assert(blastingCost.buys.length === 0, 'bag-covered craft should not appear on shopping list');

    // Multi-house: aggregate buys should hit both houses given even/odd price bias.
    const houseKinds = new Set(allBuys.map(b => b.house));
    assert(houseKinds.has('normal'), 'expected Alliance shopping lines');
    assert(houseKinds.has('neutral'), 'expected Blackwater shopping lines');

    const lists = auctionatorLists(allBuys);
    assert(lists.length === 2, `expected 2 Auctionator lists, got ${lists.length}`);
    for (const list of lists) {
        assert(list.caretString.startsWith(`${list.listName}^`), `caret missing list name: ${list.caretString}`);
        assert(list.caretString.includes('^'), 'caret string needs item separators');
        assert(list.classicString.startsWith(`*** ${list.listName}\n`), `classic header: ${list.classicString}`);
        assert(!list.caretString.includes('\n'), 'caret must be single-line');
    }

    // Scan age freshness vs ~30m
    const scanAgeMs = Date.now() - nowMs;
    assert(scanAgeMs < 30 * 60 * 1000, 'seeded scans should be fresh for smoke');

    const exportAgeMs = Date.now() - Date.parse(sample.exportedAt);
    // Sample export timestamp may be older than 30m in repo; document that UI would warn.
    const exportWouldWarn = exportAgeMs > 30 * 60 * 1000;

    console.log('smoke-craft-forever: ok', {
        recipes: recipes.length,
        skippedUnknownSpells: skipped,
        houses: {alliance: pveAllianceId, blackwater: pveNeutralId},
        topAfterFees: ranked.slice(0, 3).map(r => ({name: r.name, after: r.after})),
        shoppingLines: allBuys.length,
        auctionatorLists: lists.map(l => ({listName: l.listName, items: l.lines.length})),
        scanAgeSec: Math.round(scanAgeMs / 1000),
        exportWouldWarn,
    });

    await maybeCleanup([pveAllianceId, pveNeutralId]);
}

main().catch(err => {
    console.error('smoke-craft-forever: FAIL', err);
    process.exit(1);
});
