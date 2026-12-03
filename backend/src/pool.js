const os = require('os');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const SCAN_CONCURRENCY_DEFAULT_CAP = 6;

/**
 * Returns the logical CPU core count on this host (minimum 1).
 *
 * @return {number}
 */
function getCpuCount() {
    const cpus = os.cpus();

    return Array.isArray(cpus) && cpus.length > 0 ? cpus.length : 1;
}

/**
 * Default scan concurrency when each realm runs in its own child process:
 * leaves one core free for the parent process / local server / OS when possible,
 * and caps at 6 to stay within Battle.net rate limits.
 *
 * @param {number} [cap]
 * @return {number}
 */
function getDefaultConcurrency(cap = SCAN_CONCURRENCY_DEFAULT_CAP) {
    const cpus = getCpuCount();
    const cpuBound = cpus > 1 ? cpus - 1 : 1;

    return Math.max(1, Math.min(cap, cpuBound));
}

/**
 * Runs worker(item) over items with at most getLimit() calls in flight.
 * getLimit() is read each time a slot opens, so the caller can shrink it
 * while work is already running (for example after an HTTP 429).
 *
 * @param {Array} items
 * @param {function(*): Promise<void>} worker
 * @param {function(): number} getLimit
 */
async function mapPool(items, worker, getLimit) {
    const queue = items.slice();
    const running = new Set();

    const launch = () => {
        let limit = Number(getLimit());
        if (!Number.isFinite(limit) || limit < 0) {
            limit = 1;
        }
        while (limit > 0 && queue.length && running.size < limit) {
            const item = queue.shift();
            let task;
            task = Promise.resolve()
                .then(() => worker(item))
                .catch(error => {
                    console.error(error);
                })
                .finally(() => running.delete(task));
            running.add(task);
        }
    };

    while (queue.length || running.size) {
        launch();
        if (!running.size) {
            if (!queue.length || Number(getLimit()) <= 0) {
                break;
            }
            await sleep(20);
            continue;
        }
        await Promise.race(running);
    }
}

module.exports = {mapPool, getCpuCount, getDefaultConcurrency};
