import * as Types from "./Types";

export type ScanRealmState = {
    state: 'pending'|'running'|'done';
    step?: 'downloading'|'processing';
    startedAt?: number;
    durationMs?: number;
    outcome?: 'updated'|'unchanged'|'error';
    at?: number;
    detail?: string;
};

export type ScanCleanProgress = {
    stage: 'deleting'|'updating-state';
    done: number;
    total: number;
    currentId: number|null;
    filesRemoved: number;
    bytesFreed: number;
};

export type ScanProgress = {
    region?: Types.Region;
    triggeredBy?: 'manual'|'auto';
    phase: 'starting'|'realms'|'deals'|'done'|'cancelled'|'error';
    stage?: 'cleaning'|'authenticating'|'scanning'|'rebuilding'|'done'|'cancelled'|'error';
    total: number;
    done: number;
    current: number[];
    startedAt: number;
    realmsStartedAt?: number|null;
    avgRealmMs?: number|null;
    cleanProgress?: ScanCleanProgress|null;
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

export type ClearProgress = {
    region?: Types.Region;
    phase: 'deleting'|'rebuilding'|'done'|'error';
    stage: 'deleting'|'updating-state'|'rebuilding-deals'|'done'|'error';
    total: number;
    done: number;
    currentId: number|null;
    removedIds: number[];
    remainingRealms: number;
    filesRemoved: number;
    bytesFreed: number;
    startedAt: number;
    finishedAt: number|null;
    error: string|null;
    message: string;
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
    dealsMinMedianGold?: number|null;
    dealsFormatVersion?: number|null;
    regionFormatVersion?: number|null;
    needsDealsRebuild?: boolean;
    lastCategories?: 'all'|string[]|null;
};

export type AutoScanPendingUpdate = {
    product: Types.Product;
    region: Types.Region;
    houses: number[];
    at: number;
    snapshot?: number|null;
};

export type AutoScanStatus = {
    mode: 'off'|'notify'|'scan';
    intervalMin: number;
    sentinels: 'current'|'all'|'rulesets';
    rulesets?: string[];
    expectedMinute?: number|null;
    leadMinutes?: number;
    probeIntervalSec?: number;
    maxWindowMin?: number;
    minutes: number;
    envOverrideMinutes?: number;
    nextAt: number|null;
    lastProbeAt: number|null;
    lastProbeOutcome?: 'unchanged'|'updated'|'error'|'no-data'|'no-credentials'|null;
    lastChangeAt?: number|null;
    lastError?: string|null;
    probing?: boolean;
    sentinelIds?: number[];
    pendingUpdate: AutoScanPendingUpdate|null;
    credentialsConfigured?: boolean;
};

export type ScanStatus = {
    region?: Types.Region;
    running: boolean;
    clearing?: boolean;
    scan: ScanProgress|null;
    clear?: ClearProgress|null;
    coverage: ScanCoverage;
    coverageByRegion?: Record<string, ScanCoverage>;
    products?: Record<string, {available: boolean}>;
    auto: AutoScanStatus;
    autoByRegion?: Record<string, AutoScanStatus>;
    defaults?: {concurrency: number; cpus: number};
};

export type ScanClearStartResult = {
    started: boolean;
    clearing: boolean;
    clear: ClearProgress;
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

const lastStatusByRegion: Record<string, ScanStatus> = {};

const ScanState = {
    getStatus: (region: Types.Region = 'us'): Promise<ScanStatus> =>
        call(`api/scan/status?region=${encodeURIComponent(region)}`).then((status: ScanStatus) => {
            lastStatusByRegion[region] = status;
            return status;
        }),

    /** The most recently fetched status for the given region, if any. */
    getLast: (region: Types.Region = 'us'): ScanStatus|undefined => lastStatusByRegion[region],

    start: (
        region: Types.Region,
        realms: 'all'|number[],
        commodities: boolean,
        concurrency?: number,
        history = false,
        categories: 'all'|string[] = 'all',
        clean = false,
    ): Promise<void> =>
        call('api/scan', {region, realms, commodities, concurrency, history, categories, clean}),

    clear: (
        region: Types.Region,
        realms: 'all'|number[],
        commodities?: boolean,
    ): Promise<ScanClearStartResult> =>
        call('api/scan/clear', {region, realms, commodities}),

    rebuildDeals: (
        region: Types.Region,
    ): Promise<{ok: boolean; region: Types.Region; dealsMinMedianGold: number}> =>
        call('api/deals/rebuild', {region}),

    probe: (
        region: Types.Region,
    ): Promise<{ok: boolean; auto: AutoScanStatus}> =>
        call('api/scan/probe', {region}),

    cancel: (): Promise<void> => call('api/scan/cancel', {}),
};
export default ScanState;
