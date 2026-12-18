// End-to-end tests of the web app in headless Chromium (Playwright):
//   TABLESKIM_WASM_BUILD=build/wasm-release node --test web/tests/
// Run with a UTF-8 locale (LANG=C.UTF-8): Chromium drops non-ASCII paths
// given to a file input otherwise.
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..', '..');
const buildDir = path.resolve(root, process.env.TABLESKIM_WASM_BUILD ?? 'build/wasm-release');
const demo = (name) => path.join(root, 'demo', 'data', name);

let server;
let browser;
let baseUrl;

// Starts web/serve.mjs; resolves with the server and its URL.
async function startServer(...options) {
    const port = String(9000 + Math.floor(Math.random() * 900));
    const child = spawn(process.execPath, [path.join(root, 'web', 'serve.mjs'), ...options, buildDir, port], {
        stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve) => child.stdout.once('data', resolve));
    return { child, url: `http://127.0.0.1:${port}/` };
}

before(async () => {
    ({ child: server, url: baseUrl } = await startServer());
    browser = await chromium.launch({ executablePath: process.env.TABLESKIM_CHROMIUM });
});

after(async () => {
    await browser?.close();
    server?.kill();
});

async function newPage() {
    const context = await browser.newContext();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error('page error:', error.message));
    await page.goto(baseUrl);
    await page.waitForSelector('body[data-ready=true]');
    return page;
}

async function open(page, file) {
    await page.setInputFiles('#file-input', file);
    await page.waitForSelector('.cell:not(.k-l)');
}

const cell = (page, row, column) => page.locator(`.cell[data-row="${row}"][data-column="${column}"]`);

async function waitForText(locator, text) {
    await locator.filter({ hasText: text }).first().waitFor();
}

// A deterministic worker for frontend regressions: SQL replies are held,
// and row replies enforce the same 500-column limit as WebSession.
async function regressionPage() {
    const context = await browser.newContext();
    await context.addInitScript(() => {
        window.Worker = class {
            constructor() {
                window.regressionWorker = this;
                this.requests = [];
                this.columns = 600;
                this.view = { sort: [], filter: null };
                this.sheet = 1;
                this.pendingSheets = [];
                setTimeout(() => this.onmessage({ data: { type: 'ready' } }), 0);
            }
            deliver(message) {
                if (this.holdReplies) {
                    (this.queuedReplies ??= []).push(message);
                    return;
                }
                queueMicrotask(() => this.onmessage({ data: message }));
            }
            reply(request, result) {
                this.deliver({ type: 'reply', json: JSON.stringify({ id: request.id, result }) });
            }
            info() {
                return {
                    sheet: this.sheet,
                    name: this.name,
                    state: 'ready',
                    rows: 1,
                    rowsExact: true,
                    displayRows: 1,
                    rowsText: '1 rows',
                    hasHeader: true,
                    columns: Array.from({ length: this.columns }, (_, i) => ({
                        name: `c${i}`,
                        mark: '',
                        kind: 'text',
                        format: null,
                    })),
                    capabilities: { sort: true, filter: true, search: true },
                    view: this.view,
                    pending: false,
                    filterText: '',
                    ...(this.viewError ? { viewError: this.viewError, viewErrorId: this.viewErrorId } : {}),
                    checkpoint: this.checkpoint ?? null,
                    readingStopped: Boolean(this.readError),
                    ...(this.readError ? { readError: this.readError } : {}),
                };
            }
            releaseSql() {
                this.reply(this.sql, { sheet: 'SQL Result', sheets: ['wide', 'narrow', 'SQL Result'] });
                this.sql = null;
                this.postMessage(this.waitingOpen);
            }
            postMessage(request) {
                this.requests.push(request);
                const { method, params } = request;
                if (method === 'filterOps')
                    return this.reply(request, [{ op: 'equals', label: 'Equals', takesValue: true }]);
                if (method === 'sql') {
                    this.sql = request;
                    return;
                }
                if (method === 'completeSql') {
                    (this.completions ??= []).push(request);
                    return;
                }
                if (method === 'readFile') {
                    if (this.holdReadFile) {
                        this.pendingRead = request;
                        // Keep all later replies behind the file, as the real
                        // worker does, while subsequent jobs start and stop.
                        this.holdReplies = true;
                    }
                    if (this.fileError)
                        this.deliver({
                            type: 'reply',
                            json: JSON.stringify({ id: request.id, error: this.fileError }),
                        });
                    else
                        this.deliver({ type: 'file', id: request.id, data: new TextEncoder().encode('a\n1\n').buffer });
                    return;
                }
                if (method === 'open') {
                    if (this.sql) {
                        this.waitingOpen = request;
                        return;
                    }
                    this.sheet++;
                    this.firstSheet = this.sheet;
                    this.columns = params.file.name === 'second.csv' ? 2 : 600;
                    this.wideColumns = this.columns;
                    this.name = 'wide';
                    return this.reply(request, {
                        sheets: ['wide', 'narrow'],
                        supportsSql: true,
                        usesHeaderOption: false,
                        isTextFormat: false,
                        textEncoding: null,
                    });
                }
                if (method === 'sheet') {
                    this.name = params.name;
                    this.columns = params.name === 'narrow' ? 2 : this.wideColumns;
                    this.sheet = this.firstSheet + (params.name === 'narrow' ? 1 : 0);
                    if (this.holdSheets) {
                        this.pendingSheets.push({ request, info: this.info() });
                        return;
                    }
                    return this.reply(request, this.info());
                }
                if (method === 'info') return this.reply(request, this.info());
                if (method === 'cell') return this.reply(request, { kind: 's', text: `value-${params.column}` });
                if (method === 'statsState' || method === 'startStats') {
                    this.stats ??= {};
                    if (method === 'startStats')
                        this.stats[params.sheet] = {
                            active: true,
                            done: true,
                            column: params.column,
                            scannedRows: 1,
                            lines: [],
                            top: [],
                        };
                    return this.reply(
                        request,
                        this.stats[params.sheet] ?? {
                            active: false,
                            done: false,
                            column: 0,
                            scannedRows: 0,
                            lines: [],
                            top: [],
                        },
                    );
                }
                if (method === 'search') {
                    this.searchActive = true;
                    if (this.holdSearch) {
                        (this.pendingSearches ??= []).push(request);
                        return;
                    }
                    return this.reply(request, {});
                }
                if (method === 'cancelSearch') {
                    this.searchActive = false;
                    return this.reply(request, {});
                }
                if (method === 'searchState')
                    return this.reply(request, {
                        active: this.searchActive,
                        done: true,
                        hits: this.searchActive ? 1 : 0,
                        error: '',
                    });
                if (method === 'searchHits')
                    return this.reply(request, {
                        generation: 1,
                        hits: this.searchActive ? 1 : 0,
                        first: params.first,
                        items: this.searchActive && params.first === 0 ? [{ row: 0, column: 1, value: 'value-1' }] : [],
                    });
                if (method === 'cellFilter') {
                    if (this.holdCellFilters) {
                        (this.pendingCellFilters ??= []).push(request);
                        return;
                    }
                    return this.reply(request, {
                        conditions: [{ column: params.column, op: 'equals', value: `value-${params.column}` }],
                    });
                }
                if (method === 'aggregates') return this.reply(request, ['count', 'mean']);
                if (method === 'exportFormats')
                    return this.reply(request, [{ format: 'csv', label: 'CSV', extension: '.csv' }]);
                if (method === 'startGroupBy' || method === 'startExport') {
                    if (this.job && !this.job.done) {
                        queueMicrotask(() =>
                            this.onmessage({
                                data: {
                                    type: 'reply',
                                    json: JSON.stringify({
                                        id: request.id,
                                        error: 'another export or Group By is running',
                                    }),
                                },
                            }),
                        );
                        return;
                    }
                    this.job = { kind: method === 'startGroupBy' ? 'groupBy' : 'export', done: false, rows: 100 };
                    if (method === 'startExport' && this.finishExport)
                        Object.assign(this.job, {
                            done: true,
                            file: '/export.csv',
                            fileName: 'export.csv',
                            size: 4,
                            error: '',
                        });
                    if (method === 'startExport' && this.holdFileStart) {
                        this.pendingFileStart = request;
                        return;
                    }
                    if (method === 'startGroupBy' && this.holdGroupStart) {
                        this.pendingGroupStart = request;
                        return;
                    }
                    return this.reply(request, {});
                }
                if (method === 'jobState') {
                    if (this.holdJobState) {
                        this.pendingJobState = request;
                        return;
                    }
                    return this.reply(request, this.job ?? { kind: null });
                }
                if (method === 'cancelJob') {
                    this.job = null;
                    return this.reply(request, {});
                }
                if (method === 'continueReading' || method === 'stopReading') {
                    this.checkpoint = null;
                    this.reply(request, {});
                    queueMicrotask(() =>
                        this.onmessage({ data: { type: 'events', json: JSON.stringify({ [this.sheet]: 16 }) } }),
                    );
                    return;
                }
                if (method === 'startHistogram') this.histogramColumn = params.column;
                if (method === 'startHistogram' || method === 'histogramState')
                    return this.reply(request, {
                        active: true,
                        done: !!this.chartReady,
                        counting: false,
                        column: this.histogramColumn ?? 0,
                        groupColumn: null,
                        scannedRows: 100,
                        histogram: this.chartReady
                            ? {
                                  kind: 'number',
                                  summary: '1 number',
                                  bins: [{ label: '20', range: '20 to 25', count: 1 }],
                                  top: [],
                                  groups: [],
                                  otherGroup: false,
                                  emptyGroup: false,
                              }
                            : {
                                  kind: 'none',
                                  summary: '',
                                  bins: [],
                                  top: [],
                                  groups: [],
                                  otherGroup: false,
                                  emptyGroup: false,
                              },
                    });
                if (method === 'histogramFilter')
                    return this.reply(request, {
                        conditions: [
                            { column: 0, op: 'isNumber', value: '' },
                            { column: 0, op: 'greaterEqual', value: '20' },
                            { column: 0, op: 'less', value: '25' },
                        ],
                    });
                if (method === 'defaultScatter') return this.reply(request, { x: 0, y: 1 });
                if (method === 'startScatter') return this.reply(request, {});
                if (method === 'scatterState')
                    return this.reply(request, {
                        active: true,
                        done: false,
                        counting: false,
                        x: 0,
                        y: 1,
                        scannedRows: 100,
                        plottable: false,
                        summary: '',
                        statsText: '',
                        categories: [],
                        points: [],
                        fit: null,
                        colorColumn: null,
                        colors: [],
                        otherColor: false,
                        emptyColor: false,
                        colorPairs: [],
                        pointColors: [],
                    });
                if (method === 'setView') {
                    let filter = 'filter' in params ? params.filter : this.view.filter;
                    for (const [key, target] of [
                        ['addConditions', 'conditions'],
                        ['addNarrowing', 'narrowing'],
                    ]) {
                        if (!params[key]) continue;
                        filter = { combine: filter?.combine ?? 'and', conditions: [], ...filter };
                        const conditions = [...(filter[target] ?? [])];
                        for (const condition of params[key])
                            if (
                                !conditions.some(
                                    (c) =>
                                        c.column === condition.column &&
                                        c.op === condition.op &&
                                        c.value === condition.value,
                                )
                            )
                                conditions.push(condition);
                        filter[target] = conditions;
                    }
                    this.view = { sort: 'sort' in params ? params.sort : this.view.sort, filter };
                    if (this.failViews) {
                        this.viewError = 'the source failed';
                        this.viewErrorId = (this.viewErrorId ?? 0) + 1;
                    }
                    this.reply(request, { view: this.view });
                    queueMicrotask(() =>
                        this.onmessage({ data: { type: 'events', json: JSON.stringify({ [this.sheet]: 4 }) } }),
                    );
                    return;
                }
                if (method === 'rows') {
                    const count = Math.min(500, params.lastColumn - params.firstColumn + 1);
                    return this.reply(request, {
                        first: params.first,
                        firstColumn: params.firstColumn,
                        rows:
                            params.first === 0
                                ? [Array.from({ length: count }, (_, i) => `value-${params.firstColumn + i}`)]
                                : [],
                        kinds: params.first === 0 ? ['s'.repeat(count)] : [],
                        loading: false,
                        end: true,
                    });
                }
                throw new Error(`unexpected request: ${method}`);
            }
        };
    });
    const page = await context.newPage();
    await page.goto(baseUrl);
    await page.waitForSelector('body[data-ready=true]');
    await page.setInputFiles('#file-input', {
        name: 'first.sqlite',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('test'),
    });
    await waitForText(cell(page, 0, 0), 'value-0');
    return page;
}

async function flushWorkerReplies(page) {
    await page.evaluate(async () => {
        const worker = window.regressionWorker;
        worker.holdReplies = false;
        worker.queuedReplies.splice(0).forEach((message) => worker.deliver(message));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
}

async function replyToCompletion(page, index, completion) {
    await page.evaluate(
        async ({ index, completion }) => {
            const worker = window.regressionWorker;
            worker.reply(worker.completions[index], completion);
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        },
        { index, completion },
    );
}

describe('frontend regressions', () => {
    for (const outcome of ['data', 'error']) {
        test(`ignores a closed export's delayed file ${outcome} without cancelling Group By`, async () => {
            const page = await regressionPage();
            const downloads = [];
            page.on('download', (file) => downloads.push(file.suggestedFilename()));
            await page.evaluate((outcome) => {
                const worker = window.regressionWorker;
                worker.finishExport = true;
                worker.holdReadFile = true;
                worker.fileError = outcome === 'error' ? 'cannot read the old export' : '';
            }, outcome);
            await page.locator('#export-button').click();
            await page.locator('#export-start').click();
            await page.waitForFunction(() => !!window.regressionWorker.pendingRead);
            await page.keyboard.press('Escape');
            await page.locator('#export-dialog').waitFor({ state: 'detached' });
            await page.locator('#group-by-button').click();
            await page.locator('#group-by-run').click();
            await page.waitForFunction(() => window.regressionWorker.job?.kind === 'groupBy');
            const afterStart = await page.evaluate(() => window.regressionWorker.requests.length);
            await flushWorkerReplies(page);
            await page.locator('#group-by-dialog').getByText('Grouping…', { exact: false }).waitFor();
            assert.equal(await page.evaluate(() => window.regressionWorker.job?.kind), 'groupBy');
            assert.equal(
                await page.evaluate(
                    (after) => window.regressionWorker.requests.slice(after).some((r) => r.method === 'cancelJob'),
                    afterStart,
                ),
                false,
            );
            assert.deepEqual(downloads, []);
            await page.context().close();
        });
    }

    test('allows another export after stopping a pending file read', async () => {
        const page = await regressionPage();
        const downloads = [];
        page.on('download', (file) => downloads.push(file.suggestedFilename()));
        await page.evaluate(() => {
            window.regressionWorker.finishExport = true;
            window.regressionWorker.holdReadFile = true;
        });
        await page.locator('#export-button').click();
        await page.locator('#export-start').click();
        await page.waitForFunction(() => !!window.regressionWorker.pendingRead);
        await page.locator('#export-dialog').getByRole('button', { name: 'Stop', exact: true }).click();
        await page.evaluate(() => {
            window.regressionWorker.finishExport = false;
        });
        await page.locator('#export-start').click();
        await page.waitForFunction(
            () => window.regressionWorker.requests.filter((r) => r.method === 'startExport').length === 2,
        );
        const afterStart = await page.evaluate(() => window.regressionWorker.requests.length);
        await flushWorkerReplies(page);
        await waitForText(page.locator('#export-status'), 'Writing…');
        assert.equal(await page.evaluate(() => window.regressionWorker.job?.kind), 'export');
        assert.equal(
            await page.evaluate(
                (after) => window.regressionWorker.requests.slice(after).some((r) => r.method === 'cancelJob'),
                afterStart,
            ),
            false,
        );
        assert.deepEqual(downloads, []);
        await page.context().close();
    });

    test('does not revive a stopped export when its start reply arrives', async () => {
        const page = await regressionPage();
        await page.evaluate(() => {
            window.regressionWorker.holdFileStart = true;
        });
        await page.locator('#export-button').click();
        await page.locator('#export-start').click();
        await page.waitForFunction(() => !!window.regressionWorker.pendingFileStart);
        await page.locator('#export-dialog').getByRole('button', { name: 'Stop', exact: true }).click();
        await page.evaluate(async () => {
            const worker = window.regressionWorker;
            worker.holdFileStart = false;
            worker.reply(worker.pendingFileStart, {});
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        await page.locator('#export-start').waitFor();
        assert.equal(await page.evaluate(() => window.regressionWorker.job), null);
        await page.locator('#export-start').click();
        await waitForText(page.locator('#export-status'), 'Writing…');
        assert.equal(await page.evaluate(() => window.regressionWorker.job?.kind), 'export');
        await page.context().close();
    });

    for (const action of ['edit', 'cursor', 'selection', 'escape', 'history', 'history shortcut']) {
        test(`discards pending SQL completion after ${action}`, async () => {
            const page = await regressionPage();
            await page.evaluate(() => localStorage.setItem('tableskim.sqlHistory', JSON.stringify(['SELECT 99'])));
            await page.locator('#sql-toggle').click();
            await page.fill('#sql-editor', 'SEL');
            await page.press('#sql-editor', 'Tab');
            await page.waitForFunction(() => window.regressionWorker.completions?.length === 1);
            if (action === 'edit') await page.fill('#sql-editor', 'SELECT 42 AS answer');
            else if (action === 'cursor') await page.press('#sql-editor', 'ArrowLeft');
            else if (action === 'selection') await page.press('#sql-editor', 'Control+a');
            else if (action === 'escape') await page.press('#sql-editor', 'Escape');
            else if (action === 'history') await page.selectOption('#sql-history', 'SELECT 99');
            else await page.press('#sql-editor', 'Control+ArrowUp');
            const before = await page
                .locator('#sql-editor')
                .evaluate((e) => ({ text: e.value, start: e.selectionStart, end: e.selectionEnd }));
            await replyToCompletion(page, 0, { begin: 0, end: 3, common: 'SELECT', candidates: ['SELECT'] });
            const after = await page
                .locator('#sql-editor')
                .evaluate((e) => ({ text: e.value, start: e.selectionStart, end: e.selectionEnd }));
            assert.deepEqual(after, before);
            assert.equal(await page.locator('#sql-candidates').count(), 0);
            await page.context().close();
        });
    }

    test('ignores a SQL completion error after editing the query', async () => {
        const page = await regressionPage();
        await page.locator('#sql-toggle').click();
        await page.fill('#sql-editor', 'SEL');
        await page.press('#sql-editor', 'Tab');
        await page.waitForFunction(() => window.regressionWorker.completions?.length === 1);
        await page.fill('#sql-editor', 'SELECT 42');
        await page.evaluate(async () => {
            const worker = window.regressionWorker;
            worker.deliver({
                type: 'reply',
                json: JSON.stringify({ id: worker.completions[0].id, error: 'old completion failed' }),
            });
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        assert.equal(await page.locator('#sql-editor').inputValue(), 'SELECT 42');
        assert.equal(await page.locator('#sql-status').textContent(), '');
        await page.context().close();
    });

    test('applies only the latest pending SQL completion', async () => {
        const page = await regressionPage();
        await page.locator('#sql-toggle').click();
        await page.fill('#sql-editor', 'SEL');
        await page.press('#sql-editor', 'Tab');
        await page.press('#sql-editor', 'Tab');
        await page.waitForFunction(() => window.regressionWorker.completions?.length === 2);
        await replyToCompletion(page, 0, { begin: 0, end: 3, common: 'SELECT_old', candidates: ['SELECT_old'] });
        assert.equal(await page.locator('#sql-editor').inputValue(), 'SEL');
        await replyToCompletion(page, 1, { begin: 0, end: 3, common: 'SELECT', candidates: ['SELECT'] });
        assert.equal(await page.locator('#sql-editor').inputValue(), 'SELECT');
        await page.context().close();
    });

    for (const variant of ['Unicode', 'case']) {
        test(`chooses a SQL candidate after a valid ${variant} completion`, async () => {
            const page = await regressionPage();
            await page.locator('#sql-toggle').click();
            const text = variant === 'Unicode' ? 'SELECT "表" FROM n' : 'SELECT * FROM N';
            await page.fill('#sql-editor', text);
            await page.press('#sql-editor', 'Tab');
            await page.waitForFunction(() => window.regressionWorker.completions?.length === 1);
            const end = await page.evaluate(() => window.regressionWorker.completions[0].params.cursor);
            const names = variant === 'Unicode' ? ['normal', 'north'] : ['normal', 'nested'];
            await replyToCompletion(page, 0, {
                begin: end - 1,
                end,
                common: variant === 'Unicode' ? 'nor' : 'n',
                candidates: names,
            });
            await page.locator('#sql-candidates').getByRole('button', { name: names[1], exact: true }).click();
            assert.equal(await page.locator('#sql-editor').inputValue(), text.slice(0, -1) + names[1]);
            await page.context().close();
        });
    }

    test('keeps cursor, content and analysis aligned after restoring hidden columns', async () => {
        const page = await regressionPage();
        await page.locator('#sidebar-toggle').click();
        await waitForText(page.locator('#content-text'), 'value-0');
        await page.locator('.header[data-column="0"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Hide Column', { exact: true }).click();
        await page.waitForSelector('.cell.cursor[data-column="1"]');
        await waitForText(page.locator('#content-text'), 'value-1');

        await page.getByRole('tab', { name: 'narrow', exact: true }).click();
        await page.waitForSelector('#tabs button[aria-selected=true]:nth-child(2)');
        await page.waitForSelector('.cell.cursor[data-column="0"]');
        await waitForText(page.locator('#content-text'), 'value-0');
        await page.getByRole('tab', { name: 'wide', exact: true }).click();
        await page.waitForSelector('#tabs button[aria-selected=true]:nth-child(1)');
        await page.waitForSelector('.cell.cursor[data-column="1"]');
        await waitForText(page.locator('#content-text'), 'value-1');
        await waitForText(page.locator('#content-pane h2'), 'c1 (B)');
        await waitForText(page.locator('#status-cell'), 'Row 1, c1');

        await page.locator('#sidebar-stats').click();
        await waitForText(page.locator('#stats-panel h2'), 'c1 (B)');
        await page.waitForFunction(() =>
            window.regressionWorker.requests.some(
                (r) => r.method === 'startStats' && r.params.sheet === 2 && r.params.column === 1,
            ),
        );
        await page.locator('#histogram-button').click();
        assert.equal(await page.locator('#histogram-column').inputValue(), '1');
        await page.waitForFunction(() =>
            window.regressionWorker.requests.some(
                (r) => r.method === 'startHistogram' && r.params.sheet === 2 && r.params.column === 1,
            ),
        );
        await page.context().close();
    });

    test('does not start a quick filter during a sheet change', async () => {
        const page = await regressionPage();
        await page.evaluate(() => {
            window.regressionWorker.holdSheets = true;
        });
        await page.getByRole('tab', { name: 'narrow', exact: true }).click();
        await page.waitForFunction(() => window.regressionWorker.pendingSheets.length === 1);
        await cell(page, 0, 1).click({ button: 'right' });
        await page.locator('#context-menu').getByText('Filter: Equal to This Value', { exact: true }).click();
        assert.equal(
            await page.evaluate(
                () => window.regressionWorker.requests.filter((request) => request.method === 'cellFilter').length,
            ),
            0,
        );
        await page.context().close();
    });

    for (const returnToSource of [false, true]) {
        for (const failure of [false, true]) {
            test(`drops a late quick filter ${failure ? 'error' : 'result'} after switching ${returnToSource ? 'away and back' : 'sheets'}`, async () => {
                const page = await regressionPage();
                await page.evaluate(() => {
                    window.regressionWorker.holdCellFilters = true;
                });
                await cell(page, 0, 1).click({ button: 'right' });
                await page.locator('#context-menu').getByText('Filter: Equal to This Value', { exact: true }).click();
                await page.waitForFunction(() => window.regressionWorker.pendingCellFilters?.length === 1);
                await page.getByRole('tab', { name: 'narrow', exact: true }).click();
                await page.waitForSelector('#tabs button[aria-selected=true]:nth-child(2)');
                if (returnToSource) {
                    await page.getByRole('tab', { name: 'wide', exact: true }).click();
                    await page.waitForSelector('#tabs button[aria-selected=true]:nth-child(1)');
                }
                await page.evaluate(async (failure) => {
                    const worker = window.regressionWorker;
                    const request = worker.pendingCellFilters.shift();
                    worker.deliver({
                        type: 'reply',
                        json: JSON.stringify({
                            id: request.id,
                            ...(failure
                                ? { error: 'obsolete filter error' }
                                : {
                                      result: { conditions: [{ column: 1, op: 'equals', value: 'old sheet' }] },
                                  }),
                        }),
                    });
                    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                }, failure);
                assert.equal(
                    await page.evaluate(
                        () => window.regressionWorker.requests.filter((request) => request.method === 'setView').length,
                    ),
                    0,
                );
                assert.doesNotMatch(await page.locator('body').innerText(), /obsolete filter error/);
                await page.context().close();
            });
        }
    }

    const searchRequests = (page) =>
        page.evaluate(() =>
            window.regressionWorker.requests.filter((r) => ['search', 'searchState', 'searchHits'].includes(r.method)),
        );

    for (const outcome of ['success', 'failure']) {
        test(`suspends searching until a pending sheet change finishes with ${outcome}`, async () => {
            const page = await regressionPage();
            await page.locator('#search-toggle').click();
            await page.fill('#search-text', 'query');
            await page.evaluate(() => {
                window.regressionWorker.holdSheets = true;
            });
            await page.getByRole('tab', { name: 'narrow', exact: true }).click();
            await page.waitForFunction(() => window.regressionWorker.pendingSheets.length === 1);
            assert.equal(await page.locator('#search-text').isDisabled(), true);
            assert.equal(await page.locator('#search-regex').isDisabled(), true);
            assert.equal(await page.locator('#search-button').isDisabled(), true);
            // Even a queued submit must not search the sheet being left.
            await page.evaluate(() => document.getElementById('search-form').requestSubmit());
            assert.equal((await searchRequests(page)).length, 0);
            await page.evaluate((outcome) => {
                const worker = window.regressionWorker;
                const { request, info } = worker.pendingSheets.shift();
                if (outcome === 'success') worker.reply(request, info);
                else
                    worker.onmessage({
                        data: {
                            type: 'reply',
                            json: JSON.stringify({
                                id: request.id,
                                error: 'cannot open sheet',
                            }),
                        },
                    });
            }, outcome);
            await page.waitForFunction(() => !document.getElementById('search-text').disabled);
            await page.press('#search-text', 'Enter');
            await page.waitForFunction(() => window.regressionWorker.requests.some((r) => r.method === 'searchHits'));
            const requests = await searchRequests(page);
            assert.ok(requests.length >= 3);
            assert.ok(requests.every((r) => r.params.sheet === (outcome === 'success' ? 3 : 2)));
            await page.context().close();
        });
    }

    test('keeps searching disabled until the latest sheet change finishes', async () => {
        const page = await regressionPage();
        await page.locator('#search-toggle').click();
        await page.fill('#search-text', 'query');
        await page.evaluate(() => {
            window.regressionWorker.holdSheets = true;
        });
        await page.getByRole('tab', { name: 'narrow', exact: true }).click();
        await page.getByRole('tab', { name: 'wide', exact: true }).click();
        await page.waitForFunction(() => window.regressionWorker.pendingSheets.length === 2);
        await page.evaluate(async () => {
            const worker = window.regressionWorker;
            const { request, info } = worker.pendingSheets.shift();
            worker.reply(request, info);
            await new Promise((resolve) => requestAnimationFrame(resolve));
        });
        assert.equal(await page.locator('#search-text').isDisabled(), true);
        await page.evaluate(() => {
            const worker = window.regressionWorker;
            const { request, info } = worker.pendingSheets.shift();
            worker.reply(request, info);
        });
        await page.waitForFunction(() => !document.getElementById('search-text').disabled);
        await page.press('#search-text', 'Enter');
        await page.waitForFunction(() => window.regressionWorker.requests.some((r) => r.method === 'search'));
        assert.equal(
            await page.evaluate(() => window.regressionWorker.requests.find((r) => r.method === 'search').params.sheet),
            2,
        );
        await page.context().close();
    });

    // As the GUI, a new query (Enter), the Regex option, another sheet and
    // another file each start the search over; the old one's late reply is
    // dropped.
    for (const change of ['query', 'option', 'sheet', 'file']) {
        test(`starts the search over when changing the ${change}`, async () => {
            const page = await regressionPage();
            await page.locator('#search-toggle').click();
            await page.evaluate(() => {
                window.regressionWorker.holdSearch = true;
            });
            await page.fill('#search-text', 'old');
            await page.press('#search-text', 'Enter');
            await page.waitForFunction(() => window.regressionWorker.pendingSearches?.length === 1);
            if (change === 'query') {
                await page.fill('#search-text', 'new');
                await page.press('#search-text', 'Enter');
            } else if (change === 'option') await page.locator('#search-regex').check();
            else if (change === 'sheet') await page.getByRole('tab', { name: 'narrow', exact: true }).click();
            else
                await page.setInputFiles('#file-input', {
                    name: 'second.csv',
                    mimeType: 'text/csv',
                    buffer: Buffer.from('test'),
                });
            await page.waitForFunction(() => window.regressionWorker.pendingSearches.length === 2);
            const requests = await page.evaluate(() => window.regressionWorker.requests);
            const cancel = requests.find((r) => r.method === 'cancelSearch');
            assert.equal(cancel.params.sheet, 2);
            const [first, second] = requests.filter((r) => r.method === 'search');
            assert.ok(requests.indexOf(cancel) < requests.indexOf(second));
            assert.equal(second.params.text, change === 'query' ? 'new' : 'old');
            assert.equal(second.params.regex, change === 'option');
            assert.equal(second.params.sheet, change === 'sheet' || change === 'file' ? 3 : 2);
            assert.equal(first.params.sheet, 2);

            // The old search's late reply shows nothing; the new one's does.
            await page.evaluate(async () => {
                const worker = window.regressionWorker;
                worker.reply(worker.pendingSearches[0], {});
                await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            });
            assert.equal(
                await page.evaluate(() => window.regressionWorker.requests.some((r) => r.method === 'searchHits')),
                false,
            );
            await page.evaluate(() => {
                const worker = window.regressionWorker;
                worker.reply(worker.pendingSearches[1], {});
            });
            await page.locator('.search-hit').filter({ hasText: 'value-1' }).waitFor();
            const polled = await page.evaluate(() =>
                window.regressionWorker.requests.filter((r) => r.method === 'searchHits').map((r) => r.params.sheet),
            );
            assert.ok(polled.every((sheet) => sheet === second.params.sheet));
            await page.context().close();
        });
    }

    test('restores hidden and frozen columns per sheet and resets them for a new file', async () => {
        const page = await regressionPage();
        await page.locator('.header[data-column="2"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Hide Column', { exact: true }).click();
        await page.locator('.header[data-column="1"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Freeze Up to This Column').click();
        await page.getByRole('tab', { name: 'narrow', exact: true }).click();
        await page.waitForSelector('#tabs button[aria-selected=true]:nth-child(2)');
        assert.equal(await page.locator('.header.frozen').count(), 0);
        await page.getByRole('tab', { name: 'wide', exact: true }).click();
        await page.waitForSelector('.header.frozen[data-column="1"]');
        assert.equal(await page.locator('.header[data-column="2"]').count(), 0);
        await waitForText(page.locator('#status-rows'), '1 column hidden');
        await page.setInputFiles('#file-input', {
            name: 'second.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from('test'),
        });
        await page.waitForFunction(() => document.querySelectorAll('.header').length === 2);
        assert.equal(await page.locator('.header.frozen').count(), 0);
        assert.ok(!(await page.locator('#status-rows').textContent()).includes('hidden'));
        await page.context().close();
    });

    test('consumes column filter requests when opening or remounting the pane', async () => {
        const page = await regressionPage();
        const add = async (column) => {
            await cell(page, 0, column).click({ button: 'right' });
            await page.locator('#context-menu').getByText('Filter by This Column…').click();
            await page.waitForFunction(() => document.activeElement?.classList.contains('filter-value'));
            assert.equal(await page.locator('.filter-column').inputValue(), String(column));
            assert.equal(await page.locator('#filter-conditions li').count(), 1);
        };
        await add(1); // The sidebar is closed initially.
        await page.locator('#sidebar-close').click();
        await page.locator('#filter-toggle').click();
        assert.equal(await page.locator('#filter-conditions li').count(), 0); // No request replay.
        await add(2); // A second request while the pane is mounted.
        await page.locator('#sidebar-content').click();
        await add(3); // Mount the pane in place of another tab.
        await page.context().close();
    });

    test('keeps chart narrowing separate from editable OR conditions', async () => {
        const page = await regressionPage();
        await page.evaluate(() => {
            const worker = window.regressionWorker;
            worker.chartReady = true;
            worker.view.filter = {
                combine: 'or',
                conditions: [
                    { column: 0, op: 'equals', value: '20' },
                    { column: 0, op: 'equals', value: '30' },
                ],
            };
            worker.onmessage({ data: { type: 'events', json: JSON.stringify({ [worker.sheet]: 4 }) } });
        });
        await page.locator('#filter-toggle').click();
        await page.locator('#filter-conditions li').nth(1).waitFor();
        await page.locator('#histogram-button').click();
        await page.locator('#histogram-chart .bar').click();
        await page.waitForFunction(() => window.regressionWorker.view.filter.narrowing?.length === 3);
        await page.locator('#histogram-chart .bar').click();
        await page.keyboard.press('Escape');
        await page.locator('#filter-narrowing').waitFor();
        assert.equal(await page.locator('#filter-match-any').isChecked(), true);
        assert.equal(await page.locator('#filter-conditions li').count(), 2);
        assert.equal(await page.evaluate(() => window.regressionWorker.view.filter.narrowing.length), 3);

        // Match changes apply with Apply, as in the GUI.
        await page.locator('#filter-match-all').check();
        await waitForText(page.locator('#filter-status'), 'Press Apply');
        await page.locator('#filter-apply').click();
        await page.waitForFunction(() => window.regressionWorker.view.filter.combine === 'and');
        assert.equal(await page.evaluate(() => window.regressionWorker.view.filter.narrowing.length), 3);
        await page.locator('#filter-match-any').check();
        await page.locator('#filter-apply').click();
        await page.waitForFunction(() => window.regressionWorker.view.filter.combine === 'or');
        await page.locator('#filter-narrowing').click();
        await page.locator('#filter-narrowing').waitFor({ state: 'detached' });
        assert.equal(await page.locator('#filter-conditions li').count(), 2);
        assert.equal(await page.evaluate(() => window.regressionWorker.view.filter.combine), 'or');
        await page.context().close();
    });

    test('retains chart narrowing when the last editable condition is removed', async () => {
        const page = await regressionPage();
        await page.evaluate(() => {
            const worker = window.regressionWorker;
            worker.view.filter = {
                combine: 'or',
                conditions: [{ column: 0, op: 'equals', value: '20' }],
                narrowing: [{ column: 1, op: 'equals', value: 'x' }],
            };
            worker.onmessage({ data: { type: 'events', json: JSON.stringify({ [worker.sheet]: 4 }) } });
        });
        await page.locator('#filter-toggle').click();
        await page.locator('#filter-narrowing').waitFor();
        await page.locator('#filter-conditions .filter-remove').click();
        await page.waitForFunction(() => window.regressionWorker.view.filter.conditions.length === 0);
        assert.equal(await page.evaluate(() => window.regressionWorker.view.filter.narrowing.length), 1);
        await page.locator('#filter-narrowing').click();
        await page.waitForFunction(() => window.regressionWorker.view.filter === null);
        await page.context().close();
    });

    for (const [tool, dialog, start] of [
        ['export', 'export', 'export-start'],
        ['group-by', 'group-by', 'group-by-run'],
        ['histogram', 'histogram', null],
        ['scatter', 'scatter', null],
    ]) {
        test(`continues and stops reading inside the ${dialog} dialog`, async () => {
            const page = await regressionPage();
            await page.locator(`#${tool}-button`).click();
            if (start) await page.locator(`#${start}`).click();
            const pause = () =>
                page.evaluate(() => {
                    const worker = window.regressionWorker;
                    worker.checkpoint = { bytes: 104857600, rows: 100 };
                    worker.onmessage({ data: { type: 'events', json: JSON.stringify({ [worker.sheet]: 16 }) } });
                });
            await pause();
            const banner = page.locator(`#${dialog}-dialog-checkpoint`);
            await banner.waitFor();
            await banner.getByRole('button', { name: 'Continue reading' }).click();
            await banner.waitFor({ state: 'detached' });
            await pause();
            await banner.getByRole('button', { name: 'Stop here' }).click();
            await banner.waitFor({ state: 'detached' });
            assert.deepEqual(
                await page.evaluate(() =>
                    window.regressionWorker.requests
                        .filter((r) => ['continueReading', 'stopReading'].includes(r.method))
                        .map((r) => ({ method: r.method, sheet: r.params.sheet })),
                ),
                [
                    { method: 'continueReading', sheet: 2 },
                    { method: 'stopReading', sheet: 2 },
                ],
            );
            await page.locator(`#${dialog}-dialog`).waitFor();
            await page.context().close();
        });
    }

    for (const close of ['escape', 'button', 'cross']) {
        test(`cancels Group By on ${close} and allows another job`, async () => {
            const page = await regressionPage();
            await page.locator('#group-by-button').click();
            await page.locator('#group-by-run').click();
            await page.waitForFunction(() => window.regressionWorker.job?.kind === 'groupBy');
            if (close === 'escape') await page.keyboard.press('Escape');
            else if (close === 'button')
                await page
                    .locator('#group-by-dialog footer')
                    .getByRole('button', { name: 'Close', exact: true })
                    .click();
            else await page.locator('#group-by-dialog .dialog-close').click();
            await page.waitForFunction(() => window.regressionWorker.job === null);
            await page.locator('#group-by-button').click();
            await page.locator('#group-by-run').click();
            await page.waitForFunction(() => window.regressionWorker.job?.kind === 'groupBy');
            await page.locator('#group-by-dialog').getByText('Grouping…', { exact: false }).waitFor();
            assert.equal(await page.getByText('another export or Group By is running').count(), 0);
            await page.context().close();
        });
    }

    test('cancels Group By while its start reply is pending', async () => {
        const page = await regressionPage();
        await page.evaluate(() => {
            window.regressionWorker.holdGroupStart = true;
        });
        await page.locator('#group-by-button').click();
        await page.locator('#group-by-run').click();
        await page.waitForFunction(() => !!window.regressionWorker.pendingGroupStart);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => window.regressionWorker.job === null);
        await page.evaluate(() => {
            const worker = window.regressionWorker;
            worker.reply(worker.pendingGroupStart, {});
            worker.holdGroupStart = false;
        });
        await page.locator('#group-by-button').click();
        await page.locator('#group-by-run').click();
        await page.waitForFunction(() => window.regressionWorker.job?.kind === 'groupBy');
        await page.locator('#group-by-dialog').getByText('Grouping…', { exact: false }).waitFor();
        assert.equal(await page.getByText('another export or Group By is running').count(), 0);
        await page.context().close();
    });

    test('ignores a Group By result arriving after its dialog closed', async () => {
        const page = await regressionPage();
        await page.evaluate(() => {
            window.regressionWorker.holdJobState = true;
        });
        await page.locator('#group-by-button').click();
        await page.locator('#group-by-run').click();
        await page.waitForFunction(() => !!window.regressionWorker.pendingJobState);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => window.regressionWorker.job === null);
        await page.evaluate(() => {
            const worker = window.regressionWorker;
            worker.reply(worker.pendingJobState, {
                kind: 'groupBy',
                done: true,
                rows: 100,
                error: '',
                sheet: 'Group By',
                sheets: ['wide', 'Group By'],
            });
        });
        // A round trip through info ensures that the late reply was handled.
        await page.locator('#tabs button', { hasText: 'narrow' }).click();
        await page.locator('#tabs [aria-selected=true]', { hasText: 'narrow' }).waitFor();
        assert.equal(await page.locator('#tabs button', { hasText: 'Group By' }).count(), 0);
        assert.equal(
            await page.evaluate(() =>
                window.regressionWorker.requests.some((r) => r.method === 'sheet' && r.params.name === 'Group By'),
            ),
            false,
        );
        await page.context().close();
    });

    test('ignores SQL results from a file that was replaced', async () => {
        const page = await regressionPage();
        await page.locator('#sql-toggle').click();
        await page.fill('#sql-editor', 'SELECT 1');
        await page.locator('#sql-run').click();
        await page.waitForFunction(() => !!window.regressionWorker.sql);
        await page.setInputFiles('#file-input', {
            name: 'second.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from('x\n1'),
        });
        await page.waitForFunction(() => !!window.regressionWorker.waitingOpen);
        await page.evaluate(() => window.regressionWorker.releaseSql());
        await waitForText(cell(page, 0, 0), 'value-0');
        await waitForText(page.locator('#status-rows'), '1 rows');
        assert.equal(
            await page.evaluate(() =>
                window.regressionWorker.requests.some((r) => r.method === 'sheet' && r.params.name === 'SQL Result'),
            ),
            false,
        );
        await page.context().close();
    });

    test('fetches columns past 500 while keeping a column frozen', async () => {
        const page = await regressionPage();
        await page.locator('.header[data-column="0"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Freeze Up to This Column').click();
        await cell(page, 0, 0).click();
        await page.keyboard.press('Control+ArrowRight');
        await waitForText(cell(page, 0, 599), 'value-599');
        await waitForText(cell(page, 0, 0), 'value-0');
        assert.equal(
            await page.evaluate(() =>
                window.regressionWorker.requests
                    .filter((r) => r.method === 'rows')
                    .every((r) => r.params.lastColumn - r.params.firstColumn < 500),
            ),
            true,
        );
        // The frozen column is fetched on its own, not with every column
        // up to the ones in view.
        assert.equal(
            await page.evaluate(() =>
                window.regressionWorker.requests
                    .filter((r) => r.method === 'rows')
                    .every((r) => r.params.firstColumn > 0 || r.params.lastColumn < 100),
            ),
            true,
        );
        await page.context().close();
    });

    test('changes only its part of the view and reports a failed view once', async () => {
        const page = await regressionPage();
        await page.locator('.header[data-column="1"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Sort Ascending').click();
        await page.waitForFunction(() => window.regressionWorker.view.sort.length === 1);
        await page.evaluate(() => (window.regressionWorker.failViews = true));
        await cell(page, 0, 1).click({ button: 'right' });
        await page.locator('#context-menu').getByText('Filter: Equal to This Value').click();
        await page.waitForFunction(() => !!window.regressionWorker.view.filter);
        const setViews = await page.evaluate(() =>
            window.regressionWorker.requests.filter((r) => r.method === 'setView').map((r) => r.params),
        );
        assert.ok(!('filter' in setViews[0]), 'a sort leaves the filter to the worker');
        assert.ok(!('sort' in setViews[1]), 'a filter leaves the sort to the worker');
        assert.equal(setViews[1].addConditions.length, 1);
        assert.equal((await page.evaluate(() => window.regressionWorker.view)).sort.length, 1);
        await waitForText(page.locator('#message'), 'The sort or filter failed: the source failed');
        await page.waitForFunction(() => {
            const [header, view] = [
                document.querySelector('.header[data-column="1"] .name'),
                window.regressionWorker.view,
            ];
            return view.filter && header?.classList.contains('name') && header.classList.contains('text-accent');
        });
        await page.context().close();
    });

    test('says why a file was not read to its end', async () => {
        const page = await regressionPage();
        await page.evaluate(() => {
            const worker = window.regressionWorker;
            worker.readError = 'corrupt data';
            worker.onmessage({ data: { type: 'events', json: JSON.stringify({ [worker.sheet]: 34 }) } });
        });
        await waitForText(
            page.locator('#message'),
            'The file could not be read to its end, so the table ends at the rows read: corrupt data',
        );
        await page.context().close();
    });

    test('filters the displayed column after switching to a narrower sheet', async () => {
        const page = await regressionPage();
        await page.locator('#filter-toggle').click();
        await page.locator('#filter-add').click();
        await page.selectOption('.filter-column', '599');
        await page.locator('#tabs button', { hasText: 'narrow' }).click();
        // The other sheet's filter is shown: none.
        await page.locator('.filter-column').waitFor({ state: 'detached' });
        await page.locator('#filter-add').click();
        await page.waitForFunction(() => document.querySelectorAll('.filter-column option').length === 2);
        await page.selectOption('.filter-column', '1');
        await page.fill('.filter-value', 'value-1');
        await page.press('.filter-value', 'Enter');
        await page.waitForFunction(() => !!window.regressionWorker.view.filter);
        assert.equal(await page.evaluate(() => window.regressionWorker.view.filter.conditions[0].column), 1);
        await page.context().close();
    });
});

describe('the web app', () => {
    test('shows a CSV file and its row count', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await waitForText(cell(page, 0, 1), 'Sakura Brown');
        await waitForText(page.locator('#status-rows'), '54 rows');
        assert.match(await page.locator('#status-file').textContent(), /normal\.csv \(UTF-8\)/);
        assert.equal(await page.locator('.header[data-column="0"] .name').textContent(), 'ID');
        assert.ok((await cell(page, 0, 0).getAttribute('class')).includes('k-n'), 'numbers are aligned right');
        await page.context().close();
    });

    test('sorts by a header click and filters', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await page.locator('.header[data-column="0"]').click();
        await waitForText(page.locator('.header[data-column="0"] .sort'), '▲');
        await page.locator('.header[data-column="0"]').click();
        await waitForText(page.locator('.header[data-column="0"] .sort'), '▼');
        await waitForText(cell(page, 0, 0), '54');

        await page.locator('#filter-toggle').click();
        await page.locator('#filter-add').click();
        await page.selectOption('.filter-column', { label: 'City (E)' });
        await page.selectOption('.filter-op', 'equals');
        await page.fill('.filter-value', 'Osaka');
        await waitForText(page.locator('#filter-status'), 'Press Apply');
        await page.locator('#filter-apply').click();
        await waitForText(page.locator('#status-rows'), '4 rows of 54');
        await waitForText(page.locator('#filter-status'), '4 rows of 54');
        await waitForText(page.locator('#status-filter'), 'City = "Osaka"');
        for (let row = 0; row < 4; row++) await waitForText(cell(page, row, 4), 'Osaka');
        assert.equal(await cell(page, 4, 4).count(), 0, 'no rows past the filtered ones');
        // Still sorted by ID, descending.
        const ids = [];
        for (let row = 0; row < 4; row++) ids.push(Number(await cell(page, row, 0).textContent()));
        assert.deepEqual(
            [...ids].sort((a, b) => b - a),
            ids,
        );

        await page.locator('#filter-conditions .filter-remove').click();
        await waitForText(page.locator('#status-rows'), '54 rows');
        await waitForText(page.locator('#filter-status'), 'No filter (54 rows)');
        await page.context().close();
    });

    test('reports an invalid regular expression in the Filter pane and filters by a column', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await page.locator('#filter-toggle').click();
        await page.locator('#filter-add').click();
        await page.selectOption('.filter-op', 'matches');
        await page.fill('.filter-value', '(');
        await page.press('.filter-value', 'Enter');
        // In the pane, as the GUI shows it, and nothing is applied.
        await page.waitForFunction(() =>
            /regular expression|missing/i.test(document.querySelector('#filter-status').textContent),
        );
        await waitForText(page.locator('#status-rows'), '54 rows');
        // A quick filter opens the pane with the condition.
        await page.locator('.filter-remove').click();
        await cell(page, 0, 4).click({ button: 'right' });
        await page.locator('#context-menu').getByText('Filter by This Column…').click();
        await page.waitForFunction(() => document.activeElement?.classList.contains('filter-value'));
        assert.equal(await page.locator('.filter-column').inputValue(), '4');
        await page.context().close();
    });

    test('searches in the Search pane and moves between hits', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        // Ctrl+F opens the pane, as Edit > Find... does in the GUI.
        await page.keyboard.press('Control+f');
        await page.locator('#search-pane').waitFor();
        await page.waitForFunction(() => document.activeElement?.id === 'search-text');
        await page.keyboard.type('tokyo');
        await page.keyboard.press('Enter');
        await waitForText(page.locator('#search-status'), '7 hits');
        const hits = page.locator('.search-hit');
        await page.waitForFunction(() => document.querySelectorAll('.search-hit').length === 7);
        await hits.nth(6).filter({ hasText: 'Tokyo' }).waitFor();
        for (let i = 0; i < 7; ++i) {
            assert.match(await hits.nth(i).innerText(), /City\s+Tokyo/);
        }
        // Selecting a hit moves the cursor to it; the arrow keys go on.
        await hits.nth(2).click();
        const third = (await hits.nth(2).innerText()).split(/\s+/)[0];
        await page.waitForFunction(
            (row) => document.querySelector('.cell.cursor')?.dataset.row === String(Number(row) - 1),
            third,
        );
        await waitForText(page.locator('.cell.cursor'), 'Tokyo');
        await page.keyboard.press('ArrowDown');
        const fourth = (await hits.nth(3).innerText()).split(/\s+/)[0];
        await page.waitForFunction(
            (row) => document.querySelector('.cell.cursor')?.dataset.row === String(Number(row) - 1),
            fourth,
        );
        assert.equal(await hits.nth(3).getAttribute('aria-selected'), 'true');

        // The hits in view are marked in the grid.
        await page.locator('.cell.hit').first().waitFor();
        const marked = await page.locator('.cell.hit').allTextContents();
        assert.ok(marked.length > 0 && marked.every((text) => text === 'Tokyo'), marked.join());

        // A new text searches only on Enter or Search, as in the GUI.
        await page.fill('#search-text', 'tok.o');
        assert.equal(await page.locator('#search-status').textContent(), '7 hits');
        await page.locator('#search-button').click();
        await waitForText(page.locator('#search-status'), '0 hits');
        // Regex starts it again.
        await page.locator('#search-regex').check();
        await waitForText(page.locator('#search-status'), '7 hits');
        await page.fill('#search-text', '(');
        await page.press('#search-text', 'Enter');
        await waitForText(page.locator('#search-status'), 'Invalid regular expression');
        // No text: no search.
        await page.fill('#search-text', '');
        await page.press('#search-text', 'Enter');
        await page.waitForFunction(() => document.getElementById('search-status').textContent === '');
        await page.waitForFunction(() => document.querySelectorAll('.cell.hit, .search-hit').length === 0);
        await page.context().close();
    });

    test('copies the selected cells', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await cell(page, 0, 0).click();
        await cell(page, 1, 1).click({ modifiers: ['Shift'] });
        await page.keyboard.press('Control+c');
        await waitForText(page.locator('#status-cell'), 'Copied 2 rows');
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '1\tSakura Brown\n2\tHanako Suzuki\n');
        await page.context().close();
    });

    test('searches each sheet shown, as the GUI does', async () => {
        const page = await newPage();
        await open(page, demo('demo.sqlite3'));
        await page.locator('#search-toggle').click();
        await page.fill('#search-text', '1');
        await page.press('#search-text', 'Enter');
        await page.locator('.cell.hit').first().waitFor();
        const tabs = page.locator('#tabs button');
        await tabs.nth(1).click();
        await page.waitForSelector('#tabs button:nth-child(2)[aria-selected=true]');
        // The sheet shown is searched for the same text, with its own hits.
        await cell(page, 0, 0).and(page.locator(':not(.k-l)')).waitFor();
        await page.locator('.cell.hit').first().waitFor();
        await waitForText(page.locator('#search-status'), 'hits');
        await page.locator('.search-hit').first().waitFor();
        await page.context().close();
    });

    test('switches between the sheets of a database', async () => {
        const page = await newPage();
        await open(page, demo('demo.sqlite3'));
        const tabs = page.locator('#tabs button');
        assert.ok((await tabs.count()) > 1);
        const second = await tabs.nth(1).textContent();
        await tabs.nth(1).click();
        await page.waitForFunction(
            (name) => document.querySelector('#tabs [aria-selected=true]')?.textContent === name,
            second,
        );
        await page.waitForSelector('.cell:not(.k-l)');
        await page.context().close();
    });

    test('reads the first row as data on request', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await page.selectOption('#header-mode', 'no');
        await waitForText(cell(page, 0, 1), 'Name');
        await waitForText(page.locator('#status-rows'), '55 rows');
        await page.context().close();
    });

    test('reads a text file in the encoding chosen', async () => {
        const page = await newPage();
        await open(page, demo('cp932-sample.csv'));
        await waitForText(cell(page, 0, 1), '表示,ソフト');
        assert.equal(await page.locator('#encoding').inputValue(), 'Shift_JIS (CP932)');
        await page.selectOption('#encoding', 'UTF-8');
        await waitForText(page.locator('#status-file'), '(UTF-8)');
        assert.notEqual(await cell(page, 0, 1).textContent(), '表示,ソフト');
        await page.selectOption('#encoding', 'Shift_JIS (CP932)');
        await waitForText(page.locator('#status-file'), '(Shift_JIS (CP932))');
        await waitForText(cell(page, 0, 1), '表示,ソフト');
        await page.context().close();
    });

    test('converts a text file to Parquet and DuckDB', async () => {
        const page = await newPage();
        await open(page, demo('demo.sqlite3'));
        assert.equal(await page.locator('#convert-button').isDisabled(), true);
        await open(page, demo('cp932-sample.csv'));
        await page.locator('#convert-button').click();
        const convert = async () => {
            const [download] = await Promise.all([
                page.waitForEvent('download'),
                page.locator('#convert-start').click(),
            ]);
            return { name: download.suggestedFilename(), data: fs.readFileSync(await download.path()) };
        };
        let saved = await convert();
        assert.equal(saved.name, 'cp932-sample.parquet');
        assert.equal(saved.data.subarray(0, 4).toString(), 'PAR1');
        await waitForText(page.locator('#convert-status'), 'Saved cp932-sample.parquet');
        await page.locator('#convert-dialog input[value=duckdb]').check();
        saved = await convert();
        assert.equal(saved.name, 'cp932-sample.duckdb');
        assert.equal(saved.data.subarray(8, 12).toString(), 'DUCK');
        await page.context().close();
    });

    test('skips lines starting with ## on request', async () => {
        const page = await newPage();
        await page.setInputFiles('#file-input', {
            name: 'meta.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from('##meta\nname,value\nx,1\n'),
        });
        await page.waitForSelector('.cell:not(.k-l)');
        assert.equal(await page.locator('#skip-meta-lines').isChecked(), false);
        await page.locator('#skip-meta-lines').check();
        await waitForText(page.locator('.header[data-column="0"]'), 'name');
        await waitForText(cell(page, 0, 0), 'x');
        await waitForText(page.locator('#status-rows'), '1 row');
        assert.equal(await page.locator('#skip-meta-lines').isChecked(), true);
        await page.context().close();
    });

    test('goes to the end of a larger file with the keyboard', async () => {
        const page = await newPage();
        await open(page, demo('large.tsv.gz'));
        // A text file is read as far as needed: the end is not known yet.
        await waitForText(page.locator('#status-rows'), '≥');
        await cell(page, 0, 0).click();
        await page.keyboard.press('Control+End');
        await waitForText(page.locator('#status-rows'), '10000 rows');
        await waitForText(page.locator('.row-number[data-row="9999"]'), '10000');
        await waitForText(cell(page, 9999, 0), '10000');
        await page.context().close();
    });

    test('opens the last of files given in quick succession', async () => {
        const page = await newPage();
        // The second file is mounted before the first is answered, which
        // must not take the second one's mount away.
        await page.setInputFiles('#file-input', demo('normal.xlsx'));
        await page.setInputFiles('#file-input', demo('多言語サンプル.csv'));
        await waitForText(page.locator('.cell'), '日本語');
        assert.match(await page.locator('#status-file').textContent(), /多言語サンプル\.csv/);
        assert.equal(await page.locator('#message').isHidden(), true);
        await page.context().close();
    });

    test('opens Parquet, Excel and JSON files and non-ASCII names', async () => {
        const page = await newPage();
        for (const [file, text] of [
            ['normal.parquet', 'Sakura Brown'],
            ['normal.xlsx', 'Sakura Brown'],
            ['normal.jsonl.gz', 'Sakura Brown'],
            ['多言語サンプル.csv', '日本語'],
        ]) {
            await open(page, demo(file));
            await waitForText(page.locator('.cell'), text);
            assert.match(await page.locator('#status-file').textContent(), new RegExp(file.replace('.', '\\.')));
        }
        await page.context().close();
    });

    test('follows the cursor with statistics and filters by a cell', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await cell(page, 0, 3).click();
        await page.locator('#stats-toggle').click();
        const stat = (label) => page.locator('#stats-table tr', { hasText: label }).locator('td');
        await waitForText(stat('Rows'), '54');
        await waitForText(stat('Min'), '20');
        await cell(page, 0, 0).click();
        await waitForText(page.locator('#stats-panel h2'), 'ID');
        await waitForText(stat('Max'), '54');

        // Osaka, from a cell's menu.
        await cell(page, 0, 4).click({ button: 'right' });
        await page.locator('#context-menu').getByText('Filter: Equal to This Value').click();
        await waitForText(page.locator('#status-rows'), '4 rows of 54');
        await waitForText(stat('Rows'), '4');
        await page.context().close();
    });

    test('filters by the bars of a histogram', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await cell(page, 0, 4).click();
        await page.locator('#histogram-button').click();
        // City is text: its most frequent values, Fukuoka first.
        await waitForText(page.locator('#histogram-summary'), 'Click a bar');
        await page.locator('#histogram-chart .bar').first().click();
        await waitForText(page.locator('#status-rows'), '9 rows of 54');

        await page.selectOption('#histogram-column', '3');
        await waitForText(page.locator('#histogram-summary'), '9 numbers');
        // Typed key by key, "15" passes through "1", which is no count of bins.
        await page.locator('#histogram-bins').selectText();
        await page.locator('#histogram-bins').pressSequentially('15');
        assert.equal(await page.locator('#histogram-bins').inputValue(), '15');
        // Shortcuts of the page wait while the dialog is open.
        await page.keyboard.press('Control+g');
        assert.equal(await page.locator('#go-to-dialog').count(), 0);
        await page.locator('#histogram-dialog').waitFor();
        await page.locator('#histogram-table').waitFor({ state: 'detached' });
        await page.locator('#histogram-dialog button', { hasText: 'Table' }).click();
        const rows = page.locator('#histogram-table tbody tr');
        await rows.first().waitFor();
        let total = 0;
        for (const count of await rows.locator('td:last-child').allTextContents()) total += Number(count);
        assert.equal(total, 9);
        await page.keyboard.press('Escape');
        await page.locator('#histogram-dialog').waitFor({ state: 'detached' });
        await page.context().close();
    });

    test('stacks a histogram by a column and filters by a part of a bar', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await cell(page, 0, 3).click();
        await page.locator('#histogram-button').click();
        await waitForText(page.locator('#histogram-summary'), '53 numbers');
        await page.selectOption('#histogram-group', '4'); // City
        await waitForText(page.locator('#histogram-legend'), 'Fukuoka');
        await waitForText(page.locator('#histogram-legend'), '(other)');
        // The table has a column per group, adding up to each bin's rows.
        await page.locator('#histogram-dialog button', { hasText: 'Table' }).click();
        await waitForText(page.locator('#histogram-table thead'), 'Fukuoka');
        const first = page.locator('#histogram-table tbody tr').first().locator('td');
        const counts = (await first.allTextContents()).slice(1).map(Number);
        assert.equal(
            counts.slice(1).reduce((a, b) => a + b, 0),
            counts[0],
        );
        await page.locator('#histogram-dialog button', { hasText: 'Table' }).click();
        // The bottom part of the first bar: its first group with rows.
        const group = counts.slice(1).findIndex((count) => count > 0);
        const segment = page.locator('#histogram-chart .bar').first().locator('.segment').first();
        await segment.hover();
        await waitForText(page.locator('.chart-tooltip'), 'of the bin');
        await segment.click();
        const expected = counts[group + 1];
        await waitForText(page.locator('#status-rows'), `${expected} ${expected === 1 ? 'row' : 'rows'} of 54`);
        await page.context().close();
    });

    for (const chart of ['histogram', 'scatter']) {
        test(`${chart} group clicks preserve numeric-looking strings`, async () => {
            const page = await newPage();
            await open(page, {
                name: 'groups.csv',
                mimeType: 'text/csv',
                // Give "01" more rows so it is first regardless of tie ordering.
                buffer: Buffer.from('x,y,kind\n10,20,1\n10,20,01\n10,20,01\n'),
            });
            await cell(page, 0, 0).click();
            await page.locator(`#${chart}-button`).click();
            if (chart === 'histogram') {
                await page.selectOption('#histogram-group', '2');
                await waitForText(page.locator('#histogram-legend'), '01');
                const segment = page.locator('#histogram-chart .segment').first();
                await segment.hover();
                await waitForText(page.locator('.chart-tooltip'), '01');
                await segment.click();
            } else {
                await page.selectOption('#scatter-color', '2');
                await waitForText(page.locator('#scatter-summary'), 'click a colour');
                const box = await page.locator('#scatter-chart').boundingBox();
                await page.mouse.move(box.x + 72, box.y + 19);
                await waitForText(page.locator('.chart-tooltip'), '01');
                await page.mouse.click(box.x + 72, box.y + 19);
            }
            await waitForText(page.locator('#status-rows'), '2 rows of 3');
            await waitForText(cell(page, 0, 2), '01');
            assert.equal(await cell(page, 0, 2).textContent(), '01');
            await page.context().close();
        });
    }

    test('saves the charts as PNG and SVG', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await cell(page, 0, 3).click();
        const save = async (format) => {
            const [download] = await Promise.all([
                page.waitForEvent('download'),
                page.locator(`#save-${format}`).click(),
            ]);
            return { name: download.suggestedFilename(), data: fs.readFileSync(await download.path()) };
        };
        const isPng = (data) => data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

        await page.locator('#histogram-button').click();
        await waitForText(page.locator('#histogram-summary'), '53 numbers');
        let saved = await save('svg');
        assert.equal(saved.name, 'Age histogram.svg');
        let svg = saved.data.toString();
        assert.match(svg, /^<svg[^>]* xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
        // Styles are inlined, as the file has no style sheet.
        assert.match(svg, /<path[^>]* fill="rgb\(/);
        assert.doesNotMatch(svg, / class=/);
        saved = await save('png');
        assert.equal(saved.name, 'Age histogram.png');
        assert.ok(isPng(saved.data));
        await page.keyboard.press('Escape');

        await page.locator('#scatter-button').click();
        await waitForText(page.locator('#scatter-summary'), '53 rows plotted');
        saved = await save('svg');
        assert.match(saved.name, /\.svg$/);
        svg = saved.data.toString();
        assert.match(svg, /^<svg xmlns=/);
        assert.match(svg, /<text[^>]*>/);
        // The points, as the canvas draws them.
        assert.ok((svg.match(/<path d="M[^"]*a/g) ?? []).length >= 53);
        saved = await save('png');
        assert.ok(isPng(saved.data));
        await page.context().close();
    });

    test('shows the whole cell in the sidebar and the cells in a monospace font', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await page.locator('#sidebar').waitFor({ state: 'detached' });
        await cell(page, 0, 2).dblclick();
        await waitForText(page.locator('#content-text'), 'sakura.brown1@example.com');
        await page.keyboard.press('ArrowDown');
        await waitForText(page.locator('#content-text'), 'hanako.suzuki2@example.com');
        await page.locator('#sidebar-stats').click();
        await waitForText(page.locator('#stats-panel h2'), 'Email');
        await page.locator('#sidebar-close').click();
        await page.locator('#sidebar').waitFor({ state: 'detached' });
        await cell(page, 0, 1).click();
        await page.keyboard.press('Enter');
        await waitForText(page.locator('#content-text'), 'Sakura Brown');

        const font = () => cell(page, 0, 1).evaluate((element) => getComputedStyle(element).fontFamily);
        assert.doesNotMatch(await font(), /monospace/);
        await page.locator('#monospace-toggle').click();
        await page.waitForFunction(() =>
            getComputedStyle(document.querySelector('.cell[data-row="0"][data-column="1"]')).fontFamily.includes(
                'monospace',
            ),
        );
        assert.match(await page.locator('#content-text').evaluate((e) => getComputedStyle(e).fontFamily), /monospace/);
        // Kept in this browser.
        await page.reload();
        await page.waitForSelector('body[data-ready=true]');
        assert.equal(await page.locator('#monospace-toggle').getAttribute('aria-pressed'), 'true');
        await page.context().close();
    });

    test('plots a scatter plot and filters by a rectangle drawn on it', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await cell(page, 0, 3).click();
        await page.locator('#scatter-button').click();
        await waitForText(page.locator('#scatter-summary'), '53 rows plotted');
        // The regression line is drawn by default and can be turned off.
        await page.locator('#scatter-chart[data-fit=true]').waitFor();
        await page.locator('#scatter-fit').uncheck();
        await page.locator('#scatter-chart:not([data-fit])').waitFor();
        await page.locator('#scatter-fit').check();
        await page.locator('#scatter-density').click();
        await page.locator('#scatter-chart[data-fit=true]').waitFor();
        // Around the whole plot: every row plotted is kept.
        const box = await page.locator('#scatter-chart').boundingBox();
        await page.mouse.move(box.x + 66, box.y + 14);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2, box.y + 200, { steps: 4 });
        await page.mouse.move(box.x + box.width - 18, box.y + box.height - 46, { steps: 4 });
        await page.mouse.up();
        await waitForText(page.locator('#status-rows'), '53 rows of 54');

        // A text X: box plots of each city.
        await page.selectOption('#scatter-x', '4');
        await page.locator('#scatter-boxes:not([disabled])').click();
        await waitForText(page.locator('#scatter-summary'), 'Click a box');
        assert.equal(await page.locator('#scatter-fit').isDisabled(), true, 'no line for categories');
        await page.context().close();
    });

    test('colours a scatter plot by a column and filters by a colour of the legend', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await cell(page, 0, 3).click();
        await page.locator('#scatter-button').click();
        await waitForText(page.locator('#scatter-summary'), '53 rows plotted');
        await page.selectOption('#scatter-color', '4'); // City
        await waitForText(page.locator('#scatter-summary'), 'click a colour');
        // The legend's first entry, Fukuoka, above the plot.
        const box = await page.locator('#scatter-chart').boundingBox();
        await page.mouse.move(box.x + 72, box.y + 19);
        await waitForText(page.locator('.chart-tooltip'), 'Fukuoka');
        await page.mouse.down();
        await page.mouse.up();
        await waitForText(page.locator('#status-rows'), '9 rows of 54');
        await page.context().close();
    });

    test('hides, freezes and formats columns and goes to a cell', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await page.locator('.header[data-column="2"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Hide Column').click();
        await page.locator('.header[data-column="2"]').waitFor({ state: 'detached' });
        await waitForText(page.locator('#status-rows'), '1 column hidden');

        await page.locator('.header[data-column="1"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Freeze Up to This Column').click();
        await page.locator('.header.frozen[data-column="1"]').waitFor();

        await page.locator('.header[data-column="6"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Format…').click();
        await page.check('#format-thousands');
        await page.selectOption('#format-decimals', '0');
        await page.locator('#format-apply').click();
        await waitForText(cell(page, 0, 6), '941,752');

        // Copies keep the values, without hidden columns.
        await cell(page, 0, 1).click();
        await cell(page, 0, 6).click({ modifiers: ['Shift'] });
        await page.keyboard.press('Control+c');
        await waitForText(page.locator('#status-cell'), 'Copied 1 rows');
        assert.equal(
            await page.evaluate(() => navigator.clipboard.readText()),
            'Sakura Brown\t45\tOsaka\tEngineering\t941751.65\n',
        );

        await page.keyboard.press('Control+g');
        await page.fill('#go-to-text', 'E30');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.cell.cursor[data-row="29"][data-column="4"]');
        await page.context().close();
    });

    for (const requested of [9000, 25000]) {
        test(`Go To ${requested} reads beyond the rows loaded so far`, async () => {
            const page = await newPage();
            await open(page, {
                name: 'large.csv',
                mimeType: 'text/csv',
                buffer: Buffer.from('ID\n' + Array.from({ length: 20000 }, (_, i) => i + 1).join('\n') + '\n'),
            });
            await page.keyboard.press('Control+g');
            await page.fill('#go-to-text', String(requested));
            await page.keyboard.press('Enter');
            const row = Math.min(requested, 20000) - 1;
            await page.waitForSelector(`.cell.cursor[data-row="${row}"]:not(.k-l)`);
            assert.equal(await cell(page, row, 0).innerText(), String(row + 1));
            if (requested > 20000) await waitForText(page.locator('#status-rows'), '20000 rows');
            await page.context().close();
        });
    }

    test('clamps the cursor and selection when filtering reduces the row count', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await waitForText(page.locator('#status-rows'), '54 rows');
        await cell(page, 5, 0).click();
        await cell(page, 10, 0).click({ modifiers: ['Shift'] });
        await page.locator('#filter-toggle').click();
        await page.locator('#filter-add').click();
        await page.selectOption('.filter-column', '0');
        await page.selectOption('.filter-op', 'equals');
        await page.fill('.filter-value', '1');
        await page.locator('#filter-apply').click();
        await page.waitForSelector('.cell.cursor[data-row="0"][data-column="0"]:not(.k-l)');
        await waitForText(page.locator('#status-rows'), '1 row of 54');
        await waitForText(page.locator('#status-cell'), 'Row 1,');
        await cell(page, 0, 0).evaluate((element) => element.closest('[tabindex]').focus());
        await page.keyboard.press('Control+c');
        await waitForText(page.locator('#status-cell'), 'Copied 1 rows');
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '1');
        await page.context().close();
    });

    test('exports the view and groups it into a sheet', async () => {
        const page = await newPage();
        await open(page, demo('normal.csv'));
        await page.locator('.header[data-column="2"]').click({ button: 'right' });
        await page.locator('#context-menu').getByText('Hide Column').click();
        await page.locator('#export-button').click();
        const download = page.waitForEvent('download');
        await page.locator('#export-start').click();
        const file = await download;
        assert.equal(file.suggestedFilename(), 'normal-export.csv');
        const text = require('node:fs').readFileSync(await file.path(), 'utf8');
        assert.match(text, /^ID,Name,Age,City,/);
        await waitForText(page.locator('#export-status'), 'Saved normal-export.csv');
        await waitForText(page.locator('#export-status'), '54 rows');
        await page.keyboard.press('Escape');

        await cell(page, 0, 4).click();
        await page.locator('#group-by-button').click();
        await page.locator('.group-value').nth(2).check(); // Age: Email is hidden
        await page.locator('#group-by-run').click();
        await page.waitForFunction(
            () => document.querySelector('#tabs [aria-selected=true]')?.textContent === 'Group By',
        );
        await waitForText(page.locator('#status-rows'), '12 rows');
        await waitForText(page.locator('.header .name'), 'Age mean');

        // Opened again with another option, the file shows the result again.
        await page.selectOption('#header-mode', 'no');
        await page.waitForFunction(
            () => document.querySelector('#tabs [aria-selected=true]')?.textContent === 'Group By',
        );
        await waitForText(page.locator('#status-rows'), '12 rows');
        await page.context().close();
    });

    test('shows a sheet whose opening was reported before its info', async () => {
        const context = await browser.newContext();
        // Replies that a sheet is opening reach the page late, after the
        // event that it opened: the page must still show the sheet.
        await context.addInitScript(() => {
            const Base = window.Worker;
            window.Worker = class extends Base {
                set onmessage(handler) {
                    super.onmessage = (event) => {
                        const late = event.data.type === 'reply' && event.data.json.includes('"state":"opening"');
                        if (late) setTimeout(() => handler(event), 500);
                        else handler(event);
                    };
                }
            };
        });
        const page = await context.newPage();
        await page.goto(baseUrl);
        await page.waitForSelector('body[data-ready=true]');
        await open(page, demo('normal.csv'));
        await cell(page, 0, 4).click();
        await page.locator('#group-by-button').click();
        await page.locator('#group-by-run').click();
        await page.waitForFunction(
            () => document.querySelector('#tabs [aria-selected=true]')?.textContent === 'Group By',
        );
        await waitForText(page.locator('#status-rows'), '12 rows');
        await page.waitForSelector('.cell:not(.k-l)');
        await context.close();
    });

    test('runs SQL with completion and history', async () => {
        const page = await newPage();
        await open(page, demo('demo.sqlite3'));
        await page.locator('#sql-toggle').click();
        await page.fill('#sql-editor', 'SELECT City, count(*) AS n FROM nor');
        await page.press('#sql-editor', 'End');
        await page.press('#sql-editor', 'Tab');
        await page.waitForFunction(() => document.querySelector('#sql-editor').value.endsWith('FROM normal'));
        await page.locator('#sql-editor').pressSequentially(' GROUP BY City ORDER BY n DESC, City');
        await page.press('#sql-editor', 'Control+Enter');
        await waitForText(page.locator('#sql-status'), 'SQL Result');
        await page.waitForFunction(
            () => document.querySelector('#tabs [aria-selected=true]')?.textContent === 'SQL Result',
        );
        await waitForText(cell(page, 0, 0), 'Fukuoka');
        await waitForText(cell(page, 0, 1), '9');

        await page.fill('#sql-editor', 'SELECT nonsense FROM nowhere');
        await page.locator('#sql-run').click();
        await page.locator('#sql-status.text-danger').waitFor();
        await page.press('#sql-editor', 'Control+ArrowUp');
        await page.waitForFunction(() => document.querySelector('#sql-editor').value.startsWith('SELECT nonsense'));
        await page.press('#sql-editor', 'Control+ArrowUp');
        await page.waitForFunction(() => document.querySelector('#sql-editor').value.startsWith('SELECT City'));
        await page.context().close();
    });
});

// GitHub Pages cannot send the headers that make the page cross-origin
// isolated: the app's service worker adds them, after one reload.
describe('the web app on a host without the isolation headers', () => {
    let pagesServer;
    let pagesUrl;

    before(async () => {
        ({ child: pagesServer, url: pagesUrl } = await startServer('--no-isolation-headers'));
    });

    after(() => pagesServer?.kill());

    test('is isolated by its service worker and opens a file', async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        page.on('pageerror', (error) => console.error('page error:', error.message));
        const response = await page.goto(pagesUrl);
        assert.equal(response.headers()['cross-origin-embedder-policy'], undefined, 'the server sends no headers');
        await page.waitForSelector('body[data-ready=true]');
        assert.equal(await page.evaluate(() => self.crossOriginIsolated), true);
        assert.equal(await page.evaluate(() => navigator.serviceWorker.controller !== null), true);
        // Parquet runs DuckDB, whose threads are workers too.
        await open(page, demo('normal.parquet'));
        await waitForText(cell(page, 0, 1), 'Sakura Brown');
        await context.close();
    });

    test('is not taken over by the service worker where the server isolates it', async () => {
        const page = await newPage();
        assert.equal(await page.evaluate(() => self.crossOriginIsolated), true);
        assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
        await page.context().close();
    });
});

// Files from the network: another origin serves demo/data, with CORS under
// /cors/ and without it under /plain/, and pages embedding the app.
describe('the web app opening files from the network', () => {
    let dataServer;
    let dataUrl;
    let pagesServer;
    let pagesUrl;

    // The page of another site embedding the app with embed.js.
    const hostPage = (app) => `<!DOCTYPE html>
<html><body style="margin: 0">
<div id="viewer" style="width: 1000px; height: 600px"></div>
<script src="${app}embed.js"></script>
</body></html>`;

    before(async () => {
        ({ child: pagesServer, url: pagesUrl } = await startServer('--no-isolation-headers'));
        dataServer = http.createServer((request, response) => {
            const url = new URL(request.url, 'http://localhost');
            const [, kind, name] = url.pathname.split('/').map(decodeURIComponent);
            if (kind === 'host') {
                const app = name === 'pages' ? pagesUrl : baseUrl;
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(hostPage(app));
                return;
            }
            const file = demo(path.basename(name ?? ''));
            if (!['cors', 'plain', 'named'].includes(kind) || !fs.existsSync(file)) {
                response.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end();
                return;
            }
            const headers = { 'Content-Type': 'application/octet-stream' };
            if (kind !== 'plain') headers['Access-Control-Allow-Origin'] = '*';
            if (kind === 'named') {
                headers['Access-Control-Expose-Headers'] = 'Content-Disposition';
                headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent('名前.csv')}`;
            }
            response.writeHead(200, headers).end(fs.readFileSync(file));
        });
        await new Promise((resolve) => dataServer.listen(0, '127.0.0.1', resolve));
        dataUrl = `http://127.0.0.1:${dataServer.address().port}/`;
    });

    after(() => {
        dataServer?.close();
        pagesServer?.kill();
    });

    async function pageAt(hash) {
        const context = await browser.newContext();
        const page = await context.newPage();
        page.on('pageerror', (error) => console.error('page error:', error.message));
        await page.goto(baseUrl + hash);
        await page.waitForSelector('body[data-ready=true]');
        return page;
    }

    test('opens the URL in the hash, with its options, and another when the hash changes', async () => {
        const url = encodeURIComponent(`${dataUrl}cors/multisheet.xlsx`);
        const page = await pageAt(`#url=${url}&sheet=Offset`);
        await page.waitForSelector('.cell:not(.k-l)');
        assert.match(await page.locator('#status-file').textContent(), /multisheet\.xlsx/);
        assert.equal(await page.locator('#tabs [aria-selected=true]').textContent(), 'Offset');
        await page.evaluate(
            (next) => (window.location.hash = `url=${encodeURIComponent(next)}&header=no`),
            `${dataUrl}cors/normal.csv`,
        );
        await waitForText(page.locator('#status-file'), 'normal.csv');
        await waitForText(cell(page, 0, 0), 'ID');
        // A file opened otherwise takes the hash's place.
        await open(page, demo('normal.parquet'));
        assert.equal(await page.evaluate(() => window.location.hash), '');
        await page.context().close();
    });

    test('names a file by the hash, else by the server', async () => {
        let page = await pageAt(`#url=${encodeURIComponent(`${dataUrl}cors/normal.csv`)}&name=data.csv`);
        await waitForText(page.locator('#status-file'), 'data.csv');
        await page.context().close();
        page = await pageAt(`#url=${encodeURIComponent(`${dataUrl}named/normal.csv`)}`);
        await waitForText(page.locator('#status-file'), '名前.csv');
        await waitForText(cell(page, 0, 1), 'Sakura Brown');
        await page.context().close();
    });

    test('says why a file cannot be downloaded', async () => {
        let page = await pageAt(`#url=${encodeURIComponent(`${dataUrl}plain/normal.csv`)}`);
        await waitForText(page.locator('#message'), 'CORS');
        await waitForText(page.locator('#empty-title'), 'Cannot open normal.csv');
        await page.context().close();
        page = await pageAt(`#url=${encodeURIComponent(`${dataUrl}cors/missing.csv`)}`);
        await waitForText(page.locator('#message'), 'HTTP 404');
        await page.context().close();
        page = await pageAt(`#url=${encodeURIComponent('javascript:alert(1)')}`);
        await waitForText(page.locator('#message'), 'Only http and https URLs');
        await page.context().close();
    });

    // Chromium isolates the iframe of a page that is not isolated itself
    // by Document-Isolation-Policy.
    for (const [label, which] of [
        ['', 'app'],
        [' on a host without the isolation headers', 'pages'],
    ]) {
        test(`is embedded in another site's page and opens what it asks for${label}`, async () => {
            const context = await browser.newContext();
            const page = await context.newPage();
            page.on('pageerror', (error) => console.error('page error:', error.message));
            await page.goto(`${dataUrl}host/${which}`);
            assert.equal(await page.evaluate(() => self.crossOriginIsolated), false);
            await page.evaluate(() => {
                window.viewer = window.TableSkim.embed('#viewer');
            });
            const opened = await page.evaluate(
                (url) => window.viewer.open(url, { sheet: 'Offset' }),
                `${dataUrl}cors/multisheet.xlsx`,
            );
            assert.equal(opened.name, 'multisheet.xlsx');
            assert.ok(opened.sheets.includes('Offset'));
            const frame = page.frameLocator('#viewer iframe');
            await frame.locator('.cell:not(.k-l)').first().waitFor();
            assert.equal(await frame.locator('#tabs [aria-selected=true]').textContent(), 'Offset');
            const app = page.frames().find((candidate) => candidate !== page.mainFrame());
            assert.equal(await app.evaluate(() => self.crossOriginIsolated), true);

            // A file of the page's own, and the reasons of a failure.
            const given = await page.evaluate(() =>
                window.viewer.open(new Blob(['a,b\n1,given\n']), { name: 'given.csv' }),
            );
            assert.deepEqual(given, { name: 'given.csv', sheets: ['given.csv'] });
            await waitForText(frame.locator('.cell[data-row="0"][data-column="1"]'), 'given');
            const failure = await page.evaluate(
                (url) => window.viewer.open(url).catch((error) => error.message),
                `${dataUrl}plain/normal.csv`,
            );
            assert.match(failure, /CORS/);
            await context.close();
        });
    }

    test('says so in an iframe where it cannot be isolated, and links to itself', async () => {
        // Without its service worker, nothing isolates the app on this host.
        const context = await browser.newContext();
        await context.addInitScript(() => delete Navigator.prototype.serviceWorker);
        const page = await context.newPage();
        await page.goto(`${dataUrl}host/pages`);
        const failure = await page.evaluate(() =>
            window.TableSkim.embed('#viewer')
                .open('normal.csv')
                .catch((error) => error.message),
        );
        assert.match(failure, /SharedArrayBuffer/);
        const link = page.frameLocator('#viewer iframe').locator('#new-tab-link');
        assert.equal(await link.getAttribute('target'), '_blank');
        await context.close();
    });

    test('opens the URL given to embed() as it starts', async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto(`${dataUrl}host/app`);
        await page.evaluate((url) => {
            window.TableSkim.embed('#viewer', { url, header: 'no' });
        }, `${dataUrl}cors/normal.csv`);
        await page
            .frameLocator('#viewer iframe')
            .locator('.cell[data-row="0"][data-column="0"]', { hasText: 'ID' })
            .waitFor();
        await context.close();
    });
});
