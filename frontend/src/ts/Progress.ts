import {querySelector as qs} from "./utils";

const my = Object.seal({
    runningFetchCount: 0,
    totalFetchCount: 0,

    area: qs('.main .progress') as HTMLElement|null,
    bar: qs('.main .progress .progress-bar-value') as HTMLElement|null,
});

/**
 * Manages a progress bar during HTTP fetch operations.
 */
const Progress = {
    /**
     * Returns a Response promise from fetch() but monitors the download progress in the UI.
     */
    async fetch(resource: URL|RequestInfo, options: RequestInit) {
        my.totalFetchCount++;
        my.runningFetchCount++;
        updateDisplay();

        const urlStr = typeof resource === 'string'
            ? resource
            : (resource instanceof URL ? resource.href : resource.url);
        const fetchOptions: RequestInit = (!options?.cache && /(?:^|\/)json\//.test(urlStr))
            ? {...options, cache: 'no-cache'}
            : options;

        const response = await window.fetch(resource, fetchOptions);
        if (!response.ok || !response.body) {
            my.runningFetchCount--;
            updateDisplay();

            return response;
        }

        // Keep the Last-Modified header: callers compare it to know whether cached parsed state is still current.
        const headers = new Headers();
        const lastModified = response.headers.get('last-modified');
        if (lastModified) {
            headers.set('last-modified', lastModified);
        }

        return new Response(new ReadableStream({
            start: async function (controller) {
                const reader = response.body?.getReader();
                while (reader) {
                    let {done, value} = await reader.read();
                    if (done) {
                        controller.close();

                        my.runningFetchCount--;
                        updateDisplay();

                        break;
                    }
                    controller.enqueue(value);
                }
            }
        }), {headers});
    }
};
export default Progress;

/**
 * Updates the UI to reflect how many fetches are in progress and how many have finished.
 */
function updateDisplay() {
    if (my.runningFetchCount === 0 || my.totalFetchCount === 0) {
        my.totalFetchCount = 0;
        if (my.area) {
            delete my.area.dataset.shown;
        }
    } else if (my.bar && my.area) {
        let finishedCount = my.totalFetchCount - my.runningFetchCount;
        my.bar.style.width = (finishedCount / my.totalFetchCount * 100) + '%';
        my.area.dataset.shown = '1';
    }
}
