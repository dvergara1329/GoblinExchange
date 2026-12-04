const Constants = require('./constants');

const DEFAULT_SNAPSHOTS_FOR_INTERVAL = 36;
const DEFAULT_MAX_SNAPSHOT_INTERVAL = 60 * Constants.MS_MINUTE;
const MIN_PROBE_INTERVAL_SEC = 15;
const MAX_PROBE_INTERVAL_SEC = 3600;
const DEFAULT_PROBE_INTERVAL_SEC = 60;
const DEFAULT_LEAD_MINUTES = 2;
const DEFAULT_MAX_WINDOW_MIN = 10;

function isValidExpectedMinute(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 59;
}

/**
 * Builds candidate hourly expected-update timestamps (ms) around `now` for the
 * given clock minute (0-59), using local clock hours (safe across DST changes).
 *
 * @param {number} now
 * @param {number} expectedMinute
 * @returns {number[]}
 */
function buildExpectedMinuteCandidates(now, expectedMinute) {
    const out = [];
    const base = new Date(now);
    const baseHour = base.getHours();
    for (let offset = -1; offset <= 2; offset++) {
        const d = new Date(base.getTime());
        d.setHours(baseHour + offset, expectedMinute, 0, 0);
        out.push(d.getTime());
    }
    return out;
}

/**
 * Computes the next check timestamp (ms) when the user explicitly configured an
 * expected update minute (0-59), lead time, probe cadence, and post-minute max window.
 *
 * Strategy:
 * - Start probing `leadMinutes` before `expectedMinute` (windowStart).
 * - Inside [windowStart, windowEnd] (where windowEnd = expectedAt + maxWindowMin),
 *   probe every `probeIntervalMs` until a new snapshot arrives (snapshot >= satisfiedFrom).
 * - Outside the window (before windowStart or after windowEnd), wait for the next
 *   windowStart, capped by `backupIntervalMs` as a safety fallback.
 *
 * @param {{snapshot?: number, lastCheck?: number}} realmState
 * @param {object} options
 * @returns {number}
 */
function computeExpectedMinuteNextCheck(realmState, options) {
    const now = typeof options.now === 'number' && Number.isFinite(options.now)
        ? options.now
        : Date.now();
    const expectedMinute = options.expectedMinute;
    const leadMinutes = typeof options.leadMinutes === 'number' && Number.isFinite(options.leadMinutes)
        ? Math.max(0, Math.min(30, Math.round(options.leadMinutes)))
        : DEFAULT_LEAD_MINUTES;
    const maxWindowMin = typeof options.maxWindowMin === 'number' && Number.isFinite(options.maxWindowMin)
        ? Math.max(1, Math.min(30, Math.round(options.maxWindowMin)))
        : DEFAULT_MAX_WINDOW_MIN;
    const minProbeMs = typeof options.minProbeIntervalMs === 'number' && Number.isFinite(options.minProbeIntervalMs)
        ? Math.max(50, options.minProbeIntervalMs)
        : MIN_PROBE_INTERVAL_SEC * Constants.MS_SEC;
    const probeIntervalMs = typeof options.probeIntervalMs === 'number' && Number.isFinite(options.probeIntervalMs)
        ? Math.max(minProbeMs, Math.min(MAX_PROBE_INTERVAL_SEC * Constants.MS_SEC, Math.round(options.probeIntervalMs)))
        : DEFAULT_PROBE_INTERVAL_SEC * Constants.MS_SEC;
    const backupIntervalMs = typeof options.backupIntervalMs === 'number' && Number.isFinite(options.backupIntervalMs) && options.backupIntervalMs > 0
        ? options.backupIntervalMs
        : DEFAULT_MAX_SNAPSHOT_INTERVAL;

    const snapshot = realmState?.snapshot || 0;
    const lastCheck = realmState?.lastCheck || snapshot || 0;
    const leadMs = leadMinutes * Constants.MS_MINUTE;
    const maxWinMs = maxWindowMin * Constants.MS_MINUTE;

    const candidates = buildExpectedMinuteCandidates(now, expectedMinute);

    for (let i = 0; i < candidates.length; i++) {
        const expectedAt = candidates[i];
        const windowStart = expectedAt - leadMs;
        const windowEnd = expectedAt + maxWinMs;
        // Allow up to 60s early Last-Modified tolerance when leadMinutes === 0.
        const satisfiedFrom = Math.min(windowStart, expectedAt - Constants.MS_MINUTE);

        // Snapshot already covers this cycle -> skip to next hour's cycle.
        if (snapshot > 0 && snapshot >= satisfiedFrom) {
            continue;
        }

        // Window already elapsed without a new snapshot -> check next cycle.
        if (windowEnd < now) {
            continue;
        }

        // Before the window opens: wait until windowStart, capped by backupIntervalMs.
        if (now < windowStart) {
            const backupAt = lastCheck > 0 ? lastCheck + backupIntervalMs : windowStart;
            return Math.min(windowStart, backupAt);
        }

        // Inside [windowStart, windowEnd]: probe immediately if not yet probed in this window,
        // otherwise every probeIntervalMs until windowEnd.
        if (lastCheck < windowStart) {
            return windowStart;
        }

        const nextInWindow = lastCheck + probeIntervalMs;
        if (nextInWindow <= windowEnd) {
            return nextInWindow;
        }

        // Next probe would fall past windowEnd -> wait for next cycle's windowStart or backup.
        const nextExpected = candidates[i + 1] || (expectedAt + Constants.MS_HOUR);
        const nextWindowStart = nextExpected - leadMs;
        const backupAt = lastCheck + backupIntervalMs;
        return Math.min(nextWindowStart, backupAt);
    }

    return (lastCheck || now) + backupIntervalMs;
}

/**
 * Computes the next expected check timestamp (ms) for a realm/house based on its
 * historical snapshot intervals and last check time, or an explicit user-configured
 * expected update minute window when `options.expectedMinute` (0-59) is provided.
 *
 * @param {{snapshot?: number, lastCheck?: number, snapshots?: number[]}} realmState
 * @param {{
 *   snapshotsForInterval?: number,
 *   maxSnapshotInterval?: number,
 *   now?: number,
 *   expectedMinute?: number|null,
 *   leadMinutes?: number,
 *   probeIntervalMs?: number,
 *   minProbeIntervalMs?: number,
 *   maxWindowMin?: number,
 *   backupIntervalMs?: number,
 * }} [options]
 * @returns {number}
 */
function computeNextCheckTimestamp(realmState, options = {}) {
    if (!realmState || (!realmState.lastCheck && !realmState.snapshot)) {
        return 0;
    }

    if (isValidExpectedMinute(options.expectedMinute)) {
        return computeExpectedMinuteNextCheck(realmState, options);
    }

    if (!realmState.lastCheck) {
        return 0;
    }

    const snapshotsForInterval = options.snapshotsForInterval || DEFAULT_SNAPSHOTS_FOR_INTERVAL;
    const maxSnapshotInterval = options.maxSnapshotInterval || DEFAULT_MAX_SNAPSHOT_INTERVAL;

    let minInterval;
    {
        const snapshots = realmState.snapshots || [];
        const intervals = snapshots
            .slice(-1 * snapshotsForInterval)
            .map((value, index, array) => index === 0 ? null : (value - array[index - 1]));
        intervals[0] = maxSnapshotInterval;

        const windows = intervals
            .map((value, index, array) => Math.max(...array.slice(index, index + 3)));

        minInterval = Math.min(maxSnapshotInterval, ...windows);
    }

    const expectedUpdate = (realmState.snapshot || realmState.lastCheck) + minInterval;
    const overdue = realmState.lastCheck - expectedUpdate;

    if (overdue < 0) {
        return Math.max(
            expectedUpdate - 45 * Constants.MS_SEC,
            realmState.lastCheck + Constants.MS_MINUTE,
        );
    }

    if (overdue < 5 * Constants.MS_MINUTE) {
        return realmState.lastCheck + Constants.MS_MINUTE;
    }

    if (overdue < 30 * Constants.MS_MINUTE) {
        return realmState.lastCheck + 5 * Constants.MS_MINUTE;
    }

    if (overdue < 120 * Constants.MS_MINUTE) {
        return realmState.lastCheck + 15 * Constants.MS_MINUTE;
    }

    return realmState.lastCheck + 30 * Constants.MS_MINUTE;
}

module.exports = {
    DEFAULT_SNAPSHOTS_FOR_INTERVAL,
    DEFAULT_MAX_SNAPSHOT_INTERVAL,
    MIN_PROBE_INTERVAL_SEC,
    MAX_PROBE_INTERVAL_SEC,
    DEFAULT_PROBE_INTERVAL_SEC,
    DEFAULT_LEAD_MINUTES,
    DEFAULT_MAX_WINDOW_MIN,
    isValidExpectedMinute,
    computeExpectedMinuteNextCheck,
    computeNextCheckTimestamp,
};
