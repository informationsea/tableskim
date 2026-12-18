// The TableSkim web app: one file at a time, read in this browser by the
// core running in a worker.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TableSkimClient } from './client';
import { CheckpointBanner, MessageBanner } from './components/Banners';
import { DropOverlay, EmptyState } from './components/EmptyState';
import { CodeDialog } from './components/CodeDialog';
import { ExportDialog } from './components/ExportDialog';
import { FilterPane } from './components/FilterPane';
import { FormatDialog } from './components/FormatDialog';
import { GoToDialog } from './components/GoToDialog';
import { GroupByDialog } from './components/GroupByDialog';
import { HistogramDialog } from './components/HistogramDialog';
import { Menu, type MenuItem } from './components/Menu';
import { ScatterDialog } from './components/ScatterDialog';
import { type SearchRun, SearchPane } from './components/SearchPane';
import { ContentPane } from './components/ContentPane';
import { ConvertDialog } from './components/ConvertDialog';
import { SheetTabs } from './components/SheetTabs';
import { Sidebar, SIDEBAR_MIN_WIDTH, type SidebarTab } from './components/Sidebar';
import { SqlPanel } from './components/SqlPanel';
import { StatsPanel } from './components/StatsPanel';
import { StatusBar } from './components/StatusBar';
import { type Tool, Toolbar } from './components/Toolbar';
import { type Cell, type ContextTarget, type Range, StaleRowsError } from './grid/controller';
import { Grid, type GridHandle } from './grid/Grid';
import { setEmbedHandler, setEmbedUnavailable } from './embed';
import { errorText } from './hooks';
import { platform } from './platform';
import { type DownloadProgress, downloadFile, parseHash, type RemoteRequest, resolveUrl, urlFileName } from './remote';
import {
    type BookInfo,
    type Condition,
    Events,
    type Filter,
    type FilterOpInfo,
    type OpenOptions,
    type SheetInfo,
    type SortKey,
} from './protocol';

// Copying more rows than this would build a huge string in the worker.
const MAX_COPY_ROWS = 100000;
// WebSession limits one rows reply to this many columns.
const MAX_ROW_COLUMNS = 500;

type Phase =
    | { kind: 'starting' }
    | { kind: 'unsupported' }
    | { kind: 'idle' }
    | { kind: 'downloading'; name: string; progress: DownloadProgress }
    | { kind: 'opening'; name: string }
    | { kind: 'failed'; name: string }
    | { kind: 'open' };

type DialogKind = 'histogram' | 'scatter' | 'export' | 'convert' | 'groupBy' | 'format' | 'goTo' | 'code';

// Hidden and frozen columns: part of what a sheet shows, kept here.
interface Layout {
    hidden: Set<number>;
    frozen: number;
}

const NO_LAYOUT: Layout = { hidden: new Set(), frozen: 0 };

// View settings kept in this browser, as the GUI keeps them; storage may be unavailable.
const MONOSPACE_KEY = 'tableskim.monospace';
const SIDEBAR_WIDTH_KEY = 'tableskim.sidebarWidth';

function stored(key: string): string | null {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function store(key: string, value: string) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Not kept, then.
    }
}

function emptyTitle(phase: Phase, info: SheetInfo | null) {
    switch (phase.kind) {
        case 'starting':
            return 'Loading…';
        case 'unsupported':
            return 'This page must be served cross-origin isolated';
        case 'idle':
            return 'Open a file, or drop one here';
        case 'downloading':
            return `Downloading ${phase.name}… ${downloadedText(phase.progress)}`;
        case 'opening':
            return `Opening ${phase.name}…`;
        case 'failed':
            return `Cannot open ${phase.name}`;
        case 'open':
            if (!info || info.state === 'opening') return `Opening ${info?.name ?? ''}…`;
            if (info.state === 'error') return `Cannot read ${info.name}`;
            return `${info.name} is empty`;
    }
}

function downloadedText({ received, total }: DownloadProgress) {
    const mebibytes = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`;
    return total ? `${mebibytes(received)} of ${mebibytes(total)}` : mebibytes(received);
}

/** What opening a file came to: its book, or why it failed. */
type OpenOutcome = { book: BookInfo; name: string } | { error: string };

const SUPERSEDED: OpenOutcome = { error: 'Another file was opened meanwhile.' };

// A file opened from the hash stays named there (a reload or a link opens it
// again); one opened otherwise takes its place.
function clearHash() {
    if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
}

const ISOLATION_MESSAGE =
    'The engine needs SharedArrayBuffer: serve the page with the headers ' +
    'Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.';

// initialFile: opened once the engine is ready (the VS Code extension's document)
export function App({ client, initialFile }: { client: TableSkimClient; initialFile?: File }) {
    const [phase, setPhase] = useState<Phase>({ kind: platform().engineAvailable ? 'starting' : 'unsupported' });
    const [filterOps, setFilterOps] = useState<FilterOpInfo[]>([]);
    const [file, setFile] = useState<File | null>(null);
    const [fileEpoch, setFileEpoch] = useState(0);
    const [book, setBook] = useState<BookInfo | null>(null);
    const [openOptions, setOpenOptions] = useState<OpenOptions>({});
    // The book last opened from the file, kept while another option fails to
    // open it, so that the options stay to choose another.
    const [optionsBook, setOptionsBook] = useState<BookInfo | null>(null);
    const [info, setInfo] = useState<SheetInfo | null>(null);
    const [selectingSheet, setSelectingSheet] = useState(false);
    const [sheetKey, setSheetKey] = useState(0);
    const [dataVersion, setDataVersion] = useState(0);
    const [viewVersion, setViewVersion] = useState(0);
    const [message, setMessage] = useState(platform().engineAvailable ? '' : ISOLATION_MESSAGE);
    // A condition the Filter pane is to add ("Filter by This Column…").
    const [filterAdding, setFilterAdding] = useState<{ column: number; serial: number } | null>(null);
    const filterAdded = useCallback(() => setFilterAdding(null), []);
    const [cellStatus, setCellStatus] = useState('');
    const [search, setSearch] = useState({ text: '', regex: false });
    const [searchRun, setSearchRun] = useState<SearchRun | null>(null);
    const [searchError, setSearchError] = useState('');
    const [dragging, setDragging] = useState(false);
    const [layout, setLayout] = useState<Layout>(NO_LAYOUT);
    const layouts = useRef(new Map<number, Layout>());
    const [cursorColumn, setCursorColumn] = useState(0);
    const [sidebar, setSidebar] = useState<SidebarTab | null>(null); // the tab shown, or closed
    const [sidebarWidth, setSidebarWidth] = useState(() =>
        Math.max(SIDEBAR_MIN_WIDTH, Number(stored(SIDEBAR_WIDTH_KEY)) || 288),
    );
    const [monospace, setMonospace] = useState(() => stored(MONOSPACE_KEY) === 'true');
    const [contentCell, setContentCell] = useState<Cell>({ row: 0, column: 0 });
    const [sqlOpen, setSqlOpen] = useState(false);
    const [dialog, setDialog] = useState<{ kind: DialogKind; column: number } | null>(null);
    const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);

    const grid = useRef<GridHandle>(null);
    const searchInput = useRef<HTMLInputElement>(null);
    // Mutable state of the flows below, which outlive a render.
    const flow = useRef({
        epoch: 0, // bumped by every open and sheet change, so that late replies are dropped
        info: null as SheetInfo | null,
        selectingSheet: false,
        infoLoading: false,
        infoDirty: false,
        // The search last started, which a sheet shown later searches too (as the GUI does).
        searchSpec: null as { text: string; regex: boolean } | null,
        searchGeneration: 0,
        searchSheet: null as number | null, // includes a search whose start reply is pending
        fileEpoch: 0, // SQL results belong to the file on which they were started
        lastSql: '', // run again after the file is opened again
        download: null as AbortController | null, // of a file from the network
        viewError: '', // the failure of a view shown last
        readError: '', // the sheet whose failure to read on was shown last
    });

    const showInfo = useCallback((next: SheetInfo) => {
        flow.current.info = next;
        setInfo(next);
        if (next.state === 'error') setMessage(next.error ?? 'The sheet cannot be read.');
        const viewError = next.viewError ? `${flow.current.fileEpoch}:${next.sheet}:${next.viewErrorId}` : '';
        if (viewError && viewError !== flow.current.viewError) {
            flow.current.viewError = viewError;
            setMessage(`The sort or filter failed: ${next.viewError}`);
        }
        const readError = next.readError ? `${flow.current.fileEpoch}:${next.sheet}` : '';
        if (readError && readError !== flow.current.readError) {
            flow.current.readError = readError;
            setMessage(`The file could not be read to its end, so the table ends at the rows read: ${next.readError}`);
        }
    }, []);

    // Asks for the sheet's state again, one request at a time.
    const refreshInfo = useCallback(async () => {
        const state = flow.current;
        if (state.infoLoading) {
            state.infoDirty = true;
            return;
        }
        state.infoLoading = true;
        try {
            do {
                state.infoDirty = false;
                // The sheet shown now: another may have been chosen while a
                // request was out, whose reply is then dropped, not the ask.
                const current = state.info;
                if (!current) return;
                const epoch = state.epoch;
                try {
                    const next = await client.call('info', { sheet: current.sheet });
                    if (epoch === state.epoch) showInfo(next);
                    else state.infoDirty = true;
                } catch (error) {
                    if (epoch === state.epoch) setMessage(errorText(error));
                    else state.infoDirty = true;
                }
            } while (state.infoDirty);
        } finally {
            state.infoLoading = false;
        }
    }, [client, showInfo]);

    const changeLayout = (next: Layout) => {
        const current = flow.current.info;
        if (current) layouts.current.set(current.sheet, next);
        setLayout(next);
    };

    const resetSearch = useCallback(() => {
        flow.current.searchGeneration++;
        const sheet = flow.current.searchSheet;
        if (sheet !== null)
            client
                .call('cancelSearch', { sheet })
                .then(() => setDataVersion((version) => version + 1))
                .catch(() => {});
        flow.current.searchSheet = null;
        setSearchRun(null);
        setSearchError('');
    }, [client]);

    const isCurrentSearch = useCallback((generation: number, sheet: number) => {
        const state = flow.current;
        return (
            !state.selectingSheet &&
            state.searchGeneration === generation &&
            state.searchSheet === sheet &&
            state.info?.sheet === sheet
        );
    }, []);

    // Starts a search of the sheet shown, cancelling the last one; an empty
    // text only cancels it, as in the GUI.
    const runSearch = useCallback(
        async (spec: { text: string; regex: boolean }) => {
            const current = flow.current.info;
            if (!current || flow.current.selectingSheet) return;
            resetSearch();
            flow.current.searchSpec = spec.text ? spec : null;
            if (!spec.text) return;
            const generation = flow.current.searchGeneration;
            flow.current.searchSheet = current.sheet;
            try {
                await client.call('search', {
                    sheet: current.sheet,
                    text: spec.text,
                    caseSensitive: false,
                    regex: spec.regex,
                });
                if (isCurrentSearch(generation, current.sheet))
                    setSearchRun({ sheet: current.sheet, serial: generation });
            } catch (error) {
                if (isCurrentSearch(generation, current.sheet)) setSearchError(errorText(error));
            }
        },
        [client, isCurrentSearch, resetSearch],
    );

    const selectSheet = useCallback(
        async (name: string) => {
            const epoch = ++flow.current.epoch;
            flow.current.selectingSheet = true;
            setSelectingSheet(true);
            resetSearch();
            try {
                const next = await client.call('sheet', { name });
                if (epoch !== flow.current.epoch) return;
                showInfo(next);
                setSheetKey((key) => key + 1);
                setLayout(layouts.current.get(next.sheet) ?? NO_LAYOUT);
                setDialog(null);
                grid.current?.focus();
                // The event that it opened may have come before this reply,
                // when another sheet was shown, and been dropped: ask again.
                if (next.state === 'opening') void refreshInfo();
            } catch (error) {
                if (epoch === flow.current.epoch) setMessage(errorText(error));
            } finally {
                if (epoch === flow.current.epoch) {
                    flow.current.selectingSheet = false;
                    setSelectingSheet(false);
                }
            }
            // The sheet shown is searched for what was searched last, as in the GUI.
            const spec = flow.current.searchSpec;
            if (spec && epoch === flow.current.epoch) void runSearch(spec);
        },
        [client, refreshInfo, resetSearch, runSearch, showInfo],
    );

    // Stops showing the file shown, as another one (or the same, again) is
    // about to be opened; a new epoch, since replies for it are out of date.
    const leaveFile = useCallback(
        (again: boolean) => {
            flow.current.download?.abort();
            const epoch = ++flow.current.epoch;
            flow.current.fileEpoch++;
            setFileEpoch(flow.current.fileEpoch);
            flow.current.info = null;
            flow.current.selectingSheet = false;
            setSelectingSheet(false);
            layouts.current.clear();
            resetSearch();
            setBook(null);
            setInfo(null);
            if (!again) setOptionsBook(null);
            setMessage('');
            setCellStatus('');
            setDialog(null);
            if (!again) {
                flow.current.lastSql = '';
                setSqlOpen(false);
            }
            return epoch;
        },
        [resetSearch],
    );

    const openFile = useCallback(
        // again: the same file with another option, whose SQL result is made again
        // sheet: the one to show first, if the file has it
        async (opened: File, options: OpenOptions = {}, again = false, sheet?: string): Promise<OpenOutcome> => {
            // Opened again, the sheet shown stays if it is still there.
            const shown = again ? flow.current.info?.name : sheet;
            const epoch = leaveFile(again);
            setFile(opened);
            setOpenOptions(options);
            setPhase({ kind: 'opening', name: opened.name });
            document.title = `${opened.name} – TableSkim`;
            try {
                const next = await client.call('open', { ...options, file: opened, keepGroupBy: again });
                if (epoch !== flow.current.epoch) return SUPERSEDED;
                if (again && flow.current.lastSql && next.supportsSql) {
                    // The result's view died with the book.
                    try {
                        next.sheets = (await client.call('sql', { sql: flow.current.lastSql })).sheets;
                    } catch {
                        flow.current.lastSql = '';
                    }
                    if (epoch !== flow.current.epoch) return SUPERSEDED;
                }
                setBook(next);
                setOptionsBook(next);
                if (next.sheets.length === 0) throw new Error('The file has no sheets.');
                setPhase({ kind: 'open' });
                await selectSheet(shown && next.sheets.includes(shown) ? shown : next.sheets[0]);
                return { book: next, name: opened.name };
            } catch (error) {
                if (epoch !== flow.current.epoch) return SUPERSEDED;
                setPhase({ kind: 'failed', name: opened.name });
                setMessage(errorText(error));
                return { error: errorText(error) };
            }
        },
        [client, leaveFile, selectSheet],
    );

    // A file from the network (downloaded first) or given by the page
    // embedding the app.
    const openRemote = useCallback(
        async (request: RemoteRequest): Promise<OpenOutcome> => {
            if (request.file) {
                const given =
                    request.file instanceof File && !request.name
                        ? request.file
                        : new File([request.file], request.name ?? 'file');
                return openFile(given, request.options, false, request.sheet);
            }
            let url: URL;
            try {
                url = resolveUrl(request.url ?? '');
            } catch (error) {
                setMessage(errorText(error));
                return { error: errorText(error) };
            }
            const name = request.name ?? (urlFileName(url) || url.host);
            const epoch = leaveFile(false);
            setFile(null);
            const controller = new AbortController();
            flow.current.download = controller;
            setPhase({ kind: 'downloading', name, progress: { received: 0, total: null } });
            document.title = `${name} – TableSkim`;
            let shownAt = 0;
            let downloaded: File;
            try {
                downloaded = await downloadFile(url, request.name, controller.signal, (progress) => {
                    // Often enough to see it move.
                    const now = performance.now();
                    if (now - shownAt < 100 && progress.received !== progress.total) return;
                    shownAt = now;
                    if (epoch === flow.current.epoch) setPhase({ kind: 'downloading', name, progress });
                });
            } catch (error) {
                if (epoch !== flow.current.epoch) return SUPERSEDED;
                setPhase({ kind: 'failed', name });
                setMessage(errorText(error));
                return { error: errorText(error) };
            } finally {
                if (flow.current.download === controller) flow.current.download = null;
            }
            if (epoch !== flow.current.epoch) return SUPERSEDED;
            return openFile(downloaded, request.options, false, request.sheet);
        },
        [leaveFile, openFile],
    );

    const sortBy = async (column: number) => {
        const current = flow.current.info;
        if (!current?.capabilities.sort) return;
        try {
            const reply = await client.call('sortCycle', { sheet: current.sheet, column });
            if (flow.current.info?.sheet === current.sheet) {
                showInfo({ ...flow.current.info, view: reply.view });
                void refreshInfo();
            }
        } catch (error) {
            setMessage(errorText(error));
        }
    };

    // Changes the view the worker asked for last, so that a sort or filter
    // still being applied is kept.
    const changeView = async (
        change: {
            sort?: SortKey[];
            filter?: Filter | null;
            addConditions?: Condition[];
            addNarrowing?: Condition[];
        },
        quiet = false,
    ): Promise<string | null> => {
        const current = flow.current.info;
        if (!current) return null;
        try {
            const reply = await client.call('setView', { sheet: current.sheet, ...change });
            if (flow.current.info?.sheet === current.sheet) showInfo({ ...flow.current.info, view: reply.view });
            setMessage('');
            void refreshInfo();
            return null;
        } catch (error) {
            // The Filter pane shows its own refusals, as the GUI's does.
            if (!quiet) setMessage(errorText(error));
            return errorText(error);
        }
    };

    const setFilter = (filter: Filter | null) => changeView({ filter }, true);

    // Opens the Filter pane with a new condition for the column.
    const filterByColumn = (column: number) => {
        setSidebar('filter');
        setFilterAdding((adding) => ({ column, serial: (adding?.serial ?? 0) + 1 }));
    };

    // Adds conditions to the view's filter (a histogram's bin, a cell's value...).
    const addConditions = async (conditions: Condition[], narrow = false) => {
        if (!flow.current.info?.capabilities.filter || conditions.length === 0) return;
        await changeView(narrow ? { addNarrowing: conditions } : { addConditions: conditions });
    };

    const setSort = async (sort: SortKey[]) => {
        if (!flow.current.info?.capabilities.sort) return;
        await changeView({ sort });
    };

    const cellFilter = async (cell: Cell, equal: boolean) => {
        const current = flow.current.info;
        if (!current || flow.current.selectingSheet) return;
        const epoch = flow.current.epoch;
        const isCurrent = () =>
            epoch === flow.current.epoch && !flow.current.selectingSheet && current.sheet === flow.current.info?.sheet;
        try {
            const reply = await client.call('cellFilter', { sheet: current.sheet, ...cell, equal });
            if (isCurrent()) await addConditions(reply.conditions);
        } catch (error) {
            if (isCurrent()) setMessage(errorText(error));
        }
    };

    const hideColumn = (column: number) => {
        const current = flow.current.info;
        if (!current) return;
        const hidden = new Set(layout.hidden).add(column);
        if (hidden.size >= current.columns.length) {
            setMessage('At least one column stays shown.');
            return;
        }
        changeLayout({ ...layout, hidden });
    };

    const showResult = async (sheet: string, sheets: string[]) => {
        setBook((previous) => previous && { ...previous, sheets });
        if (sheet) await selectSheet(sheet);
    };

    const columnMenu = (column: number): MenuItem[] => {
        const current = flow.current.info;
        const sorted = current?.view.sort.some((key) => key.column === column);
        const items: MenuItem[] = [];
        if (current?.capabilities.sort) {
            items.push(
                { label: 'Sort Ascending', onSelect: () => void setSort([{ column, ascending: true }]) },
                { label: 'Sort Descending', onSelect: () => void setSort([{ column, ascending: false }]) },
            );
            if (sorted) items.push({ label: 'Clear Sort', onSelect: () => void setSort([]) });
            items.push('separator');
        }
        if (current?.capabilities.filter) {
            items.push({ label: 'Filter by This Column…', onSelect: () => filterByColumn(column) });
            if (current.view.filter)
                items.push({ label: 'Clear Filter', onSelect: () => void changeView({ filter: null }) });
            items.push('separator');
        }
        items.push(
            { label: 'Statistics', onSelect: () => setSidebar('stats') },
            { label: 'Histogram…', onSelect: () => setDialog({ kind: 'histogram', column }) },
            { label: 'Scatter Plot…', onSelect: () => setDialog({ kind: 'scatter', column }) },
            { label: 'Group By…', onSelect: () => setDialog({ kind: 'groupBy', column }) },
            'separator',
            { label: 'Format…', onSelect: () => setDialog({ kind: 'format', column }) },
            { label: 'Hide Column', onSelect: () => hideColumn(column) },
        );
        if (layout.hidden.size > 0)
            items.push({
                label: `Show ${layout.hidden.size} Hidden Column${layout.hidden.size > 1 ? 's' : ''}`,
                onSelect: () => changeLayout({ ...layout, hidden: new Set() }),
            });
        items.push({
            label: 'Freeze Up to This Column',
            onSelect: () => changeLayout({ ...layout, frozen: column + 1 }),
        });
        if (layout.frozen > 0)
            items.push({ label: 'Unfreeze Columns', onSelect: () => changeLayout({ ...layout, frozen: 0 }) });
        return items;
    };

    const contextMenu = (target: ContextTarget) => {
        const current = flow.current.info;
        if (!current) return;
        const items: MenuItem[] = [];
        if (target.row !== null) {
            const cell = { row: target.row, column: target.column };
            items.push({ label: 'Copy', onSelect: () => grid.current && void copy(grid.current.selection()) });
            if (current.capabilities.filter)
                items.push(
                    { label: 'Filter: Equal to This Value', onSelect: () => void cellFilter(cell, true) },
                    { label: 'Filter: Not Equal to This Value', onSelect: () => void cellFilter(cell, false) },
                );
            items.push('separator');
        }
        setMenu({ x: target.x, y: target.y, items: [...items, ...columnMenu(target.column)] });
    };

    const showCell = (cell: Cell, range: Range) => {
        const name = flow.current.info?.columns[cell.column]?.name ?? '';
        let text = `Row ${(cell.row + 1).toLocaleString()}, ${name}`;
        if (range.bottom > range.top || range.right > range.left)
            text += ` (${(range.bottom - range.top + 1).toLocaleString()} × ${range.right - range.left + 1} selected)`;
        setCellStatus(text);
        setCursorColumn(cell.column);
        setContentCell({ row: range.top, column: range.left });
    };

    const copy = async (range: Range) => {
        const current = flow.current.info;
        if (!current) return;
        if (range.bottom - range.top + 1 > MAX_COPY_ROWS) {
            setMessage(`Select at most ${MAX_COPY_ROWS.toLocaleString()} rows to copy.`);
            return;
        }
        try {
            const copied = await client.call('copy', { sheet: current.sheet, ...range, hidden: [...layout.hidden] });
            await navigator.clipboard.writeText(copied.text);
            setCellStatus(
                copied.skippedRows > 0
                    ? `Copied ${copied.copiedRows} rows; ${copied.skippedRows} not loaded yet were left out`
                    : `Copied ${copied.copiedRows.toLocaleString()} rows`,
            );
        } catch (error) {
            setMessage(`Cannot copy: ${errorText(error)}`);
        }
    };

    // Continues reading past a memory checkpoint, or ends the table there.
    const readOn = async (go: boolean) => {
        const current = flow.current.info;
        if (!current) return;
        try {
            await client.call(go ? 'continueReading' : 'stopReading', { sheet: current.sheet });
            await refreshInfo();
        } catch (error) {
            setMessage(errorText(error));
        }
    };

    const fetchRows = useCallback(
        (first: number, last: number, firstColumn: number, lastColumn: number) => {
            const current = flow.current.info;
            if (!current) return Promise.reject(new Error('no sheet'));
            const epoch = flow.current.epoch;
            const requests = [];
            for (let column = firstColumn; column <= lastColumn; column += MAX_ROW_COLUMNS)
                requests.push(
                    client.call('rows', {
                        sheet: current.sheet,
                        first,
                        last,
                        firstColumn: column,
                        lastColumn: Math.min(lastColumn, column + MAX_ROW_COLUMNS - 1),
                    }),
                );
            return Promise.all(requests).then((replies) => {
                // Another file or sheet is shown now, or is being chosen: its
                // rows are not these (selectSheet() bumps the epoch before
                // the new sheet's info comes, while info still names the old).
                if (epoch !== flow.current.epoch || flow.current.info?.sheet !== current.sheet)
                    throw new StaleRowsError();
                const count = Math.min(...replies.map((reply) => reply.rows.length));
                return {
                    first,
                    firstColumn,
                    rows: Array.from({ length: count }, (_, row) => replies.flatMap((reply) => reply.rows[row])),
                    kinds: Array.from({ length: count }, (_, row) => replies.map((reply) => reply.kinds[row]).join('')),
                    hits: replies.some((reply) => reply.hits)
                        ? Array.from({ length: count }, (_, row) => replies.flatMap((reply) => reply.hits?.[row] ?? []))
                        : undefined,
                    loading: replies.some((reply) => reply.loading),
                    end: replies.some((reply) => reply.end),
                };
            });
        },
        [client],
    );

    // Start: the engine, then the filter operators it offers.
    useEffect(() => {
        if (!platform().engineAvailable) return;
        const unsubscribe = client.subscribeErrors((text) =>
            setMessage(`The engine stopped: ${text}. Reload the page to start again.`),
        );
        let cancelled = false;
        client.ready
            .then(() => client.call('filterOps', {}))
            .then(
                (ops) => {
                    if (cancelled) return;
                    setFilterOps(ops);
                    setPhase((current) => (current.kind === 'starting' ? { kind: 'idle' } : current));
                    document.body.dataset.ready = 'true';
                },
                (error: unknown) => setMessage(errorText(error)),
            );
        return () => {
            cancelled = true;
            unsubscribe();
        };
    }, [client]);

    // A file named by the URL hash, the page's own or after it changes, and
    // the requests of a page embedding the app (src/embed.ts).
    const unsupported = phase.kind === 'unsupported';
    const engineReady = phase.kind !== 'starting' && !unsupported;
    const hashOpened = useRef(false);
    useEffect(() => {
        if (!engineReady || hashOpened.current || !platform().opensFiles) return;
        hashOpened.current = true;
        const request = parseHash(window.location.hash);
        // The hash is outside React, as the VS Code document is.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        if (request) void openRemote(request);
    }, [engineReady, openRemote]);
    useEffect(() => {
        if (!platform().opensFiles) return;
        if (unsupported) {
            setEmbedUnavailable(ISOLATION_MESSAGE);
            return;
        }
        if (!engineReady) return;
        const hashChanged = () => {
            const request = parseHash(window.location.hash);
            if (request) void openRemote(request);
        };
        window.addEventListener('hashchange', hashChanged);
        setEmbedHandler(async (request) => {
            const outcome = await openRemote(request);
            if ('error' in outcome) throw new Error(outcome.error);
            return { name: outcome.name, sheets: outcome.book.sheets };
        });
        return () => {
            window.removeEventListener('hashchange', hashChanged);
            setEmbedHandler(null);
        };
    }, [unsupported, engineReady, openRemote]);

    const initialOpened = useRef(false);
    useEffect(() => {
        if (phase.kind !== 'idle' || !initialFile || initialOpened.current) return;
        initialOpened.current = true;
        void openFile(initialFile);
    }, [phase.kind, initialFile, openFile]);

    // The model's events: look again at what changed.
    useEffect(
        () =>
            client.subscribe((events) => {
                const current = flow.current.info;
                const bits = current && events.get(current.sheet);
                if (!bits) return;
                if (bits & Events.VIEW) setViewVersion((version) => version + 1);
                // A search marks its hits in the rows as it finds them.
                else if (bits & (Events.ROWS | Events.SEARCH)) setDataVersion((version) => version + 1);
                if (bits & (Events.STATE | Events.ROW_COUNT | Events.VIEW | Events.CHECKPOINT)) void refreshInfo();
            }),
        [client, refreshInfo],
    );

    // Ctrl+F, Ctrl+G and Ctrl+O, and dropping a file anywhere.
    useEffect(() => {
        let depth = 0;
        const keyDown = (event: KeyboardEvent) => {
            // A modal dialog has the keys: Ctrl+G would close it, cancelling
            // the job it runs.
            if (document.querySelector('dialog[open]')) return;
            const ctrl = event.ctrlKey || event.metaKey;
            if (ctrl && event.shiftKey && event.key.toLowerCase() === 'f') {
                event.preventDefault();
                if (flow.current.info?.capabilities.filter) setSidebar('filter');
            } else if (ctrl && event.key.toLowerCase() === 'f' && flow.current.info?.capabilities.search) {
                // Edit > Find... in the GUI: the Search pane, its text selected.
                event.preventDefault();
                setSidebar('search');
                requestAnimationFrame(() => {
                    searchInput.current?.focus();
                    searchInput.current?.select();
                });
            } else if (ctrl && event.key.toLowerCase() === 'g' && flow.current.info) {
                event.preventDefault();
                setDialog({ kind: 'goTo', column: 0 });
            } else if (ctrl && event.key.toLowerCase() === 'o' && platform().opensFiles) {
                event.preventDefault();
                document.getElementById('file-input')?.click();
            }
        };
        const dragEnter = (event: DragEvent) => {
            if (platform().opensFiles && event.dataTransfer?.types.includes('Files')) {
                depth++;
                setDragging(true);
            }
        };
        const dragLeave = () => {
            depth = Math.max(0, depth - 1);
            if (depth === 0) setDragging(false);
        };
        const dragOver = (event: DragEvent) => event.preventDefault();
        const drop = (event: DragEvent) => {
            event.preventDefault();
            depth = 0;
            setDragging(false);
            const dropped = event.dataTransfer?.files[0];
            if (dropped && platform().opensFiles) {
                clearHash();
                void openFile(dropped);
            }
        };
        document.addEventListener('keydown', keyDown);
        window.addEventListener('dragenter', dragEnter);
        window.addEventListener('dragleave', dragLeave);
        window.addEventListener('dragover', dragOver);
        window.addEventListener('drop', drop);
        return () => {
            document.removeEventListener('keydown', keyDown);
            window.removeEventListener('dragenter', dragEnter);
            window.removeEventListener('dragleave', dragLeave);
            window.removeEventListener('dragover', dragOver);
            window.removeEventListener('drop', drop);
        };
    }, [openFile]);

    const fileText = !file ? '' : book?.textEncoding ? `${file.name} (${book.textEncoding})` : file.name;
    let rowsText = info
        ? info.rowsText + (info.pending ? ' (applying…)' : '') + (info.readingStopped ? ' (reading stopped)' : '')
        : '';
    if (info && layout.hidden.size > 0)
        rowsText += ` · ${layout.hidden.size} column${layout.hidden.size > 1 ? 's' : ''} hidden`;
    const showGrid = phase.kind === 'open' && info !== null && info.columns.length > 0;
    const hidden = [...layout.hidden];
    const sheetTool = (id: string, label: string, title: string, kind: DialogKind): Tool => ({
        id,
        label,
        title,
        enabled: showGrid,
        onClick: () => setDialog({ kind, column: cursorColumn }),
    });
    const tools: Tool[] = [
        {
            id: 'search-toggle',
            label: 'Search',
            title: 'Search the sheet, in the sidebar (Ctrl+F)',
            enabled: !!info?.capabilities.search,
            pressed: sidebar === 'search',
            onClick: () => setSidebar((tab) => (tab === 'search' ? null : 'search')),
        },
        {
            id: 'filter-toggle',
            label: 'Filter',
            title: 'The filter conditions, in the sidebar (Ctrl+Shift+F)',
            enabled: !!info?.capabilities.filter,
            pressed: sidebar === 'filter',
            onClick: () => setSidebar((tab) => (tab === 'filter' ? null : 'filter')),
        },
        {
            id: 'stats-toggle',
            label: 'Statistics',
            title: "Statistics of the cursor's column in the sidebar",
            enabled: showGrid,
            pressed: sidebar === 'stats',
            onClick: () => setSidebar((tab) => (tab === 'stats' ? null : 'stats')),
        },
        sheetTool('histogram-button', 'Histogram', "A histogram of the cursor's column", 'histogram'),
        sheetTool('scatter-button', 'Scatter', 'Two columns plotted against each other', 'scatter'),
        sheetTool('group-by-button', 'Group By', 'Group the rows into a new sheet', 'groupBy'),
        {
            id: 'sql-toggle',
            label: 'SQL',
            title: 'Run SQL on the file',
            enabled: !!book?.supportsSql,
            pressed: sqlOpen,
            onClick: () => setSqlOpen((open) => !open),
        },
        sheetTool('export-button', 'Export', 'Save the view as CSV, TSV, Excel or Parquet', 'export'),
        sheetTool(
            'code-button',
            'Code',
            'R or Python code repeating the view (on the Group By sheet: the Group By)',
            'code',
        ),
        {
            ...sheetTool('convert-button', 'Convert', 'Convert the whole text file to Parquet or DuckDB', 'convert'),
            enabled: showGrid && !!book?.isTextFormat,
        },
        {
            id: 'sidebar-toggle',
            label: 'Sidebar',
            title: 'Show or hide the sidebar: the whole cell (Enter or a double click) and statistics',
            enabled: true,
            pressed: sidebar !== null,
            onClick: () => setSidebar((tab) => (tab ? null : 'content')),
        },
        {
            id: 'monospace-toggle',
            label: 'Monospace',
            title: 'Show the cells in a monospace font',
            enabled: true,
            pressed: monospace,
            onClick: () =>
                setMonospace((on) => {
                    store(MONOSPACE_KEY, String(!on));
                    return !on;
                }),
        },
    ];
    const checkpointControls = {
        checkpoint: info?.checkpoint ?? null,
        onContinue: () => void readOn(true),
        onStop: () => void readOn(false),
    };
    const closeDialog = () => {
        setDialog(null);
        grid.current?.focus();
    };
    const goToRow = (row: number) => {
        setDialog(null);
        grid.current?.goTo({ row, column: grid.current.cursor().column });
        grid.current?.focus();
    };

    return (
        <div className="flex h-full flex-col">
            <Toolbar
                onOpen={(opened) => {
                    clearHash();
                    void openFile(opened);
                }}
                book={optionsBook}
                options={openOptions}
                onOptions={(options) => file && void openFile(file, options, true)}
                tools={tools}
            />
            <CheckpointBanner
                checkpoint={info?.checkpoint ?? null}
                onContinue={() => void readOn(true)}
                onStop={() => void readOn(false)}
            />
            <MessageBanner message={message} />
            <SheetTabs
                sheets={book?.sheets ?? []}
                current={info?.name ?? null}
                onSelect={(name) => void selectSheet(name)}
            />
            <div className="flex min-h-0 flex-1">
                <main className="relative min-w-0 flex-1">
                    <Grid
                        ref={grid}
                        info={phase.kind === 'open' ? info : null}
                        sheetKey={sheetKey}
                        dataVersion={dataVersion}
                        viewVersion={viewVersion}
                        hidden={layout.hidden}
                        frozen={layout.frozen}
                        fetchRows={fetchRows}
                        onSort={(column) => void sortBy(column)}
                        onSelect={showCell}
                        onCopy={(range) => void copy(range)}
                        onContextMenu={contextMenu}
                        onOpenCell={() => setSidebar('content')}
                        monospace={monospace}
                    />
                    {!showGrid && (
                        <EmptyState
                            title={emptyTitle(phase, info)}
                            // Embedded where it cannot be isolated, the app works in a tab of its own.
                            newTab={phase.kind === 'unsupported' && window.self !== window.top}
                        />
                    )}
                    {dragging && <DropOverlay />}
                </main>
                {sidebar && showGrid && info && (
                    <Sidebar
                        tab={sidebar}
                        onTab={setSidebar}
                        width={sidebarWidth}
                        onWidth={(width) => {
                            setSidebarWidth(width);
                            store(SIDEBAR_WIDTH_KEY, String(width));
                        }}
                        onClose={() => {
                            setSidebar(null);
                            grid.current?.focus();
                        }}
                    >
                        {sidebar === 'content' ? (
                            <ContentPane client={client} info={info} cell={contentCell} monospace={monospace} />
                        ) : sidebar === 'search' ? (
                            <SearchPane
                                client={client}
                                info={info}
                                text={search.text}
                                regex={search.regex}
                                enabled={info.capabilities.search && !selectingSheet}
                                run={searchRun}
                                startError={searchError}
                                onText={(text) => setSearch((previous) => ({ ...previous, text }))}
                                onRegex={(regex) => {
                                    setSearch((previous) => ({ ...previous, regex }));
                                    void runSearch({ text: search.text, regex });
                                }}
                                onSearch={() => void runSearch(search)}
                                onActivate={(hit) => grid.current?.select(hit)}
                                inputRef={searchInput}
                            />
                        ) : sidebar === 'filter' ? (
                            <FilterPane
                                info={info}
                                ops={filterOps}
                                onApply={setFilter}
                                adding={filterAdding}
                                onAdded={filterAdded}
                                cursorColumn={Math.min(cursorColumn, info.columns.length - 1)}
                            />
                        ) : (
                            <StatsPanel
                                client={client}
                                info={info}
                                column={Math.min(cursorColumn, info.columns.length - 1)}
                            />
                        )}
                    </Sidebar>
                )}
            </div>
            {sqlOpen && book?.supportsSql && (
                <SqlPanel
                    client={client}
                    onResult={(sheet, sheets, sql) => {
                        if (fileEpoch !== flow.current.fileEpoch) return;
                        flow.current.lastSql = sql;
                        void showResult(sheet, sheets);
                    }}
                    onClose={() => setSqlOpen(false)}
                />
            )}
            <StatusBar
                file={fileText}
                rows={rowsText}
                filter={info?.filterText ? `Filter: ${info.filterText}` : ''}
                cell={cellStatus}
            />
            {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
            {dialog && info && showGrid && (
                <>
                    {dialog.kind === 'histogram' && (
                        <HistogramDialog
                            checkpoint={checkpointControls}
                            client={client}
                            info={info}
                            column={dialog.column}
                            onFilter={(conditions) => void addConditions(conditions, true)}
                            onClose={closeDialog}
                        />
                    )}
                    {dialog.kind === 'scatter' && (
                        <ScatterDialog
                            checkpoint={checkpointControls}
                            client={client}
                            info={info}
                            column={dialog.column}
                            hidden={hidden}
                            onFilter={(conditions) => void addConditions(conditions, true)}
                            onGoToRow={goToRow}
                            onClose={closeDialog}
                        />
                    )}
                    {dialog.kind === 'convert' && file && (
                        <ConvertDialog client={client} fileName={file.name} onClose={closeDialog} />
                    )}
                    {dialog.kind === 'export' && (
                        <ExportDialog
                            checkpoint={checkpointControls}
                            client={client}
                            info={info}
                            hidden={hidden}
                            onClose={closeDialog}
                        />
                    )}
                    {dialog.kind === 'code' && (
                        <CodeDialog
                            client={client}
                            sheet={info.sheet}
                            hidden={hidden}
                            analysis={{ analysis: 'view' }}
                            onClose={closeDialog}
                        />
                    )}
                    {dialog.kind === 'groupBy' && (
                        <GroupByDialog
                            checkpoint={checkpointControls}
                            client={client}
                            info={info}
                            column={dialog.column}
                            hidden={hidden}
                            onDone={(sheet, sheets) => void showResult(sheet, sheets)}
                            onClose={closeDialog}
                        />
                    )}
                    {dialog.kind === 'format' && (
                        <FormatDialog
                            client={client}
                            info={info}
                            column={dialog.column}
                            onApplied={() => {
                                setDataVersion((version) => version + 1);
                                void refreshInfo();
                            }}
                            onClose={closeDialog}
                        />
                    )}
                    {dialog.kind === 'goTo' && (
                        <GoToDialog
                            client={client}
                            info={info}
                            onGo={(row, column) => {
                                const cursor = grid.current?.cursor() ?? { row: 0, column: 0 };
                                grid.current?.goTo({ row: row ?? cursor.row, column: column ?? cursor.column });
                            }}
                            onClose={closeDialog}
                        />
                    )}
                </>
            )}
        </div>
    );
}
