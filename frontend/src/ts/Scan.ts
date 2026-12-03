import {
    createElement as ce,
    createText as ct,
    emptyElement as ee,
    querySelector as qs
} from "./utils";
import {MS_HOUR, MS_MINUTE, MS_SEC} from "./constants";

import Auctions from "./Auctions";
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

    return `Datos escaneados: ${cov.scanned} de ${cov.total} reinos. Ultimo escaneo ${ago(cov.newest)}` +
        (cov.scanned > 1 && cov.oldest !== cov.newest ? `, el mas antiguo ${ago(cov.oldest)}` : '') + '.';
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
    const modeNote = my.history ? 'con historial por item' : 'modo rapido';
    const threadsNote = ` (${modeNote}, ${my.concurrency} hilos)`;
    refs.summary.textContent = my.mode === 'manual' ?
        `${my.selected.size} reino(s) seleccionado(s)${threadsNote}.` :
        `Se escanearan ${count} reino(s)` + (my.commodities ? ' y las commodities' : '') + `${threadsNote}.`;
    refs.start.disabled = running || (count === 0 && !my.commodities);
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
    const base = `${results.length - errors} reino(s) escaneado(s)` +
        (unchanged ? ` (${unchanged} sin cambios: ya estaban al dia)` : '') +
        (errors ? `, ${errors} con error` : '') + ` en ${duration} s.`;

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

    optionsBox.appendChild(currentStateLabel);
    optionsBox.appendChild(historyLabel);
    optionsBox.appendChild(commoditiesLabel);

    const summary = ce('div', {className: 'scan-summary'});

    const start = ce('button', {className: 'scan-start'}, ct('Escanear'));
    start.addEventListener('click', async () => {
        my.error = '';
        const ids = targetIds();
        try {
            await ScanState.start(ids, my.commodities, my.concurrency, my.history);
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
        modeLabels, manualBox, realmList, summary, start, cancel, bar, barFill,
        progressText, resultText, errorText, history, commodities, filter, threads,
    };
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
