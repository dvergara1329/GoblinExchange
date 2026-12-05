/**
 * Forever craft recipe catalog loader (spell → reagents + crafted item).
 * Catalog is bundled locally; Forever only.
 */

export type CraftRecipeReagent = {
    id: number;
    count: number;
    name?: string;
};

export type CraftRecipe = {
    spell: number;
    name: string;
    prof: string;
    reagents: CraftRecipeReagent[];
    itemId: number;
    itemName: string;
    itemCount: number;
};

type CraftRecipeCatalogFile = {
    schemaVersion: number;
    game: 'forever';
    recipes: CraftRecipe[];
};

let catalogPromise: Promise<Map<number, CraftRecipe>> | null = null;
let catalogBySpell: Map<number, CraftRecipe> | null = null;

function normalizeRecipe(raw: Partial<CraftRecipe>): CraftRecipe | null {
    const spell = Number(raw.spell);
    const itemId = Number(raw.itemId);
    if (!Number.isInteger(spell) || spell <= 0 || !Number.isInteger(itemId) || itemId <= 0) {
        return null;
    }
    const reagents: CraftRecipeReagent[] = [];
    if (Array.isArray(raw.reagents)) {
        for (const reagent of raw.reagents) {
            const id = Number(reagent?.id);
            const count = Number(reagent?.count);
            if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(count) || count <= 0) {
                continue;
            }
            reagents.push({
                id,
                count,
                name: typeof reagent.name === 'string' ? reagent.name : undefined,
            });
        }
    }
    return {
        spell,
        name: String(raw.name || `Spell ${spell}`),
        prof: String(raw.prof || 'Unknown'),
        reagents,
        itemId,
        itemName: String(raw.itemName || raw.name || `Item ${itemId}`),
        itemCount: Math.max(1, Number(raw.itemCount) || 1),
    };
}

async function fetchCatalog(): Promise<Map<number, CraftRecipe>> {
    const response = await fetch('/craft-recipes.forever.json', {cache: 'force-cache'});
    if (!response.ok) {
        throw new Error(`Could not load Forever craft recipes (HTTP ${response.status}).`);
    }
    const parsed = await response.json() as CraftRecipeCatalogFile;
    if (!parsed || parsed.game !== 'forever' || !Array.isArray(parsed.recipes)) {
        throw new Error('Forever craft recipe catalog is invalid.');
    }
    const map = new Map<number, CraftRecipe>();
    for (const raw of parsed.recipes) {
        const recipe = normalizeRecipe(raw);
        if (recipe) {
            map.set(recipe.spell, recipe);
        }
    }
    catalogBySpell = map;
    return map;
}

/**
 * Load (and cache) the Forever recipe catalog keyed by spell/recipe id.
 */
export function loadCraftRecipes(): Promise<Map<number, CraftRecipe>> {
    if (catalogBySpell) {
        return Promise.resolve(catalogBySpell);
    }
    if (!catalogPromise) {
        catalogPromise = fetchCatalog().catch(err => {
            catalogPromise = null;
            throw err;
        });
    }
    return catalogPromise;
}

export function getCraftRecipe(spellId: number): CraftRecipe | undefined {
    return catalogBySpell?.get(spellId);
}
