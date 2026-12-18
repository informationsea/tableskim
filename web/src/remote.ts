// Files opened from the network: named by the page's URL hash
// (#url=...) or by the page that embeds the app (src/embed.ts). The file is
// downloaded whole into a Blob and opened as a chosen file is, since the
// core reads a File through WORKERFS.

import type { HeaderMode, OpenOptions } from './protocol';

/** A file to open, from the URL hash or an embedding page. */
export interface RemoteRequest {
    url?: string; // absolute, or relative to the app's page
    file?: Blob; // given by an embedding page instead of a URL
    name?: string; // the file's name; its extension decides the format
    options: OpenOptions;
    sheet?: string; // the sheet to show first
}

const HEADER_MODES: HeaderMode[] = ['auto', 'yes', 'no'];

function flag(value: string | null): boolean | undefined {
    if (value === null) return undefined;
    return !['0', 'false', 'no', 'off'].includes(value.toLowerCase());
}

/** The options of a request as an embedding page or a hash gives them, checked. */
export function openOptionsOf(source: { header?: unknown; encoding?: unknown; skipMetaLines?: unknown }): OpenOptions {
    const options: OpenOptions = {};
    if (HEADER_MODES.includes(source.header as HeaderMode)) options.header = source.header as HeaderMode;
    if (typeof source.encoding === 'string' && source.encoding) options.encoding = source.encoding;
    if (typeof source.skipMetaLines === 'boolean') options.skipMetaLines = source.skipMetaLines;
    return options;
}

/**
 * The request in a URL hash, such as
 * #url=https%3A%2F%2Fexample.com%2Fdata.csv&header=no&sheet=Sheet2, or null.
 */
export function parseHash(hash: string): RemoteRequest | null {
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const url = params.get('url');
    if (!url) return null;
    return {
        url,
        name: params.get('name') || undefined,
        options: openOptionsOf({
            header: params.get('header') ?? undefined,
            encoding: params.get('encoding') ?? undefined,
            skipMetaLines: flag(params.get('skipMetaLines')),
        }),
        sheet: params.get('sheet') || undefined,
    };
}

/** The absolute URL of a request, which must be HTTP(S); throws otherwise. */
export function resolveUrl(url: string): URL {
    let resolved: URL;
    try {
        resolved = new URL(url, document.baseURI);
    } catch {
        throw new Error(`Not a URL: ${url}`);
    }
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:')
        throw new Error(`Only http and https URLs can be opened: ${url}`);
    return resolved;
}

// The name in a Content-Disposition header (filename* first, RFC 6266).
function dispositionName(header: string | null): string | null {
    if (!header) return null;
    const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
    if (extended) {
        try {
            return decodeURIComponent(extended[2].trim());
        } catch {
            // Not percent-encoded as it should be: try the plain name.
        }
    }
    const plain = /filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]+)/i.exec(header);
    if (!plain) return null;
    return (plain[2] !== undefined ? plain[2].replace(/\\(.)/g, '$1') : plain[1]).trim() || null;
}

/** The file name of a URL: its last path segment, decoded. */
export function urlFileName(url: URL): string {
    const segment = url.pathname.split('/').pop() ?? '';
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

// Paths are not names: keep the last component.
function baseName(name: string): string {
    return name.split(/[/\\]/).pop() ?? '';
}

export interface DownloadProgress {
    received: number;
    total: number | null; // null when the server does not say
}

/**
 * Downloads a URL into a File named by `name`, else by the response's
 * Content-Disposition, else by the URL's last path segment. Another
 * origin's file needs CORS (Access-Control-Allow-Origin) from its server.
 */
export async function downloadFile(
    url: URL,
    name: string | undefined,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
): Promise<File> {
    let response: Response;
    try {
        response = await fetch(url, { signal });
    } catch (error) {
        if (signal.aborted) throw error;
        // fetch says only "Failed to fetch", whatever happened.
        throw new Error(
            `Cannot download ${url.href}: the server cannot be reached, or it does not allow this page ` +
                '(another origin must allow it with CORS headers).',
            { cause: error },
        );
    }
    if (!response.ok) throw new Error(`Cannot download ${url.href}: HTTP ${response.status} ${response.statusText}`);
    const fileName =
        baseName(name ?? '') ||
        baseName(dispositionName(response.headers.get('Content-Disposition')) ?? '') ||
        urlFileName(new URL(response.url || url.href)) ||
        'download';
    // Content-Length counts the bytes as sent, which may be compressed.
    const length = Number(response.headers.get('Content-Length'));
    const total = response.headers.get('Content-Encoding') || !(length > 0) ? null : length;
    const chunks: BlobPart[] = [];
    let received = 0;
    onProgress({ received, total });
    if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.byteLength;
            onProgress({ received, total });
        }
    }
    return new File(chunks, fileName, { type: response.headers.get('Content-Type') ?? '' });
}
