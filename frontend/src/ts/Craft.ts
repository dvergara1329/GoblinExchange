/**
 * Goblin Craft (Forever) shell — paste/import surface for local character exports.
 * Mutually exclusive with Search/Detail. No network uploads of character data.
 */

import {createElement as ce, querySelector as qs} from './utils';
import {parseCraftExport, type CraftCharacter} from './CraftExport';
import {
    clearCraftData,
    importCraftExport,
    loadCraftState,
    type CraftStoredState,
} from './CraftStorage';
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

function getMainResult(): HTMLDivElement | null {
    return qs('.main .main-result') as HTMLDivElement | null;
}

function getCraftPane(): HTMLElement | null {
    return qs('.main .main-result .craft-result') as HTMLElement | null;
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
    return CLASS_COLORS[classFile?.toUpperCase?.() ?? ''] ?? '#cccccc';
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
            const parts = [
                `${state.characters.length} character${state.characters.length === 1 ? '' : 's'}`,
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
        const name = ce('div', {className: 'craft-character-name'});
        name.textContent = character.name;
        name.style.color = classColor(character.class);
        const sub = ce('div', {className: 'craft-character-sub'});
        const faction = character.faction ? ` · ${character.faction}` : '';
        sub.textContent = `${character.class}${faction} · updated ${formatUpdated(character.updatedAt)}`;
        const prof = ce('div', {className: 'craft-character-profs'});
        prof.textContent = summarizeProfessions(character);
        const bags = ce('div', {className: 'craft-character-bags'});
        bags.textContent = `Bags: ${summarizeBags(character)}`;
        row.append(name, sub, prof, bags);
        list.appendChild(row);
    }
}

function refreshFromStorage() {
    renderCharacterList(loadCraftState());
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
            ? 'Goblin Craft (Forever) — paste profession export'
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
        const welcome = getWelcome();
        if (welcome && !qs('.main .search-result-border.search-result-target')?.childElementCount) {
            // Leave welcome visibility to Home / Search; do not force-show here.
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

        refreshFromStorage();
        setCraftHash();
        setStatus('Local paste only — character data never leaves this Goblin Exchange instance.', 'info');

        const textarea = qs('.main .craft-result textarea[name="craft-paste"]') as HTMLTextAreaElement | null;
        textarea?.focus();
    },

    init() {
        updateAvailability();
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
            renderCharacterList(state);
            if (textarea) {
                textarea.value = '';
            }
            setStatus(
                `Imported ${parsed.data.characters.length} character(s). Merged by name (last paste wins). Stored locally only.`,
                'ok',
            );
        });

        qs('.main .craft-result button.craft-clear')?.addEventListener('click', () => {
            if (!loadCraftState().characters.length) {
                setStatus('Nothing to clear.', 'info');
                return;
            }
            if (!confirm('Clear all Goblin Craft character data from this browser? AH scan data is not touched.')) {
                return;
            }
            clearCraftData();
            refreshFromStorage();
            setStatus('Craft character data cleared (local only).', 'ok');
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

        // Leaving craft when searching or opening detail.
        qs('.main .search-bar button.search')?.addEventListener('click', () => Craft.hide(), true);
        qs('.main .search-bar button.scan')?.addEventListener('click', () => {
            // Scan panel can stay; craft should close so the main pane is free.
            Craft.hide();
        }, true);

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
