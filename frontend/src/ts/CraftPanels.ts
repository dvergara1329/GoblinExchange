/**
 * Goblin Craft Forever UI panels: detail, cart, shopping, guided steps, freshness.
 */

import {createElement as ce, priceElement, querySelector as qs} from './utils';
import {
    addToCraftCart,
    loadCraftState,
    markShoppingGenerated,
    markShoppingStale,
    removeFromCraftCart,
    saveCraftSession,
    setCraftChainChoice,
    updateCraftCartQty,
    type CraftStoredState,
} from './CraftStorage';
import type {CraftOpportunity} from './CraftProfit';
import {
    buildCraftDetail,
    buildGuidedSteps,
    buildShoppingPlan,
    evaluateFreshness,
    formatAuctionatorHint,
    loadCraftPriceContext,
    makeShoppingMeta,
    type CraftDetailModel,
    type CraftPriceContext,
} from './CraftWorkflow';
import type {CraftCartLine} from './CraftCart';
import * as Types from './Types';

const CLASS_COLORS: Record<string, string> = {
    WARRIOR: '#C79C6E',
    PALADIN: '#F58CBA',
    HUNTER: '#ABD473',
    ROGUE: '#FFF569',
    PRIEST: '#FFFFFF',
    DEATHKNIGHT: '#C41F3B',
    SHAMAN: '#0070DE',
    MAGE: '#69CCF0',
    WARLOCK: '#9482C9',
    MONK: '#00FF96',
    DRUID: '#FF7D0A',
    DEMONHUNTER: '#A330C9',
    EVOKER: '#33937F',
};

let selected: {spellId: number; characterName: string} | null = null;
let lastOpportunities: CraftOpportunity[] = [];
let lastCtx: CraftPriceContext | null = null;
let workflowSeq = 0;

function classColor(classFile: string): string {
    return CLASS_COLORS[classFile?.toUpperCase?.() ?? ''] ?? '#cccccc';
}

function moneyNode(value: Types.Money | null): Node {
    if (value === null) {
        return document.createTextNode('no price');
    }
    const wrap = ce('span', {className: value < 0 ? 'craft-loss' : 'craft-gain'});
    if (value < 0) {
        wrap.appendChild(document.createTextNode('-'));
    }
    wrap.appendChild(priceElement(Math.abs(value)));
    return wrap;
}

function renderFreshness(state: CraftStoredState, ctx: CraftPriceContext) {
    const el = qs('.main .craft-result .craft-freshness') as HTMLElement | null;
    if (!el) {
        return;
    }
    const freshness = evaluateFreshness(state, ctx);
    if (freshness.shoppingStale && state.shoppingMeta && !state.shoppingMeta.stale) {
        markShoppingStale();
    }
    if (!freshness.messages.length) {
        el.hidden = true;
        el.replaceChildren();
        return;
    }
    el.hidden = false;
    el.replaceChildren();
    for (const message of freshness.messages) {
        el.appendChild(ce('div', {className: 'craft-freshness-line'}, document.createTextNode(message)));
    }
}

function renderCart(state: CraftStoredState) {
    const list = qs('.main .craft-result .craft-cart-list') as HTMLElement | null;
    if (!list) {
        return;
    }
    list.replaceChildren();
    if (!state.cart.length) {
        list.appendChild(ce('div', {className: 'craft-empty'}, document.createTextNode(
            'Cart is empty. Open a craft from Opportunities and click Add to cart.',
        )));
        return;
    }
    for (const line of state.cart) {
        const row = ce('div', {className: 'craft-cart-row'});
        const title = ce('div', {className: 'craft-cart-title'});
        title.textContent = `${line.itemName} ×${line.qty}`;
        const char = ce('div', {className: 'craft-cart-char'});
        char.textContent = `${line.characterName} · ${line.profession}`;
        char.style.color = classColor(line.characterClass);
        const qty = ce('input', {
            type: 'number',
            min: '1',
            max: '999',
            value: String(line.qty),
            className: 'craft-cart-qty',
        }) as HTMLInputElement;
        qty.addEventListener('change', () => {
            const nextQty = parseInt(qty.value, 10) || 0;
            const next = updateCraftCartQty(line.spellId, line.characterName, nextQty);
            void refreshWorkflowPanels(next);
        });
        const remove = ce('button', {type: 'button', className: 'craft-cart-remove'}, document.createTextNode('Remove'));
        remove.addEventListener('click', () => {
            const next = removeFromCraftCart(line.spellId, line.characterName);
            void refreshWorkflowPanels(next);
        });
        const controls = ce('div', {className: 'craft-cart-controls'});
        controls.append(qty, remove);
        row.append(title, char, controls);
        list.appendChild(row);
    }
}

function renderShopping(state: CraftStoredState, ctx: CraftPriceContext) {
    const meta = qs('.main .craft-result .craft-shopping-meta') as HTMLElement | null;
    const host = qs('.main .craft-result .craft-shopping-lists') as HTMLElement | null;
    if (!meta || !host) {
        return;
    }
    host.replaceChildren();
    if (!state.cart.length) {
        meta.textContent = 'Add crafts to the cart to build per-house shopping lists.';
        return;
    }
    const plan = buildShoppingPlan(state, ctx);
    const stale = !!state.shoppingMeta?.stale || evaluateFreshness(state, ctx).shoppingStale;
    meta.textContent = [
        stale ? 'STALE — regenerate after rescan/cart changes' : 'Shopping strings ready',
        plan.lists.length ? `${plan.lists.length} house list(s)` : 'no AH buys needed',
        plan.missing.length ? `missing prices: ${plan.missing.slice(0, 4).join(', ')}` : null,
        formatAuctionatorHint(),
    ].filter(Boolean).join(' · ');

    for (const list of plan.lists) {
        const card = ce('div', {className: 'craft-shop-card'});
        card.appendChild(ce('h3', {}, document.createTextNode(`${list.houseLabel} — ${list.listName}`)));
        const ul = ce('ul', {className: 'craft-shop-lines'});
        for (const line of list.lines) {
            const li = ce('li');
            li.appendChild(document.createTextNode(`${line.itemName} ×${line.qty} · `));
            li.appendChild(moneyNode(line.unitPrice !== null ? line.unitPrice * line.qty : null));
            ul.appendChild(li);
        }
        card.appendChild(ul);

        const caretLabel = ce('label', {className: 'craft-paste-label'}, document.createTextNode('Auctionator (caret)'));
        const caret = ce('textarea', {
            className: 'craft-auctionator',
            rows: 2,
            readOnly: true,
        }) as HTMLTextAreaElement;
        caret.value = list.caretString;
        const classicLabel = ce('label', {className: 'craft-paste-label'}, document.createTextNode('Auctionator (classic *** )'));
        const classic = ce('textarea', {
            className: 'craft-auctionator',
            rows: 4,
            readOnly: true,
        }) as HTMLTextAreaElement;
        classic.value = list.classicString;
        const copy = ce('button', {type: 'button', className: 'craft-copy-auctionator'}, document.createTextNode('Copy caret string'));
        copy.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(list.caretString);
                copy.textContent = 'Copied';
                setTimeout(() => { copy.textContent = 'Copy caret string'; }, 1200);
            } catch {
                caret.select();
            }
        });
        card.append(caretLabel, caret, classicLabel, classic, copy);
        host.appendChild(card);
    }

    if (!plan.lists.length) {
        host.appendChild(ce('div', {className: 'craft-empty'}, document.createTextNode(
            plan.missing.length
                ? 'Could not assign buys (missing house prices).'
                : 'Bags / craft-yourself cover all mats — no Auctionator list needed.',
        )));
    }
}

function renderSteps(state: CraftStoredState, ctx: CraftPriceContext) {
    const ol = qs('.main .craft-result .craft-steps-list') as HTMLOListElement | null;
    if (!ol) {
        return;
    }
    ol.replaceChildren();
    if (!state.cart.length) {
        ol.appendChild(ce('li', {className: 'craft-empty'}, document.createTextNode('Guided steps appear after you add crafts to the cart.')));
        return;
    }
    const plan = buildShoppingPlan(state, ctx);
    const steps = buildGuidedSteps(state, plan, ctx);
    for (const step of steps) {
        const li = ce('li', {className: 'craft-step'});
        if (step.characterName) {
            const name = ce('span', {className: 'craft-step-char'});
            name.textContent = step.characterName;
            name.style.color = classColor(step.characterClass || '');
            li.append(name, document.createTextNode(` — ${step.text}`));
        } else {
            li.textContent = step.text;
        }
        ol.appendChild(li);
    }
}

function renderDetailBody(detail: CraftDetailModel) {
    const body = qs('.main .craft-result .craft-detail-body') as HTMLElement | null;
    const charEl = qs('.main .craft-result .craft-detail-character') as HTMLElement | null;
    const title = qs('.main .craft-result .craft-detail-title') as HTMLElement | null;
    const rec = qs('.main .craft-result .craft-detail-recommended') as HTMLElement | null;
    if (!body || !charEl || !title || !rec) {
        return;
    }
    title.textContent = detail.recipe.itemName;
    charEl.replaceChildren();
    const name = ce('div', {className: 'craft-detail-char-name'});
    name.textContent = `Log into ${detail.characterName}`;
    name.style.color = classColor(detail.characterClass);
    const sub = ce('div', {className: 'craft-detail-char-sub'});
    sub.textContent = `${detail.characterClass} · ${detail.profession}`;
    charEl.append(name, sub);

    body.replaceChildren();
    const summary = ce('div', {className: 'craft-detail-summary'});
    summary.append(
        ce('div', {}, (() => { const d = ce('div'); d.append(document.createTextNode('Craft cost: '), moneyNode(detail.craftCost)); return d; })()),
        ce('div', {}, (() => { const d = ce('div'); d.append(document.createTextNode('Sell: '), moneyNode(detail.sellPrice)); return d; })()),
        ce('div', {}, (() => { const d = ce('div'); d.append(document.createTextNode('Profit: '), moneyNode(detail.profitGross)); return d; })()),
        ce('div', {}, (() => { const d = ce('div'); d.append(document.createTextNode('After fees: '), moneyNode(detail.profitAfterFees)); return d; })()),
    );
    body.appendChild(summary);

    const reagents = ce('div', {className: 'craft-detail-reagents'});
    reagents.appendChild(ce('h3', {}, document.createTextNode('Reagents')));
    for (const reagent of detail.reagents) {
        const row = ce('div', {className: 'craft-reagent-row'});
        row.appendChild(ce('div', {className: 'craft-reagent-name'}, document.createTextNode(
            `${reagent.name} · need ${reagent.need} · owned ${reagent.owned} · buy ${reagent.toBuy}`,
        )));
        const priceLine = ce('div', {className: 'craft-reagent-price'});
        priceLine.append(document.createTextNode('AH: '), moneyNode(reagent.ahUnit !== null && reagent.toBuy > 0 ? reagent.ahUnit * reagent.toBuy : (reagent.toBuy > 0 ? null : 0)));
        row.appendChild(priceLine);
        if (reagent.chain) {
            const chain = ce('div', {className: 'craft-vs-buy'});
            chain.appendChild(ce('div', {className: 'craft-vs-buy-title'}, document.createTextNode('Craft yourself vs buy on AH')));
            const ah = ce('div');
            ah.append(document.createTextNode(`Buy AH: `), moneyNode(reagent.chain.ahTotal));
            const craft = ce('div');
            craft.append(
                document.createTextNode(`Craft (`),
            );
            const cname = ce('span');
            cname.textContent = reagent.chain.craftCharacter || '?';
            cname.style.color = classColor(reagent.chain.craftCharacterClass || '');
            craft.append(cname, document.createTextNode(`): `), moneyNode(reagent.chain.craftTotal));
            const radios = ce('div', {className: 'craft-vs-buy-choices'});
            for (const choice of ['buy', 'craft'] as const) {
                const id = `craft-chain-${reagent.itemId}-${choice}`;
                const label = ce('label', {className: 'craft-check', htmlFor: id}) as HTMLLabelElement;
                const input = ce('input', {
                    type: 'radio',
                    name: `craft-chain-${reagent.itemId}`,
                    id,
                    value: choice,
                }) as HTMLInputElement;
                input.checked = reagent.chain.choice === choice;
                input.addEventListener('change', () => {
                    if (!input.checked) {
                        return;
                    }
                    const next = setCraftChainChoice(reagent.itemId, choice);
                    void refreshWorkflowPanels(next);
                });
                label.append(input, document.createTextNode(choice === 'buy' ? ' Buy on AH' : ' Craft yourself'));
                radios.appendChild(label);
            }
            const tip = ce('div', {className: 'craft-vs-buy-tip'});
            tip.textContent = `Suggested: ${reagent.chain.suggested === 'craft' ? 'craft yourself' : 'buy on AH'}`;
            chain.append(ah, craft, tip, radios);
            row.appendChild(chain);
        }
        reagents.appendChild(row);
    }
    body.appendChild(reagents);

    rec.replaceChildren();
    if (detail.recommended.length) {
        rec.appendChild(ce('h3', {}, document.createTextNode('Nearby by margins')));
        for (const item of detail.recommended) {
            const btn = ce('button', {type: 'button', className: 'craft-rec-btn'});
            const label = ce('span');
            label.textContent = item.itemName;
            const who = ce('span');
            who.textContent = ` · ${item.characterName}`;
            who.style.color = classColor(item.characterClass);
            btn.append(label, who, document.createTextNode(' · '), moneyNode(item.profit));
            btn.addEventListener('click', () => {
                void openCraftDetail({spellId: item.spellId, characterName: item.characterName});
            });
            rec.appendChild(btn);
        }
    }
}

export async function openCraftDetail(
    target: {spellId: number; characterName: string},
    state?: CraftStoredState,
) {
    selected = target;
    const current = state ?? loadCraftState();
    const ctx = lastCtx ?? await loadCraftPriceContext(current);
    lastCtx = ctx;
    const recommended = lastOpportunities.map(o => ({
        spellId: o.spellId,
        itemName: o.itemName,
        characterName: o.characterName,
        characterClass: o.characterClass,
        profitGross: o.profitGross,
        profitAfterFees: o.profitAfterFees,
    }));
    const detail = await buildCraftDetail(current, target.spellId, target.characterName, ctx, recommended);
    const section = qs('.main .craft-result .craft-detail') as HTMLElement | null;
    if (!section) {
        return;
    }
    if (!detail) {
        section.hidden = true;
        return;
    }
    section.hidden = false;
    renderDetailBody(detail);
    section.scrollIntoView({block: 'nearest'});
}

export function closeCraftDetail() {
    selected = null;
    const section = qs('.main .craft-result .craft-detail') as HTMLElement | null;
    if (section) {
        section.hidden = true;
    }
}

export function rememberOpportunities(opps: CraftOpportunity[]) {
    lastOpportunities = opps;
}

export async function refreshWorkflowPanels(state?: CraftStoredState) {
    const seq = ++workflowSeq;
    const current = state ?? loadCraftState();
    renderCart(current);
    try {
        const ctx = await loadCraftPriceContext(current);
        if (seq !== workflowSeq) {
            return;
        }
        lastCtx = ctx;
        renderFreshness(current, ctx);
        renderShopping(current, ctx);
        renderSteps(current, ctx);
        if (selected) {
            await openCraftDetail(selected, current);
        }
    } catch (err) {
        if (seq !== workflowSeq) {
            return;
        }
        const meta = qs('.main .craft-result .craft-shopping-meta') as HTMLElement | null;
        if (meta) {
            meta.textContent = err instanceof Error ? err.message : 'Workflow refresh failed.';
        }
    }
}

export function regenerateShoppingStrings() {
    const state = loadCraftState();
    if (!lastCtx) {
        void refreshWorkflowPanels(state).then(() => regenerateShoppingStrings());
        return;
    }
    const meta = makeShoppingMeta(lastCtx);
    const next = markShoppingGenerated(meta);
    void refreshWorkflowPanels(next);
}

export function clearCartUi() {
    const next = saveCraftSession({cart: [], shoppingMeta: undefined});
    closeCraftDetail();
    void refreshWorkflowPanels(next);
}

export function addSelectedToCart() {
    if (!selected) {
        return;
    }
    const qtyInput = qs('.main .craft-result input[name="craft-detail-qty"]') as HTMLInputElement | null;
    const qty = Math.max(1, Math.min(999, parseInt(qtyInput?.value || '1', 10) || 1));
    const opp = lastOpportunities.find(
        o => o.spellId === selected!.spellId && o.characterName.toLowerCase() === selected!.characterName.toLowerCase(),
    );
    const recipe = lastCtx?.recipes.get(selected.spellId);
    const line: CraftCartLine = {
        spellId: selected.spellId,
        itemId: opp?.itemId || recipe?.itemId || 0,
        itemName: opp?.itemName || recipe?.itemName || `Spell ${selected.spellId}`,
        itemCount: opp?.itemCount || recipe?.itemCount || 1,
        profession: opp?.profession || recipe?.prof || '',
        characterName: selected.characterName,
        characterClass: opp?.characterClass || '',
        qty,
    };
    if (!line.itemId) {
        return;
    }
    const next = addToCraftCart(line);
    void refreshWorkflowPanels(next);
}

export function initCraftPanels() {
    qs('.main .craft-result button.craft-detail-close')?.addEventListener('click', () => closeCraftDetail());
    qs('.main .craft-result button.craft-add-cart')?.addEventListener('click', () => addSelectedToCart());
    qs('.main .craft-result button.craft-clear-cart')?.addEventListener('click', () => {
        if (!loadCraftState().cart.length) {
            return;
        }
        if (!confirm('Clear the Craft cart?')) {
            return;
        }
        clearCartUi();
    });
    qs('.main .craft-result button.craft-regen-shopping')?.addEventListener('click', () => {
        regenerateShoppingStrings();
    });
}
