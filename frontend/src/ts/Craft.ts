/**
 * Goblin Craft (Forever) mode shell — settings, house context, paste/import.
 * Mutually exclusive with Search/Detail. No network uploads of character data.
 */

import {createElement as ce, priceElement, querySelector as qs} from './utils';
import {parseCraftExport, type CraftCharacter, type CraftProfession} from './CraftExport';
import {
    formatHouseLabel,
    getForeverRulesetOptions,
    inferNormalFactionFromRealm,
    isCharacterEnabled,
    isProfessionVisible,
    resolveCraftContext,
    type CraftHouseKind,
    type CraftNormalFaction,
    type CraftProfitTarget,
    type CraftUserSettings,
} from './CraftSettings';
import {
    clearCraftData,
    importCraftExport,
    loadCraftSettings,
    loadCraftState,
    saveCraftSettings,
    type CraftStoredState,
} from './CraftStorage';
import {computeCraftOpportunities, type CraftOpportunity} from './CraftProfit';
import {
    initCraftPanels,
    openCraftDetail,
    rememberOpportunities,
    refreshWorkflowPanels,
} from './CraftPanels';
import Auctions from './Auctions';
import Detail from './Detail';
import Realms from './Realms';
import Search from './Search';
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

let craftOpen = false;
let contextRefreshSeq = 0;
let opportunitiesSeq = 0;

const CLASS_COLORS_FALLBACK = '#cccccc';

function getMainResult(): HTMLDivElement | null {
    return qs('.main .main-result') as HTMLDivElement | null;
}

function getCraftButton(): HTMLButtonElement | null {
    return qs('.main .search-bar button.craft') as HTMLButtonElement | null;
}

function getWelcome(): HTMLElement | null {
    return qs('.main .welcome') as HTMLElement | null;
}

function isForever(): boolean {
    return Realms.getCurrentProduct() === Types.Product.Forever;
}

function classColor(classFile: string): string {
    return CLASS_COLORS[classFile?.toUpperCase?.() ?? ''] ?? CLASS_COLORS_FALLBACK;
}

function moneyCell(value: Types.Money | null, missing = false): HTMLElement {
    const td = ce('td', {className: 'craft-money'});
    if (value === null || missing) {
        td.classList.add('craft-missing');
        td.textContent = 'no price';
        return td;
    }
    const wrap = ce('span', {className: value < 0 ? 'craft-loss' : 'craft-gain'});
    if (value < 0) {
        wrap.appendChild(document.createTextNode('-'));
    }
    wrap.appendChild(priceElement(Math.abs(value)));
    td.appendChild(wrap);
    return td;
}

function formatMargin(value: number | null, missing: boolean): string {
    if (missing || value === null || !Number.isFinite(value)) {
        return '—';
    }
    const rounded = Math.round(value * 10) / 10;
    return `${rounded}%`;
}

function renderOpportunityRow(opp: CraftOpportunity, optimize: CraftProfitTarget): HTMLTableRowElement {
    const tr = ce('tr', {className: opp.missingPrices ? 'craft-opp-missing' : 'craft-opp-row'}) as HTMLTableRowElement;
    const itemTd = ce('td', {className: 'craft-opp-item'});
    const title = ce('div', {className: 'craft-opp-name'});
    title.textContent = opp.itemCount > 1 ? `${opp.itemName} ×${opp.itemCount}` : opp.itemName;
    itemTd.appendChild(title);
    if (opp.name !== opp.itemName) {
        const sub = ce('div', {className: 'craft-opp-sub'});
        sub.textContent = opp.name;
        itemTd.appendChild(sub);
    }

    const profTd = ce('td');
    profTd.textContent = opp.profession;

    const charTd = ce('td', {className: 'craft-opp-char'});
    charTd.textContent = opp.characterName;
    charTd.style.color = classColor(opp.characterClass);

    const marginValue = optimize === 'gross' ? opp.marginGrossPct : opp.marginAfterFeesPct;
    const stockTd = ce('td', {className: 'craft-opp-stock'});
    if (opp.bagCovered) {
        stockTd.textContent = 'bags cover mats';
    } else if (opp.missingPrices) {
        stockTd.textContent = opp.missingParts.length
            ? `missing: ${opp.missingParts.slice(0, 3).join(', ')}${opp.missingParts.length > 3 ? '…' : ''}`
            : 'missing prices';
    } else {
        stockTd.textContent = 'need AH mats';
    }

    tr.append(
        itemTd,
        profTd,
        charTd,
        moneyCell(opp.craftCost, opp.craftCost === null),
        moneyCell(opp.sellPrice, opp.sellPrice === null),
        moneyCell(opp.profitGross, opp.profitGross === null),
        moneyCell(opp.profitAfterFees, opp.profitAfterFees === null),
        ce('td', {className: 'craft-opp-margin'}, document.createTextNode(formatMargin(marginValue, opp.missingPrices))),
        stockTd,
    );
    tr.style.cursor = 'pointer';
    tr.title = 'Open craft detail';
    tr.addEventListener('click', () => {
        void openCraftDetail({spellId: opp.spellId, characterName: opp.characterName});
    });
    return tr;
}

async function refreshOpportunities(state?: CraftStoredState) {
    const body = qs('.main .craft-result .craft-opportunities-body') as HTMLElement | null;
    const meta = qs('.main .craft-result .craft-opportunities-meta') as HTMLElement | null;
    const empty = qs('.main .craft-result .craft-opportunities-empty') as HTMLElement | null;
    const wrap = qs('.main .craft-result .craft-opportunities-table-wrap') as HTMLElement | null;
    if (!body || !meta) {
        return;
    }

    const seq = ++opportunitiesSeq;
    const current = state ?? loadCraftState();
    body.replaceChildren();
    meta.textContent = 'Calculating craft profits from Forever scan prices…';
    if (empty) {
        empty.style.display = 'none';
    }
    if (wrap) {
        wrap.style.display = '';
    }

    if (!current.characters.length) {
        meta.textContent = 'Import characters to rank known crafts.';
        if (empty) {
            empty.style.display = '';
            empty.textContent = 'Profit rankings appear here from your known recipes and Forever AH scan prices for the selected buy/sell houses.';
        }
        if (wrap) {
            wrap.style.display = 'none';
        }
        return;
    }

    try {
        const result = await computeCraftOpportunities(current);
        if (seq !== opportunitiesSeq) {
            return;
        }
        rememberOpportunities(result.opportunities);
        const optimize = current.settings.profitTarget;
        const priced = result.opportunities.filter(o => !o.missingPrices).length;
        const rankLabel = optimize === 'gross' ? 'gross profit' : 'profit after AH fees';
        meta.textContent = [
            `${result.matchedRecipeCount} matched crafts`,
            `${priced} with full prices`,
            `ranked by ${rankLabel}`,
            result.skippedNoItem ? `${result.skippedNoItem} unknown/no-item recipes skipped` : null,
        ].filter(Boolean).join(' · ');

        if (!result.opportunities.length) {
            if (empty) {
                empty.style.display = '';
                empty.textContent = 'No craftable recipes matched the Forever catalog for enabled characters/professions.';
            }
            if (wrap) {
                wrap.style.display = 'none';
            }
            void refreshWorkflowPanels(current);
            return;
        }

        if (wrap) {
            wrap.style.display = '';
        }
        if (empty) {
            empty.style.display = 'none';
        }
        // Show priced first already sorted; keep a reasonable list length for UI.
        const rows = result.opportunities.slice(0, 250);
        for (const opp of rows) {
            body.appendChild(renderOpportunityRow(opp, optimize));
        }
        if (result.opportunities.length > rows.length) {
            const note = ce('tr');
            const td = ce('td', {colSpan: 9, className: 'craft-opp-more'});
            td.textContent = `Showing top ${rows.length} of ${result.opportunities.length} crafts.`;
            note.appendChild(td);
            body.appendChild(note);
        }
        void refreshWorkflowPanels(current);
    } catch (err) {
        if (seq !== opportunitiesSeq) {
            return;
        }
        meta.textContent = 'Could not calculate opportunities.';
        if (empty) {
            empty.style.display = '';
            empty.textContent = err instanceof Error ? err.message : 'Opportunity calculation failed.';
        }
        if (wrap) {
            wrap.style.display = 'none';
        }
    }
}

function formatUpdated(iso?: string): string {
    if (!iso) {
        return 'unknown';
    }
    const t = Date.parse(iso);
    if (Number.isNaN(t)) {
        return iso;
    }
    try {
        return new Date(t).toLocaleString();
    } catch {
        return iso;
    }
}

function summarizeProfessions(character: CraftCharacter): string {
    if (!character.professions.length) {
        return 'No professions';
    }
    return character.professions
        .map(p => {
            const recipes = p.knownRecipeIds?.length ?? 0;
            return `${p.name} ${p.skillLevel}/${p.maxSkill} (${recipes} recipes)`;
        })
        .join(' · ');
}

function summarizeBags(character: CraftCharacter): string {
    const stacks = character.bags?.length ?? 0;
    const units = (character.bags ?? []).reduce((sum, b) => sum + (b.count || 0), 0);
    return `${stacks} stacks / ${units} items`;
}

function setStatus(message: string, kind: 'ok' | 'err' | 'info' = 'info') {
    const el = qs('.main .craft-result .craft-status') as HTMLElement | null;
    if (!el) {
        return;
    }
    el.textContent = message;
    el.dataset.kind = kind;
}

function collectProfessions(characters: CraftCharacter[]): CraftProfession[] {
    const map = new Map<number, CraftProfession>();
    for (const character of characters) {
        for (const profession of character.professions) {
            const prev = map.get(profession.id);
            if (!prev || profession.knownRecipeIds.length > prev.knownRecipeIds.length) {
                map.set(profession.id, profession);
            }
        }
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function readSettingsFromForm(): CraftUserSettings {
    const current = loadCraftSettings();
    const rulesetEl = qs('.main .craft-result select[name="craft-ruleset"]') as HTMLSelectElement | null;
    const factionEl = qs('.main .craft-result select[name="craft-normal-faction"]') as HTMLSelectElement | null;
    const buyNormalEl = qs('.main .craft-result input[name="craft-buy-normal"]') as HTMLInputElement | null;
    const buyNeutralEl = qs('.main .craft-result input[name="craft-buy-neutral"]') as HTMLInputElement | null;
    const sellEl = qs('.main .craft-result input[name="craft-sell-house"]:checked') as HTMLInputElement | null;
    const profitEl = qs('.main .craft-result input[name="craft-profit-target"]:checked') as HTMLInputElement | null;

    let buyNormal = buyNormalEl ? buyNormalEl.checked : current.buyNormal;
    let buyNeutral = buyNeutralEl ? buyNeutralEl.checked : current.buyNeutral;
    if (!buyNormal && !buyNeutral) {
        buyNormal = true;
        if (buyNormalEl) {
            buyNormalEl.checked = true;
        }
    }

    const hiddenProfessionIds: number[] = [];
    qs('.main .craft-result .craft-profession-list')?.querySelectorAll<HTMLInputElement>('input[data-profession-id]').forEach(input => {
        if (!input.checked) {
            const id = parseInt(input.dataset.professionId || '', 10);
            if (Number.isInteger(id)) {
                hiddenProfessionIds.push(id);
            }
        }
    });

    const ignoredCharacters: string[] = [];
    qs('.main .craft-result .craft-character-list')?.querySelectorAll<HTMLInputElement>('input[data-character-name]').forEach(input => {
        if (!input.checked) {
            const name = (input.dataset.characterName || '').trim().toLowerCase();
            if (name) {
                ignoredCharacters.push(name);
            }
        }
    });

    const normalFaction = (factionEl?.value === 'horde' ? 'horde' : 'alliance') as CraftNormalFaction;
    const sellHouse = (sellEl?.value === 'neutral' ? 'neutral' : 'normal') as CraftHouseKind;
    const profitTarget = (profitEl?.value === 'gross' ? 'gross' : 'afterFees') as CraftProfitTarget;

    return {
        ruleset: rulesetEl?.value ?? '',
        buyNormal,
        buyNeutral,
        sellHouse,
        normalFaction,
        profitTarget,
        hiddenProfessionIds,
        ignoredCharacters,
    };
}

function fillRulesetSelect(settings: CraftUserSettings) {
    const select = qs('.main .craft-result select[name="craft-ruleset"]') as HTMLSelectElement | null;
    if (!select) {
        return;
    }
    select.replaceChildren();
    select.appendChild(ce('option', {value: ''}, document.createTextNode('Follow current house selector')));
    for (const opt of getForeverRulesetOptions()) {
        select.appendChild(ce('option', {value: opt.value}, document.createTextNode(opt.label)));
    }
    const wanted = settings.ruleset;
    const match = Array.from(select.options).find(o => o.value === wanted);
    select.value = match ? wanted : '';
}

function applySettingsToForm(settings: CraftUserSettings) {
    fillRulesetSelect(settings);

    const factionEl = qs('.main .craft-result select[name="craft-normal-faction"]') as HTMLSelectElement | null;
    if (factionEl) {
        factionEl.value = settings.normalFaction;
    }

    const buyNormalEl = qs('.main .craft-result input[name="craft-buy-normal"]') as HTMLInputElement | null;
    const buyNeutralEl = qs('.main .craft-result input[name="craft-buy-neutral"]') as HTMLInputElement | null;
    if (buyNormalEl) {
        buyNormalEl.checked = settings.buyNormal;
    }
    if (buyNeutralEl) {
        buyNeutralEl.checked = settings.buyNeutral;
    }

    const sellInputs = document.querySelectorAll('.main .craft-result input[name="craft-sell-house"]') as NodeListOf<HTMLInputElement>;
    sellInputs.forEach(input => {
        input.checked = input.value === settings.sellHouse;
    });

    const profitInputs = document.querySelectorAll('.main .craft-result input[name="craft-profit-target"]') as NodeListOf<HTMLInputElement>;
    profitInputs.forEach(input => {
        input.checked = input.value === settings.profitTarget;
    });
}

function renderProfessionList(state: CraftStoredState) {
    const list = qs('.main .craft-result .craft-profession-list') as HTMLElement | null;
    if (!list) {
        return;
    }
    list.replaceChildren();
    const professions = collectProfessions(state.characters);
    if (!professions.length) {
        list.appendChild(ce('div', {className: 'craft-empty'}, document.createTextNode(
            'Import characters to choose which professions appear in Craft.',
        )));
        return;
    }
    for (const profession of professions) {
        const id = `craft-prof-${profession.id}`;
        const label = ce('label', {className: 'craft-check', htmlFor: id}) as HTMLLabelElement;
        const input = ce('input', {
            type: 'checkbox',
            id,
            dataset: {professionId: String(profession.id)},
        }) as HTMLInputElement;
        input.checked = isProfessionVisible(state.settings, profession.id);
        input.addEventListener('change', onSettingsChanged);
        const recipes = profession.knownRecipeIds?.length ?? 0;
        label.append(input, document.createTextNode(` ${profession.name} (${recipes} known recipes)`));
        list.appendChild(label);
    }
}

function renderCharacterList(state: CraftStoredState) {
    const list = qs('.main .craft-result .craft-character-list') as HTMLElement | null;
    const meta = qs('.main .craft-result .craft-import-meta') as HTMLElement | null;
    if (!list) {
        return;
    }
    list.replaceChildren();

    if (meta) {
        if (state.characters.length === 0) {
            meta.textContent = 'No characters imported yet.';
        } else {
            const enabled = state.characters.filter(c => isCharacterEnabled(state.settings, c.name)).length;
            const parts = [
                `${state.characters.length} character${state.characters.length === 1 ? '' : 's'}`,
                `${enabled} in use`,
                `last import ${formatUpdated(state.importedAt)}`,
            ];
            if (state.lastExportAt) {
                parts.push(`export stamped ${formatUpdated(state.lastExportAt)}`);
            }
            meta.textContent = parts.join(' · ');
        }
    }

    if (state.characters.length === 0) {
        list.appendChild(ce('div', {className: 'craft-empty'}, document.createTextNode(
            'Paste a Goblin Craft Forever JSON export below. Data stays in this browser only.',
        )));
        return;
    }

    for (const character of state.characters) {
        const row = ce('div', {className: 'craft-character-row'});
        const head = ce('div', {className: 'craft-character-head'});
        const toggleId = `craft-char-${character.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        const toggleLabel = ce('label', {className: 'craft-check craft-character-toggle', htmlFor: toggleId}) as HTMLLabelElement;
        const toggle = ce('input', {
            type: 'checkbox',
            id: toggleId,
            dataset: {characterName: character.name},
        }) as HTMLInputElement;
        toggle.checked = isCharacterEnabled(state.settings, character.name);
        toggle.addEventListener('change', onSettingsChanged);
        toggleLabel.append(toggle, document.createTextNode(' Use'));
        const name = ce('div', {className: 'craft-character-name'});
        name.textContent = character.name;
        name.style.color = classColor(character.class);
        head.append(name, toggleLabel);

        const sub = ce('div', {className: 'craft-character-sub'});
        const faction = character.faction ? ` · ${character.faction}` : '';
        sub.textContent = `${character.class}${faction} · updated ${formatUpdated(character.updatedAt)}`;
        const prof = ce('div', {className: 'craft-character-profs'});
        prof.textContent = summarizeProfessions(character);
        const bags = ce('div', {className: 'craft-character-bags'});
        bags.textContent = `Bags: ${summarizeBags(character)}`;
        row.append(head, sub, prof, bags);
        if (!toggle.checked) {
            row.dataset.ignored = '1';
        }
        list.appendChild(row);
    }
}

function formatScanAge(snapshot: number): string {
    if (!snapshot) {
        return 'no scan yet';
    }
    const ageMs = Date.now() - snapshot;
    if (ageMs < 60_000) {
        return 'just now';
    }
    const mins = Math.round(ageMs / 60_000);
    if (mins < 60) {
        return `${mins}m ago`;
    }
    const hours = Math.round(mins / 60);
    if (hours < 48) {
        return `${hours}h ago`;
    }
    return formatUpdated(new Date(snapshot).toISOString());
}

async function refreshContextPanel(settings: CraftUserSettings) {
    const summary = qs('.main .craft-result .craft-context-summary') as HTMLElement | null;
    const houses = qs('.main .craft-result .craft-context-houses') as HTMLElement | null;
    if (!summary || !houses) {
        return;
    }

    const seq = ++contextRefreshSeq;
    const ctx = resolveCraftContext(settings);
    const optimizeLabel = ctx.profitTarget === 'gross' ? 'gross profit' : 'profit after AH fees';
    const followNote = ctx.rulesetFollowsRealm ? ' (follows house selector)' : '';
    const buyLabels = [
        ctx.buyNormal ? formatHouseLabel('normal', ctx.normalFaction) : null,
        ctx.buyNeutral ? formatHouseLabel('neutral', ctx.normalFaction) : null,
    ].filter(Boolean);
    summary.textContent = [
        `Ruleset ${ctx.rulesetLabel}${followNote}`,
        `Buy: ${buyLabels.length ? buyLabels.join(' + ') : 'none selected'}`,
        `Sell: ${formatHouseLabel(ctx.sellKind, ctx.normalFaction)} (${ctx.sellCutPct}% cut)`,
        `Rank by ${optimizeLabel}`,
    ].join(' · ');

    houses.replaceChildren();
    const rows: Array<{label: string; realm?: Types.Realm; role: string}> = [
        {label: `Buy · ${formatHouseLabel('normal', ctx.normalFaction)}`, realm: ctx.buyNormal ? ctx.normalRealm : undefined, role: 'buy-normal'},
        {label: `Buy · ${formatHouseLabel('neutral', ctx.normalFaction)}`, realm: ctx.buyNeutral ? ctx.neutralRealm : undefined, role: 'buy-neutral'},
        {label: `Sell · ${formatHouseLabel(ctx.sellKind, ctx.normalFaction)}`, realm: ctx.sellRealm, role: 'sell'},
    ];

    for (const row of rows) {
        const el = ce('div', {className: 'craft-house-chip', dataset: {role: row.role}});
        if (!row.realm) {
            el.dataset.missing = '1';
            el.textContent = `${row.label}: not selected / unavailable`;
            houses.appendChild(el);
            continue;
        }
        el.textContent = `${row.label}: ${row.realm.name} — checking scan…`;
        houses.appendChild(el);
    }

    for (const row of rows) {
        if (!row.realm) {
            continue;
        }
        const chip = houses.querySelector(`[data-role="${row.role}"]`) as HTMLElement | null;
        if (!chip) {
            continue;
        }
        try {
            const state = await Auctions.getRealmStateFor(row.realm);
            if (seq !== contextRefreshSeq) {
                return;
            }
            const hasData = !!state.hasRealmData || state.snapshot > 0;
            chip.dataset.scanned = hasData ? '1' : '0';
            chip.textContent = hasData
                ? `${row.label}: ${row.realm.name} · scanned ${formatScanAge(state.snapshot)}`
                : `${row.label}: ${row.realm.name} · no Forever scan data yet`;
        } catch {
            if (seq !== contextRefreshSeq) {
                return;
            }
            chip.dataset.scanned = '0';
            chip.textContent = `${row.label}: ${row.realm.name} · scan status unavailable`;
        }
    }
}

function refreshFromStorage() {
    const state = loadCraftState();
    applySettingsToForm(state.settings);
    renderProfessionList(state);
    renderCharacterList(state);
    void refreshContextPanel(state.settings);
    void refreshOpportunities(state);
    void refreshWorkflowPanels(state);
}

function persistSettingsFromForm() {
    const settings = readSettingsFromForm();
    const state = saveCraftSettings(settings);
    renderProfessionList(state);
    renderCharacterList(state);
    void refreshContextPanel(state.settings);
    void refreshOpportunities(state);
    void refreshWorkflowPanels(state);
    return state;
}

function onSettingsChanged() {
    persistSettingsFromForm();
}

function maybeSyncNormalFactionFromRealm() {
    const settings = loadCraftSettings();
    const inferred = inferNormalFactionFromRealm(Realms.getCurrentRealm());
    if (!inferred || inferred === settings.normalFaction) {
        return;
    }
    // Only auto-sync when ruleset is following the selector, so explicit Craft picks stay sticky.
    if (settings.ruleset) {
        return;
    }
    saveCraftSettings({...settings, normalFaction: inferred});
}

function updateAvailability() {
    const btn = getCraftButton();
    const wrap = qs('.main .search-bar .craft-wrap') as HTMLElement | null;
    const forever = isForever();
    if (wrap) {
        wrap.hidden = !forever;
    }
    if (btn) {
        btn.disabled = !forever;
        btn.title = forever
            ? 'Goblin Craft (Forever) — settings, paste, and craft opportunities'
            : 'Goblin Craft is available only on WoW Forever';
    }
    if (!forever && craftOpen) {
        Craft.hide();
    }
}

function setCraftHash() {
    const realm = Realms.getCurrentRealm();
    if (!realm || realm.product !== Types.Product.Forever) {
        return;
    }
    const realmHash = Realms.getRealmHash(realm);
    const next = `#${realmHash}/craft`;
    if (location.hash !== next) {
        history.replaceState(null, '', next);
    }
}

const Craft = {
    isOpen(): boolean {
        return craftOpen;
    },

    hide() {
        if (!craftOpen && !getMainResult()?.dataset.craftMode) {
            return;
        }
        craftOpen = false;
        const mainResult = getMainResult();
        if (mainResult) {
            delete mainResult.dataset.craftMode;
        }
        const btn = getCraftButton();
        if (btn) {
            delete btn.dataset.active;
        }
    },

    show() {
        if (!isForever()) {
            setStatus('Craft is Forever-only. Switch the client to WoW Forever.', 'err');
            alert('Goblin Craft is available only when WoW Forever is selected.');
            return;
        }

        Detail.hide();
        Search.hide();
        const welcome = getWelcome();
        if (welcome) {
            welcome.style.display = 'none';
        }

        const mainResult = getMainResult();
        if (mainResult) {
            delete mainResult.dataset.detailMode;
            mainResult.dataset.craftMode = '1';
        }

        craftOpen = true;
        const btn = getCraftButton();
        if (btn) {
            btn.dataset.active = '1';
        }

        maybeSyncNormalFactionFromRealm();
        refreshFromStorage();
        setCraftHash();
        setStatus('Local paste only — character data never leaves this Goblin Exchange instance.', 'info');
    },

    init() {
        updateAvailability();
        initCraftPanels();
        refreshFromStorage();

        getCraftButton()?.addEventListener('click', event => {
            event.preventDefault();
            if (craftOpen) {
                Craft.hide();
                const welcome = getWelcome();
                if (welcome) {
                    welcome.style.display = '';
                }
                document.title = 'Goblin Exchange';
                return;
            }
            Craft.show();
            document.title = 'Goblin Craft — Goblin Exchange';
        });

        qs('.main .craft-result button.craft-import')?.addEventListener('click', () => {
            const textarea = qs('.main .craft-result textarea[name="craft-paste"]') as HTMLTextAreaElement | null;
            const raw = textarea?.value ?? '';
            const parsed = parseCraftExport(raw);
            if (!parsed.ok) {
                setStatus(parsed.error, 'err');
                return;
            }
            const state = importCraftExport(parsed.data);
            renderProfessionList(state);
            renderCharacterList(state);
            void refreshContextPanel(state.settings);
            void refreshOpportunities(state);
            void refreshWorkflowPanels(state);
            if (textarea) {
                textarea.value = '';
            }
            setStatus(
                `Imported ${parsed.data.characters.length} character(s). Merged by name (last paste wins). Stored locally only.`,
                'ok',
            );
        });

        qs('.main .craft-result button.craft-clear')?.addEventListener('click', () => {
            if (!confirm('Clear all Goblin Craft character data and settings from this browser? AH scan data is not touched.')) {
                return;
            }
            clearCraftData();
            refreshFromStorage();
            setStatus('Craft character data and settings cleared (local only).', 'ok');
        });

        qs('.main .craft-result button.craft-refresh-opps')?.addEventListener('click', () => {
            void refreshOpportunities();
            void refreshWorkflowPanels();
        });

        qs('.main .craft-result button.craft-sample')?.addEventListener('click', async () => {
            const textarea = qs('.main .craft-result textarea[name="craft-paste"]') as HTMLTextAreaElement | null;
            if (!textarea) {
                return;
            }
            try {
                const res = await fetch('/craft-sample-export.json', {cache: 'no-store'});
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`);
                }
                textarea.value = await res.text();
                setStatus('Sample Forever export loaded into the paste box (not imported yet).', 'info');
            } catch {
                setStatus('Could not load sample JSON. Paste an export from the GoblinCraft-Forever addon instead.', 'err');
            }
        });

        const settingsRoot = qs('.main .craft-result .craft-settings') as HTMLElement | null;
        settingsRoot?.addEventListener('change', event => {
            const target = event.target as HTMLElement | null;
            if (!target) {
                return;
            }
            if (target.closest('.craft-profession-list')) {
                // Profession checkboxes already bound in renderProfessionList.
                return;
            }
            onSettingsChanged();
        });

        // Leaving craft when searching or opening detail.
        qs('.main .search-bar button.search')?.addEventListener('click', () => Craft.hide(), true);
        qs('.main .search-bar button.scan')?.addEventListener('click', () => {
            Craft.hide();
        }, true);

        const realmSelect = qs('.main .search-bar select.realm-select') as HTMLSelectElement | null;
        realmSelect?.addEventListener('change', () => {
            if (!craftOpen || !isForever()) {
                return;
            }
            maybeSyncNormalFactionFromRealm();
            refreshFromStorage();
            setCraftHash();
        });

        Realms.registerProductCallback(() => {
            updateAvailability();
            if (!isForever()) {
                Craft.hide();
            }
        });
    },

    /**
     * Open Craft from a hash route (`…/craft`).
     */
    async openFromHash(): Promise<boolean> {
        if (!isForever()) {
            return false;
        }
        Craft.show();
        return true;
    },
};

export default Craft;
