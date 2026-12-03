import {
    createElement as ce,
    createText as ct,
    emptyElement as ee,
    querySelector as qs
} from "./utils";
import {MS_HOUR, MS_MINUTE, MS_SEC} from "./constants";

import Auctions from "./Auctions";
import Categories from "./Categories";
import Realms from "./Realms";
import ScanState, {FINISHED_PHASES, ScanCoverage, ScanProgress, ScanStatus} from "./ScanState";
import Search from "./Search";
import * as Types from "./Types";

const REGION: Types.Region = 'us';
const THREAD_OPTIONS = [1, 2, 3, 4, 5, 6, 8, 12];
const DEFAULT_THREADS = 6;
const STALE_AFTER = MS_HOUR;
const POLL_RUNNING = 1 * MS_SEC;
const POLL_IDLE = 30 * MS_SEC;
const STORAGE_KEY_CATEGORIES = 'scan-categories';

type ScanCategoryDef = {
    classId: number;
    slug: string;
    name: string;
};

const FALLBACK_CATEGORIES: ScanCategoryDef[] = [
    {classId: 17, slug: 'pets', name: 'Mascotas de duelo'},
    {classId: 4, slug: 'armor', name: 'Armadura'},
    {classId: 2, slug: 'weapons', name: 'Armas'},
    {classId: 20, slug: 'housing', name: 'Vivienda / Decoracion'},
    {classId: 7, slug: 'tradegoods', name: 'Objetos comerciables'},
    {classId: 0, slug: 'consumables', name: 'Consumibles'},
    {classId: 3, slug: 'gems', name: 'Gemas'},
    {classId: 9, slug: 'recipes', name: 'Recetas'},
    {classId: 1, slug: 'containers', name: 'Contenedores'},
    {classId: 8, slug: 'enhancements', name: 'Mejoras de objeto'},
    {classId: 19, slug: 'profession', name: 'Profesion'},
    {classId: 16, slug: 'glyphs', name: 'Glifos'},
    {classId: 12, slug: 'quest', name: 'Mision'},
    {classId: 15, slug: 'miscellaneous', name: 'Miscelanea'},
];

const SLUG_BY_CLASS: Record<number, string> = {};
const FALLBACK_NAME_BY_SLUG: Record<string, string> = {};
FALLBACK_CATEGORIES.forEach(cat => {
    SLUG_BY_CLASS[cat.classId] = cat.slug;
    FALLBACK_NAME_BY_SLUG[cat.slug] = cat.name;
});

function classIdToSlug(classId: number): string {
    return SLUG_BY_CLASS[classId] ?? String(classId);
}

function getAvailableCategories(): ScanCategoryDef[] {
    const live = Categories.getTopLevelCategories();
    if (!live.length) {
        return FALLBACK_CATEGORIES;
    }

    return live.map(cat => ({
        classId: cat.classId,
        slug: classIdToSlug(cat.classId),
        name: cat.name,
    }));
}

type Mode = 'all'|'current'|'unscanned'|'stale'|'manual';

const MODES: {mode: Mode, label: () => string}[] = [
    {mode: 'all', label: () => `Todos los reinos (${connectedRealms().length})`},
    {mode: 'current', label: () => {
        const realm = Realms.getCurrentRealm();

        return realm ? `Solo mi reino actual (${realm.name})` : 'Solo mi reino actual (elige un reino arriba a la izquierda)';
    }},
    {mode: 'unscanned', label: () => 'Solo los que nunca se han escaneado'},
    {mode: 'stale', label: () => 'Los que nunca se escanearon o tienen mas de 1 hora'},
    {mode: 'manual', label: () => 'Seleccion manual'},
];

type ModuleVars = {
    status: ScanStatus|undefined;
    wasRunning: boolean;
    mode: Mode;
    selected: Set<number>;
    commodities: boolean;
    history: boolean;
    categoriesAll: boolean;
    categoriesTouched: boolean;
    selectedCategories: Set<string>;
    categoriesSignature: string;
    categoryChecks: Map<string, HTMLInputElement>;
    concurrency: number;
    concurrencyCustom: boolean;
    filter: string;
    built: boolean;
    pollTimer: number|undefined;
    error: string;
    rows: Map<number, {row: HTMLElement, checkbox: HTMLInputElement, time: HTMLElement, search: string}>;
    refs: {
        modeLabels: Map<Mode, HTMLElement>,
        manualBox: HTMLElement,
        realmList: HTMLElement,
        categoryList: HTMLElement,
        lastCategoriesText: HTMLElement,
        summary: HTMLElement,
        start: HTMLButtonElement,
        cancel: HTMLButtonElement,
        bar: HTMLElement,
        barFill: HTMLElement,
        progressText: HTMLElement,
        resultText: HTMLElement,
        errorText: HTMLElement,
        history: HTMLInputElement,
        commodities: HTMLInputElement,
        filter: HTMLInputElement,
        threads: HTMLSelectElement,
    }|undefined;
};

const my: ModuleVars = {
    status: undefined,
    wasRunning: false,
    mode: 'all',
    selected: new Set(),
    commodities: false,
    history: false,
    categoriesAll: true,
    categoriesTouched: false,
    selectedCategories: new Set(),
    categoriesSignature: '',
    categoryChecks: new Map(),
    concurrency: DEFAULT_THREADS,
    concurrencyCustom: false,
    filter: '',
    built: false,
    pollTimer: undefined,
    error: '',
    rows: new Map(),
    refs: undefined,
};

const connectedRealms = () => Realms.getRegionConnectedRealms(REGION);

function loadStoredCategories(available: ScanCategoryDef[]) {
    const validSlugs = new Set(available.map(c => c.slug));
    try {
        const raw = localStorage.getItem(STORAGE_KEY_CATEGORIES);
        if (!raw || raw === 'all') {
            my.categoriesAll = true;
            my.selectedCategories = new Set(validSlugs);
            return;
        }
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            const kept = parsed.map(v => String(v)).filter(slug => validSlugs.has(slug));
            my.selectedCategories = new Set(kept);
            my.categoriesAll = kept.length === validSlugs.size && validSlugs.size > 0;
            return;
        }
    } catch (e) {
        // Ignore storage errors.
    }
    my.categoriesAll = true;
    my.selectedCategories = new Set(validSlugs);
}

function saveStoredCategories(available: ScanCategoryDef[]) {
    my.categoriesTouched = true;
    my.categoriesAll = available.length > 0 && available.every(c => my.selectedCategories.has(c.slug));
    try {
        localStorage.setItem(
            STORAGE_KEY_CATEGORIES,
            my.categoriesAll ? 'all' : JSON.stringify([...my.selectedCategories])
        );
    } catch (e) {
        // Ignore storage errors.
    }
}

function getCategoryPayload(): 'all'|string[] {
    const available = getAvailableCategories();
    if (available.length > 0 && available.every(c => my.selectedCategories.has(c.slug))) {
        return 'all';
    }

    return available.filter(c => my.selectedCategories.has(c.slug)).map(c => c.slug);
}

function formatCategoryList(spec: 'all'|string[]|null|undefined): string {
    if (!spec) {
        return '';
    }
    if (spec === 'all') {
        return 'todas las categorias';
    }
    if (!spec.length) {
        return '';
    }
    const nameBySlug = new Map<string, string>();
    getAvailableCategories().forEach(c => nameBySlug.set(c.slug, c.name));

    return spec.map(slug => nameBySlug.get(slug) ?? FALLBACK_NAME_BY_SLUG[slug] ?? slug).join(', ');
}

function syncCategoryList() {
    const refs = my.refs;
    if (!refs) {
        return;
    }
    const available = getAvailableCategories();
    const signature = available.map(c => `${c.slug}:${c.name}`).join('|');
    if (signature === my.categoriesSignature) {
        return;
    }
    my.categoriesSignature = signature;

    if (!my.categoriesTouched) {
        loadStoredCategories(available);
    } else if (my.categoriesAll) {
        my.selectedCategories = new Set(available.map(c => c.slug));
    }

    ee(refs.categoryList);
    my.categoryChecks.clear();

    available.forEach(cat => {
        const input = ce('input', {type: 'checkbox'});
        input.checked = my.selectedCategories.has(cat.slug);
        input.addEventListener('change', () => {
            if (input.checked) {
                my.selectedCategories.add(cat.slug);
            } else {
                my.selectedCategories.delete(cat.slug);
            }
            saveStoredCategories(getAvailableCategories());
            renderPanel();
        });
        const label = ce('label', {className: 'scan-category', title: cat.name}, input);
        label.appendChild(ce('span', {}, ct(cat.name)));
        refs.categoryList.appendChild(label);
        my.categoryChecks.set(cat.slug, input);
    });
}

const getButton = () => qs('.main .search-bar button.scan') as HTMLButtonElement|null;
const getPanel = () => qs('.main .scan-panel') as HTMLElement|null;
const getStrip = () => qs('.main .scan-strip') as HTMLElement|null;

function ago(timestamp: number): string {
    const delta = Math.max(0, Date.now() - timestamp);
    if (delta < MS_MINUTE) {
        return 'hace menos de 1 min';
    }
    if (delta < 2 * MS_HOUR) {
        return `hace ${Math.round(delta / MS_MINUTE)} min`;
    }
    if (delta < 48 * MS_HOUR) {
        return `hace ${Math.round(delta / MS_HOUR)} h`;
    }

    return `hace ${Math.round(delta / (24 * MS_HOUR))} dias`;
}

function coverage(): ScanCoverage|undefined {
    return my.status?.coverage;
}

function isRunning(): boolean {
    return !!my.status?.running;
}

/**
 * Connected realm IDs that the current selection mode would scan, or 'all'.
 */
function targetIds(): number[]|'all' {
    const cov = coverage();
    const all = connectedRealms();
    switch (my.mode) {
        case 'all':
            return 'all';
        case 'current': {
            const realm = Realms.getCurrentRealm();

            return realm ? [realm.connectedId] : [];
        }
        case 'unscanned':
            return all.filter(cr => !cov?.realms[cr.id]).map(cr => cr.id);
        case 'stale':
            return all.filter(cr => {
                const at = cov?.realms[cr.id]?.at;

                return !at || Date.now() - at > STALE_AFTER;
            }).map(cr => cr.id);
        case 'manual':
            return [...my.selected].filter(id => all.some(cr => cr.id === id));
    }
}

function targetCount(): number {
    const ids = targetIds();

    return ids === 'all' ? connectedRealms().length : ids.length;
}

function scanSummaryText(): string {
    const cov = coverage();
    if (!cov) {
        return '';
    }
    if (!cov.scanned) {
        return 'Todavia no hay datos: pulsa Scan para escanear reinos.';
    }

    const lastCats = formatCategoryList(cov.lastCategories);
    const catsSuffix = lastCats && cov.lastCategories !== 'all' ? ` (ultima pasada: ${lastCats})` : '';

    return `Datos escaneados: ${cov.scanned} de ${cov.total} reinos. Ultimo escaneo ${ago(cov.newest)}` +
        (cov.scanned > 1 && cov.oldest !== cov.newest ? `, el mas antiguo ${ago(cov.oldest)}` : '') + `${catsSuffix}.`;
}

function realmTimeText(id: number): string {
    const scan: ScanProgress|null|undefined = my.status?.scan;
    const live = scan && !FINISHED_PHASES.includes(scan.phase) ? scan.realms[id] : undefined;
    if (live) {
        switch (live.state) {
            case 'pending':
                return 'en cola';
            case 'running':
                return 'escaneando...';
            case 'done':
                if (live.outcome === 'error') {
                    return 'error';
                }
                break;
        }
    }
    const at = coverage()?.realms[id]?.at;

    return at ? `escaneado ${ago(at)}` : 'nunca escaneado';
}

function renderStrip() {
    const strip = getStrip();
    const cov = coverage();
    if (!strip || !cov) {
        return;
    }
    strip.style.display = '';
    ee(strip);

    const scan = my.status?.scan;
    if (isRunning() && scan) {
        strip.dataset.running = '1';
        const pct = scan.total ? Math.round(scan.done / scan.total * 100) : 0;
        strip.appendChild(ct(`Escaneando... ${scan.done} de ${scan.total} (${pct}%). `));
    } else {
        delete strip.dataset.running;
    }
    strip.appendChild(ct(scanSummaryText() + ' '));
    strip.appendChild(ce('b', {}, ct('El Arbitrage Mode solo compara los reinos ya escaneados.')));
}

function renderButton() {
    const button = getButton();
    if (!button) {
        return;
    }
    const scan = my.status?.scan;
    if (isRunning() && scan) {
        button.textContent = `Scan ${scan.done}/${scan.total}`;
        button.dataset.running = '1';
    } else {
        button.textContent = 'Scan';
        delete button.dataset.running;
    }
}

function renderPanel() {
    const refs = my.refs;
    if (!refs || !my.built) {
        return;
    }
    const running = isRunning();
    const scan = my.status?.scan ?? undefined;

    my.refs?.modeLabels.forEach((label, mode) => {
        const def = MODES.find(m => m.mode === mode);
        if (def) {
            label.textContent = def.label();
        }
        const input = label.parentElement?.querySelector('input');
        if (input) {
            input.disabled = running || (mode === 'current' && !Realms.getCurrentRealm());
            input.checked = my.mode === mode;
        }
    });

    syncCategoryList();

    refs.manualBox.style.display = my.mode === 'manual' ? '' : 'none';
    refs.history.disabled = running;
    refs.history.checked = my.history;
    refs.commodities.disabled = running;
    refs.commodities.checked = my.commodities;
    refs.threads.disabled = running;
    refs.threads.value = String(my.concurrency);
    if (my.status?.defaults) {
        refs.threads.title = `Cuantos reinos se procesan a la vez (por defecto ${my.status.defaults.concurrency} segun ${my.status.defaults.cpus} nucleos de CPU, tope 6). Si Battle.net limita, el escaner baja este numero solo.`;
    }

    my.categoryChecks.forEach((input, slug) => {
        input.disabled = running;
        input.checked = my.selectedCategories.has(slug);
    });

    const lastCatsSpec = my.status?.coverage?.lastCategories ?? my.status?.scan?.categories ?? null;
    const lastCatsLabel = formatCategoryList(lastCatsSpec);
    refs.lastCategoriesText.style.display = lastCatsLabel ? '' : 'none';
    refs.lastCategoriesText.textContent = lastCatsLabel ? `Ultima pasada: ${lastCatsLabel}.` : '';

    my.rows.forEach((rec, id) => {
        rec.time.textContent = realmTimeText(id);
        rec.checkbox.disabled = running;
        rec.checkbox.checked = my.selected.has(id);
        const hidden = my.filter !== '' && !rec.search.includes(my.filter);
        rec.row.style.display = hidden ? 'none' : '';
        const live = scan && !FINISHED_PHASES.includes(scan.phase) ? scan.realms[id] : undefined;
        rec.row.dataset.state = live?.state ?? '';
    });

    const count = targetCount();
    const catPayload = getCategoryPayload();
    const noCategories = Array.isArray(catPayload) && catPayload.length === 0;
    const modeNote = my.history ? 'con historial por item' : 'modo rapido';
    const catNote = catPayload === 'all' ? 'todas las categorias' : `${catPayload.length} cat.`;
    const threadsNote = ` (${modeNote}, ${catNote}, ${my.concurrency} hilos)`;
    if (noCategories) {
        refs.summary.textContent = 'Selecciona al menos una categoria para escanear.';
    } else {
        refs.summary.textContent = my.mode === 'manual' ?
            `${my.selected.size} reino(s) seleccionado(s)${threadsNote}.` :
            `Se escanearan ${count} reino(s)` + (my.commodities ? ' y las commodities' : '') + `${threadsNote}.`;
    }
    refs.start.disabled = running || noCategories || (count === 0 && !my.commodities);
    refs.start.textContent = running ? 'Escaneando...' : 'Escanear';
    refs.cancel.style.display = running ? '' : 'none';
    refs.cancel.disabled = !!scan?.cancelled;
    refs.cancel.textContent = scan?.cancelled ? 'Cancelando...' : 'Cancelar';

    const showProgress = !!scan && (running || FINISHED_PHASES.includes(scan.phase));
    refs.bar.style.display = showProgress ? '' : 'none';
    refs.progressText.style.display = showProgress ? '' : 'none';
    if (scan && showProgress) {
        const pct = scan.total ? Math.round(scan.done / scan.total * 100) : (running ? 0 : 100);
        refs.barFill.style.width = `${pct}%`;
        if (running) {
            refs.progressText.textContent = scan.phase === 'deals' ?
                'Calculando arbitraje y ofertas...' :
                `${scan.done} de ${scan.total} reinos (${pct}%)` +
                (scan.cancelled ? ' - cancelando, terminando los que estan en curso...' : '');
        } else {
            refs.progressText.textContent = finalMessage(scan);
        }
    }

    refs.resultText.textContent = '';
    refs.errorText.textContent = my.error || '';
}

function finalMessage(scan: ScanProgress): string {
    const results = Object.values(scan.realms).filter(r => r.state === 'done');
    const errors = results.filter(r => r.outcome === 'error').length;
    const unchanged = results.filter(r => r.outcome === 'unchanged').length;
    const duration = scan.finishedAt ? Math.round((scan.finishedAt - scan.startedAt) / MS_SEC) : 0;
    const catLabel = formatCategoryList(scan.categories);
    const catTag = catLabel ? ` [${catLabel}]` : '';
    const base = `${results.length - errors} reino(s) escaneado(s)` +
        (unchanged ? ` (${unchanged} sin cambios: ya estaban al dia)` : '') +
        (errors ? `, ${errors} con error` : '') + ` en ${duration} s${catTag}.`;

    switch (scan.phase) {
        case 'cancelled':
            return `Escaneo cancelado. ${base}` + (scan.message ? ` ${scan.message}` : '');
        case 'error':
            return scan.message || 'El escaneo fallo.';
        default:
            return `Escaneo completado. ${base}` + (scan.message ? ` ${scan.message}` : '');
    }
}

function renderAll() {
    renderButton();
    renderStrip();
    renderPanel();
}

function buildPanel() {
    const panel = getPanel();
    if (!panel || my.built) {
        return;
    }
    my.built = true;

    const modeLabels = new Map<Mode, HTMLElement>();
    const modeList = ce('div', {className: 'scan-modes'});
    MODES.forEach(({mode}) => {
        const input = ce('input', {type: 'radio', name: 'scan-mode', value: mode});
        input.addEventListener('change', () => {
            my.mode = mode;
            renderPanel();
        });
        const text = ce('span');
        modeLabels.set(mode, text);
        const label = ce('label', {}, input);
        label.appendChild(text);
        modeList.appendChild(label);
    });

    const filter = ce('input', {type: 'text', placeholder: 'Buscar reino...', className: 'scan-filter'});
    filter.addEventListener('input', () => {
        my.filter = filter.value.trim().toLocaleLowerCase();
        renderPanel();
    });
    const selectVisible = ce('a', {className: 'scan-link'}, ct('Marcar visibles'));
    selectVisible.addEventListener('click', () => {
        my.rows.forEach((rec, id) => {
            if (rec.row.style.display !== 'none') {
                my.selected.add(id);
            }
        });
        renderPanel();
    });
    const selectNone = ce('a', {className: 'scan-link'}, ct('Desmarcar todos'));
    selectNone.addEventListener('click', () => {
        my.selected.clear();
        renderPanel();
    });
    const selectCurrent = ce('a', {className: 'scan-link'}, ct('Mi reino'));
    selectCurrent.addEventListener('click', () => {
        const realm = Realms.getCurrentRealm();
        if (realm) {
            my.selected.add(realm.connectedId);
            renderPanel();
        }
    });

    const realmList = ce('div', {className: 'scan-realm-list'});
    connectedRealms().forEach(cr => {
        const {name: crName, names} = Realms.getConnectedRealmNames(cr);
        const checkbox = ce('input', {type: 'checkbox'});
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) {
                my.selected.add(cr.id);
            } else {
                my.selected.delete(cr.id);
            }
            renderPanel();
        });
        const time = ce('span', {className: 'scan-realm-time'});
        const nameEle = ce('span', {className: 'scan-realm-name'}, ct(crName));
        if (names.length > 1) {
            nameEle.appendChild(ce('small', {}, ct(' + ' + names.slice(1).join(', '))));
        }
        nameEle.title = names.join(', ');
        const row = ce('label', {className: 'scan-realm'}, checkbox);
        row.appendChild(nameEle);
        row.appendChild(time);
        realmList.appendChild(row);
        my.rows.set(cr.id, {row, checkbox, time, search: names.join(' ').toLocaleLowerCase()});
    });

    const manualBox = ce('div', {className: 'scan-manual'});
    const tools = ce('div', {className: 'scan-tools'}, filter);
    tools.appendChild(selectVisible);
    tools.appendChild(selectNone);
    tools.appendChild(selectCurrent);
    manualBox.appendChild(tools);
    manualBox.appendChild(realmList);

    const optionsBox = ce('div', {className: 'scan-options'});
    optionsBox.appendChild(ce('div', {className: 'scan-options-title'}, ct('Que escanear')));

    const currentState = ce('input', {type: 'checkbox', checked: true, disabled: true});
    const currentStateLabel = ce('label', {
        className: 'scan-option scan-option-locked',
        title: 'Siempre activo: actualiza los precios y cantidades actuales de cada reino para busqueda, medianas de region y Arbitrage Mode.',
    }, currentState);
    currentStateLabel.appendChild(ct(' Estado actual (precios para busqueda y arbitraje)'));

    const history = ce('input', {type: 'checkbox'});
    history.addEventListener('change', () => {
        my.history = history.checked;
        renderPanel();
    });
    const historyLabel = ce('label', {
        className: 'scan-option',
        title: 'Escribe un archivo por item con todas las subastas individuales y el historial de precios para graficos. Muy lento en disco (miles de archivos por reino).',
    }, history);
    historyLabel.appendChild(ct(' Guardar historial por item (lento)'));

    const commodities = ce('input', {type: 'checkbox'});
    commodities.addEventListener('change', () => {
        my.commodities = commodities.checked;
        renderPanel();
    });
    const commoditiesLabel = ce('label', {
        className: 'scan-option',
        title: 'Materiales y otros items apilables se publican una sola vez para toda la region. La descarga es grande y lenta; no hace falta para mascotas ni equipo.',
    }, commodities);
    commoditiesLabel.appendChild(ct(' Incluir commodities (materiales apilables; descarga grande)'));

    const categoriesHeader = ce('div', {className: 'scan-categories-header'});
    categoriesHeader.appendChild(ce('span', {className: 'scan-categories-title'}, ct('Categorias')));
    const catAll = ce('a', {className: 'scan-link'}, ct('Todas'));
    catAll.addEventListener('click', () => {
        if (isRunning()) {
            return;
        }
        const available = getAvailableCategories();
        my.selectedCategories = new Set(available.map(c => c.slug));
        saveStoredCategories(available);
        renderPanel();
    });
    const catNone = ce('a', {className: 'scan-link'}, ct('Ninguna'));
    catNone.addEventListener('click', () => {
        if (isRunning()) {
            return;
        }
        my.selectedCategories.clear();
        saveStoredCategories(getAvailableCategories());
        renderPanel();
    });
    const catOnlyPets = ce('a', {className: 'scan-link'}, ct('Solo pets'));
    catOnlyPets.addEventListener('click', () => {
        if (isRunning()) {
            return;
        }
        my.selectedCategories = new Set(['pets']);
        saveStoredCategories(getAvailableCategories());
        renderPanel();
    });
    const catLinks = ce('span', {className: 'scan-categories-links'}, catAll);
    catLinks.appendChild(catNone);
    catLinks.appendChild(catOnlyPets);
    categoriesHeader.appendChild(catLinks);

    const categoryList = ce('div', {className: 'scan-category-list'});
    const categoriesHint = ce('div', {className: 'scan-categories-hint'}, ct(
        'Las categorias desmarcadas conservan los datos ya escaneados del reino.'
    ));
    const lastCategoriesText = ce('div', {className: 'scan-last-categories'});

    optionsBox.appendChild(currentStateLabel);
    optionsBox.appendChild(historyLabel);
    optionsBox.appendChild(commoditiesLabel);
    optionsBox.appendChild(categoriesHeader);
    optionsBox.appendChild(categoryList);
    optionsBox.appendChild(categoriesHint);
    optionsBox.appendChild(lastCategoriesText);

    const summary = ce('div', {className: 'scan-summary'});

    const start = ce('button', {className: 'scan-start'}, ct('Escanear'));
    start.addEventListener('click', async () => {
        my.error = '';
        const ids = targetIds();
        try {
            await ScanState.start(ids, my.commodities, my.concurrency, my.history, getCategoryPayload());
        } catch (e) {
            my.error = e instanceof Error ? e.message : String(e);
        }
        await poll();
    });
    const cancel = ce('button', {className: 'scan-cancel'}, ct('Cancelar'));
    cancel.addEventListener('click', async () => {
        my.error = '';
        try {
            await ScanState.cancel();
        } catch (e) {
            my.error = e instanceof Error ? e.message : String(e);
        }
        await poll();
    });
    const close = ce('button', {className: 'scan-close'}, ct('Cerrar'));
    close.addEventListener('click', () => togglePanel(false));
    const actions = ce('div', {className: 'scan-actions'}, start);
    actions.appendChild(cancel);
    actions.appendChild(close);

    const threads = ce('select', {
        className: 'scan-threads-select',
        title: 'Cuantos reinos se descargan a la vez. Si Battle.net limita, el escaner baja este numero solo.',
    });
    THREAD_OPTIONS.forEach(count => {
        threads.appendChild(ce('option', {value: String(count)}, ct(String(count))));
    });
    threads.value = String(my.concurrency);
    threads.addEventListener('change', () => {
        const parsed = parseInt(threads.value, 10);
        if (THREAD_OPTIONS.includes(parsed)) {
            my.concurrency = parsed;
            my.concurrencyCustom = true;
            renderPanel();
        }
    });
    const threadsLabel = ce('label', {className: 'scan-threads'}, ct('Hilos'));
    threadsLabel.appendChild(threads);

    const barFill = ce('div', {className: 'scan-bar-fill'});
    const bar = ce('div', {className: 'scan-bar'}, barFill);
    bar.style.display = 'none';
    const barRow = ce('div', {className: 'scan-bar-row'}, threadsLabel);
    barRow.appendChild(bar);
    const progressText = ce('div', {className: 'scan-progress-text'});
    const resultText = ce('div', {className: 'scan-result'});
    const errorText = ce('div', {className: 'scan-error'});

    const note = ce('div', {className: 'scan-note'}, ct(
        'El Arbitrage Mode (y la busqueda en cada reino) solo usa los reinos ya escaneados. ' +
        'Escanea mas reinos para ampliar la comparacion. Sin cambios = Blizzard aun no publico datos nuevos.'
    ));

    panel.appendChild(ce('h3', {}, ct('Escanear subastas (US)')));
    panel.appendChild(modeList);
    panel.appendChild(manualBox);
    panel.appendChild(optionsBox);
    panel.appendChild(summary);
    panel.appendChild(actions);
    panel.appendChild(barRow);
    panel.appendChild(progressText);
    panel.appendChild(resultText);
    panel.appendChild(errorText);
    panel.appendChild(note);

    my.refs = {
        modeLabels, manualBox, realmList, categoryList, lastCategoriesText, summary, start, cancel, bar, barFill,
        progressText, resultText, errorText, history, commodities, filter, threads,
    };
    syncCategoryList();
}

function togglePanel(open?: boolean) {
    const panel = getPanel();
    if (!panel) {
        return;
    }
    const show = open ?? panel.style.display === 'none';
    if (show) {
        buildPanel();
        panel.style.display = '';
        renderPanel();
        poll();
    } else {
        panel.style.display = 'none';
    }
}

function onFinished(scan: ScanProgress) {
    const useful = Object.values(scan.realms).some(r => r.state === 'done' && r.outcome !== 'error');
    if (!useful) {
        return;
    }
    Auctions.invalidateCaches();
    document.dispatchEvent(new CustomEvent('undermine:scan-finished'));
    Search.refresh().catch(e => console.error('Could not refresh search after scan', e));
}

async function poll() {
    window.clearTimeout(my.pollTimer);
    try {
        const status = await ScanState.getStatus();
        const wasRunning = my.wasRunning;
        my.status = status;
        my.wasRunning = status.running;
        if (!my.concurrencyCustom && status.defaults?.concurrency && THREAD_OPTIONS.includes(status.defaults.concurrency)) {
            my.concurrency = status.defaults.concurrency;
        }
        if (status.scan && wasRunning && !status.running) {
            onFinished(status.scan);
        }
    } catch (e) {
        my.status = undefined;
        my.wasRunning = false;
        const strip = getStrip();
        if (strip) {
            strip.style.display = 'none';
        }
        my.error = 'No se pudo contactar con el servidor local de escaneo.';
        renderPanel();

        my.pollTimer = window.setTimeout(poll, POLL_IDLE);

        return;
    }
    if (my.error === 'No se pudo contactar con el servidor local de escaneo.') {
        my.error = '';
    }
    renderAll();
    my.pollTimer = window.setTimeout(poll, isRunning() ? POLL_RUNNING : POLL_IDLE);
}

/**
 * Sets up the Scan button, panel and status strip.
 */
export function init() {
    const button = getButton();
    if (!button) {
        return;
    }
    button.addEventListener('click', event => {
        event.stopPropagation();
        togglePanel();
    });
    getPanel()?.addEventListener('click', event => event.stopPropagation());
    getStrip()?.addEventListener('click', () => togglePanel(true));
    document.addEventListener('click', () => togglePanel(false));
    document.addEventListener('undermine:open-scan', () => togglePanel(true));
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            togglePanel(false);
        }
    });
    qs('.main .search-bar select')?.addEventListener('change', () => renderPanel());

    poll();
}
