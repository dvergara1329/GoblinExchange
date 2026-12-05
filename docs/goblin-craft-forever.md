# Goblin Craft (Forever)

Forever-only crafting profit and multi-alt shopping inside Goblin Exchange. Character data stays on your machine: the separate **Goblin Craft Forever** addon exports JSON; you paste it into Craft. Prices come from your local Forever AH scans (not Retail).

Craft UI copy is English. This guide matches that surface.

## Prerequisites

1. Goblin Exchange running locally (`start.bat` / `node server.js`) with Forever game JSON present.
2. At least one Forever ruleset house scanned (e.g. PvE Alliance and/or Blackwater) so Opportunities can price reagents and sells.
3. The **Goblin Craft Forever** WoW addon installed in your Forever client (separate repo / zip — not inside this repository).

## Paste / import workflow

1. In Forever, open each profession once so the addon can see known recipes, then run **`/gcf`** (or the addon’s export UI) and copy the JSON.
2. In Goblin Exchange, switch the client to **WoW Forever**.
3. Open **Craft** (mutually exclusive with Search / Detail).
4. Paste the JSON into the import box and click **Import**.
   - Schema is **v1**: `schemaVersion`, `exportedAt`, `game: "forever"`, `characters[]` with professions, `knownRecipeIds`, and bag stacks.
   - Import merges by character **name** (case-insensitive) into browser `localStorage` key `goblin-craft-forever`. Nothing is uploaded.
5. Optional sample without the addon: load `frontend/public/craft-sample-export.json` (also served from the app root as `/craft-sample-export.json` after build).

**Clear Craft data** removes the local store (characters, settings, cart). It does not delete AH scan files under `backend/data/`.

## Settings (buy / sell / ranking)

In Craft → Settings:

| Setting | Meaning |
| --- | --- |
| Ruleset | Follow the selected Forever realm, or lock PvE / PvP / Roleplay / … |
| Buy houses | Faction AH (Alliance or Horde) and/or **Blackwater** (neutral) |
| Sell house | Where you plan to post crafted items |
| Profit target | Rank by **gross** profit or **after AH fees** (~5% faction, ~15% Blackwater) |
| Professions / characters | Hide professions or ignore alts you are not using |

Opportunities only include recipes your enabled characters know that also exist in the bundled Forever recipe catalog (`craft-recipes.forever.json`).

## From Opportunities to Auctionator

1. **Opportunities** — ranked crafts for your paste + current scan prices (bag stock reduces buy cost).
2. Click a row → **Detail** — which character to log in (class color), reagents, craft-vs-buy for intermediates, Add to cart.
3. **Cart** — build a multi-recipe shopping plan.
4. **Shopping / Auctionator** — one list per selected buy house; mats go to the **cheapest selected** house that has stock.
5. **Guided steps** — buy lists → craft intermediates → send mats / log alts → craft finals.

### Auctionator strings

Goblin Craft emits two formats per house list named `Goblin Craft Alliance`, `Goblin Craft Horde`, or `Goblin Craft Blackwater`:

- **Caret (List^Item)** — single line: `Goblin Craft Alliance^Copper Bar^Rough Stone`  
  Paste into Auctionator’s shopping / create-list flow that expects `^`-separated names.
- **Classic `***` list** — multiline:

  ```text
  *** Goblin Craft Alliance
  Copper Bar
  Rough Stone
  ```

  Paste into Auctionator’s classic shopping-list import.

After you rescan the AH or change the cart / craft-vs-buy choices, strings can be marked **stale**. Click **Regenerate** so the lists match the latest scan snapshots.

## Freshness (~30 minutes)

Craft warns when:

- The profession export (`exportedAt` / character `updatedAt`) is older than ~30 minutes, or
- Buy/sell house scan snapshots are older than ~30 minutes, or
- Auctionator strings were built against older scan/cart state.

Refresh the addon export and/or rescan Forever houses, then regenerate shopping strings before buying.

## Smoke test (developers)

Against sample export + seeded local Forever house `state.bin` files:

```bash
node tools/test-craft-profit.js
node tools/smoke-craft-forever.js
```

`smoke-craft-forever.js` writes temporary PvE Alliance / Blackwater scan summaries for reagents and outputs used by `craft-sample-export.json`, then asserts bag-aware costs, multi-house shopping split, and Auctionator string shapes. It does **not** call Blizzard.

## Out of scope (v1)

- Retail / Midnight crafting
- Cloud sync of exports or carts
- Automatic in-game mailing or crafting (guidance only)
- Hosting the WoW addon inside this repository
