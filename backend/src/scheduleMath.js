const Constants = require('./constants');

const DEFAULT_SNAPSHOTS_FOR_INTERVAL = 36;
const DEFAULT_MAX_SNAPSHOT_INTERVAL = 60 * Constants.MS_MINUTE;

/**
 * Computes the next expected check timestamp (ms) for a realm/house based on its
 * historical snapshot intervals and last check time.
 *
 * @param {{snapshot?: number, lastCheck?: number, snapshots?: number[]}} realmState
 * @param {{snapshotsForInterval?: number, maxSnapshotInterval?: number}} [options]
 * @returns {number}
 */
function computeNextCheckTimestamp(realmState, options = {}) {
    if (!realmState || !realmState.lastCheck) {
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
    computeNextCheckTimestamp,
};
