// Puts TableSkim in another site's page. Load this script from the folder
// of the web app, then:
//
//   const viewer = TableSkim.embed(document.getElementById('viewer'), {
//       url: 'https://example.com/data.csv', // optional: opened at once
//   });
//   await viewer.open('https://example.com/other.parquet', { sheet: 'Sheet2' });
//   await viewer.open(fileFromAnInput); // a File, or a Blob with { name }
//
// open() resolves with { name, sheets } once the file is shown, and
// rejects with the reason it could not be. The app runs in an iframe and
// reads the file in the browser; a file of another origin needs CORS
// headers from its server. See "Embedding in other pages" in the manual
// (docs/en/web.md).
(function () {
    'use strict';
    const script = document.currentScript;
    const APP_URL = new URL('./', script ? script.src : document.baseURI).href;
    const OPTION_NAMES = ['name', 'header', 'encoding', 'skipMetaLines', 'sheet'];

    // The hash that makes the app open a URL as it starts.
    function hashOf(url, options) {
        const params = new URLSearchParams();
        params.set('url', new URL(url, document.baseURI).href);
        for (const key of OPTION_NAMES) if (options[key] !== undefined) params.set(key, String(options[key]));
        return '#' + params.toString();
    }

    function embed(target, options) {
        options = options || {};
        const container = typeof target === 'string' ? document.querySelector(target) : target;
        if (!container) throw new Error('TableSkim.embed: no element to put the viewer in');
        const app = new URL(options.app || APP_URL, document.baseURI);
        const iframe = document.createElement('iframe');
        iframe.title = options.title || 'TableSkim';
        // cross-origin-isolated lets the app use threads where this page is
        // isolated itself; the clipboard is for copying cells.
        iframe.allow = 'cross-origin-isolated; clipboard-read; clipboard-write';
        iframe.style.cssText = 'width: 100%; height: 100%; border: 0;';
        iframe.src = app.href + (options.url ? hashOf(options.url, options) : '');

        let serial = 0;
        const pending = new Map();
        let settleReady;
        const ready = new Promise((resolve, reject) => {
            settleReady = { resolve, reject };
        });
        ready.catch(() => {}); // only open()'s callers see it

        function listener(event) {
            if (event.source !== iframe.contentWindow || event.origin !== app.origin) return;
            const data = event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'tableskim:ready') {
                settleReady.resolve();
            } else if (data.type === 'tableskim:unavailable') {
                settleReady.reject(new Error(data.message || 'TableSkim cannot run here'));
            } else if ((data.type === 'tableskim:opened' || data.type === 'tableskim:error') && pending.has(data.id)) {
                const request = pending.get(data.id);
                pending.delete(data.id);
                if (data.type === 'tableskim:opened') request.resolve({ name: data.name, sheets: data.sheets });
                else request.reject(new Error(data.message));
            }
        }
        window.addEventListener('message', listener);
        container.appendChild(iframe);

        return {
            iframe,
            /** Resolves once the app can open files; rejects if it cannot run here. */
            ready,
            /** Opens a URL (absolute, or relative to this page), a File, or a Blob given a name. */
            open(source, openOptions) {
                openOptions = openOptions || {};
                return ready.then(
                    () =>
                        new Promise((resolve, reject) => {
                            const id = ++serial;
                            pending.set(id, { resolve, reject });
                            const message = { type: 'tableskim:open', id };
                            for (const key of OPTION_NAMES)
                                if (openOptions[key] !== undefined) message[key] = openOptions[key];
                            if (typeof source === 'string' || source instanceof URL)
                                message.url = new URL(source, document.baseURI).href;
                            else message.file = source;
                            iframe.contentWindow.postMessage(message, app.origin);
                        }),
                );
            },
            /** Removes the viewer. */
            destroy() {
                window.removeEventListener('message', listener);
                for (const request of pending.values()) request.reject(new Error('The viewer was removed'));
                pending.clear();
                iframe.remove();
            },
        };
    }

    window.TableSkim = Object.assign(window.TableSkim || {}, { embed });
})();
