export type ScanRealmState = {
    state: 'pending'|'running'|'done';
    outcome?: 'updated'|'unchanged'|'error';
    at?: number;
    detail?: string;
};

export type ScanProgress = {
    phase: 'starting'|'realms'|'deals'|'done'|'cancelled'|'error';
    total: number;
    done: number;
    current: number[];
    startedAt: number;
    finishedAt: number|null;
    cancelled: boolean;
    error: string|null;
    message: string;
    commodities: boolean;
    history?: boolean;
    clean?: boolean;
    categories?: 'all'|string[];
    concurrency?: number;
    realms: Record<string, ScanRealmState>;
};

export type ScanCoverage = {
    total: number;
    scanned: number;
    newest: number;
    oldest: number;
    lastScanAt?: number|null;
    realms: Record<string, {at: number; snapshot?: number|null; source: 'scan'|'file'; outcome: string|null}>;
    commodities: {at: number; snapshot?: number|null}|null;
    dealsAt: number|null;
    lastCategories?: 'all'|string[]|null;
};

export type ScanStatus = {
    running: boolean;
    clearing?: boolean;
    scan: ScanProgress|null;
    coverage: ScanCoverage;
    auto: {minutes: number; nextAt: number|null};
    defaults?: {concurrency: number; cpus: number};
};

export type ScanClearResult = {
    cleared: boolean;
    removedIds: number[];
    remainingRealms: number;
};

export const FINISHED_PHASES = ['done', 'cancelled', 'error'];

async function call(path: string, body?: object): Promise<any> {
    const init: RequestInit = body === undefined ?
        {cache: 'no-store', mode: 'same-origin'} :
        {
            body: JSON.stringify(body),
            cache: 'no-store',
            headers: {'Content-Type': 'application/json'},
            method: 'POST',
            mode: 'same-origin',
        };
    const response = await fetch(path, init);
    let data: any = null;
    try {
        data = await response.json();
    } catch (e) {
        // Not JSON.
    }
    if (!response.ok) {
        throw new Error(data?.error || `Error ${response.status}`);
    }

    return data;
}

let lastStatus: ScanStatus|undefined;

const ScanState = {
    getStatus: (): Promise<ScanStatus> => call('api/scan/status').then((status: ScanStatus) => lastStatus = status),

    /** The most recently fetched status, if any. */
    getLast: (): ScanStatus|undefined => lastStatus,

    start: (
        realms: 'all'|number[],
        commodities: boolean,
        concurrency?: number,
        history = false,
        categories: 'all'|string[] = 'all',
        clean = false,
    ): Promise<void> =>
        call('api/scan', {realms, commodities, concurrency, history, categories, clean}),

    clear: (
        realms: 'all'|number[],
        commodities?: boolean,
    ): Promise<ScanClearResult> =>
        call('api/scan/clear', {realms, commodities}),

    cancel: (): Promise<void> => call('api/scan/cancel', {}),
};
export default ScanState;
