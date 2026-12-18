// The app in another site's page: in an iframe, or a window that page
// opened. That page opens files by posting messages to the app's window
// (public/embed.js wraps them; docs/en/web.md describes them):
//   {type: 'tableskim:open', id, url | file, name, header, encoding, skipMetaLines, sheet}
// and gets {type: 'tableskim:opened', id, name, sheets} or
// {type: 'tableskim:error', id, message} back. Once the engine runs, the
// app posts {type: 'tableskim:ready'} to it ({type: 'tableskim:unavailable',
// message} if the engine cannot start). Nothing of the file but its name
// and sheet names is sent back.

import { errorText } from './hooks';
import { openOptionsOf, type RemoteRequest } from './remote';

export interface Opened {
    name: string;
    sheets: string[];
}

type Handler = (request: RemoteRequest) => Promise<Opened>;

let handler: Handler | null = null;
// Requests that came before the engine was ready.
const waiting: Array<(next: Handler) => void> = [];
let announced = false;

// The page embedding the app or having opened it, if any.
function embedder(): Window | null {
    if (window.parent !== window) return window.parent;
    return (window.opener as Window | null) ?? null;
}

function announce(message: object) {
    if (announced) return;
    announced = true;
    // Only that the app is ready, which anyone may know.
    embedder()?.postMessage(message, '*');
}

function requestOf(data: Record<string, unknown>): RemoteRequest {
    const name = typeof data.name === 'string' && data.name ? data.name : undefined;
    const request: RemoteRequest = {
        name,
        options: openOptionsOf(data),
        sheet: typeof data.sheet === 'string' && data.sheet ? data.sheet : undefined,
    };
    if (typeof data.url === 'string' && data.url) request.url = data.url;
    else if (data.file instanceof Blob) request.file = data.file;
    else if (data.file instanceof ArrayBuffer || ArrayBuffer.isView(data.file))
        request.file = new Blob([data.file as BlobPart]);
    else throw new Error('tableskim:open needs a url, or a file (a File, Blob or ArrayBuffer)');
    if (!(request.file instanceof File) && request.file && !name)
        throw new Error('tableskim:open needs the name of the file');
    return request;
}

/** Listens for the embedding page's messages; call before the engine starts. */
export function installEmbedApi() {
    window.addEventListener('message', (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (!data || typeof data !== 'object' || (data as { type?: unknown }).type !== 'tableskim:open') return;
        const source = event.source;
        if (!source || typeof (source as Window).postMessage !== 'function') return;
        const id = (data as { id?: unknown }).id;
        // The reply goes to the page that asked only (an opaque origin cannot be named).
        const reply = (message: object) =>
            (source as Window).postMessage({ ...message, id }, event.origin === 'null' ? '*' : event.origin);
        const run = (current: Handler) => {
            let request: RemoteRequest;
            try {
                request = requestOf(data as Record<string, unknown>);
            } catch (error) {
                reply({ type: 'tableskim:error', message: errorText(error) });
                return;
            }
            current(request).then(
                (opened) => reply({ type: 'tableskim:opened', name: opened.name, sheets: opened.sheets }),
                (error: unknown) => reply({ type: 'tableskim:error', message: errorText(error) }),
            );
        };
        if (handler) run(handler);
        else waiting.push(run);
    });
}

/** Opens the embedding page's requests with `next`, once the engine is ready. */
export function setEmbedHandler(next: Handler | null) {
    handler = next;
    if (!next) return;
    for (const run of waiting.splice(0)) run(next);
    announce({ type: 'tableskim:ready' });
}

/** The engine cannot start: requests fail with `message`. */
export function setEmbedUnavailable(message: string) {
    announce({ type: 'tableskim:unavailable', message });
    setEmbedHandler(() => Promise.reject(new Error(message)));
}
