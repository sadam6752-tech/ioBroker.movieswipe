'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const SyncManager = require('../lib/sync-manager');

describe('sync script output', () => {
    it('the adapter reads the English output of the script and writes English texts', async () => {
        const states = {};
        let counted = 0;
        const adapter = {
            log: { debug() {}, info() {}, warn() {}, error() {} },
            setStateAsync: async (id, val) => {
                states[id] = val;
            },
            updateMovieCount: async () => {
                counted++;
            },
        };
        const manager = new SyncManager(adapter, { dataDir: '.' });
        await manager.parseOutput(
            [
                'Received 250 movies',
                '✓ Saved 12 new movies (total: 8000)',
                '  Requests today [key ab12]: 30/200',
                '  New movies: 12',
                '  Total movies: 8000',
                '  Requests used: 3',
                '  Requests left today: 170',
            ].join('\n'),
        );
        assert.strictEqual(states['sync.currentStep'], 'Received 250 movies');
        assert.strictEqual(states['sync.newMovies'], 12);
        assert.strictEqual(states['sync.totalMovies'], 8000);
        // "Requests today" comes last and wins, as before: the requests of the key today
        assert.strictEqual(states['sync.requestsUsed'], 30);
        assert.strictEqual(states['sync.requestsRemaining'], 170);
        assert.strictEqual(counted, 1);
    });

    it('the TMDB sync counts its requests of today while it runs', async () => {
        const states = {};
        const adapter = {
            log: { debug() {}, info() {}, warn() {}, error() {} },
            setStateAsync: async (id, val) => {
                states[id] = val;
            },
            updateMovieCount: async () => {},
        };
        const manager = new SyncManager(adapter, { dataDir: '.' });
        await manager.parseOutput(
            'Progress: 1175/2000 requests, total: 1117 movies\n  Requests today [key tmdb]: 1175/10000',
        );
        assert.strictEqual(states['sync.requestsUsed'], 1175);
        assert.strictEqual(states['sync.requestsRemaining'], 8825);
        const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tmdb-sync.cjs'), 'utf8');
        assert.strictEqual((script.match(/Requests today \[key tmdb\]/g) || []).length, 3);
        assert.ok(!script.includes('Requests used:'));
    });

    it('a TMDB run stopped by the daily limit says so instead of "Completed"', async () => {
        const states = {};
        const adapter = {
            log: { debug() {}, info() {}, warn() {}, error() {} },
            setStateAsync: async (id, val) => {
                states[id] = val;
            },
            updateMovieCount: async () => {},
        };
        const manager = new SyncManager(adapter, { dataDir: '.' });
        manager.limitNote = '';
        await manager.parseOutput(
            '⚠️  Daily request limit reached (10000/10000): the sync goes on tomorrow\n✓ Sync completed\n  Requests left today: 0',
        );
        assert.strictEqual(
            states['sync.currentStep'],
            'daily request limit reached (10000/10000), the sync goes on tomorrow',
        );
        assert.strictEqual(states['sync.requestsRemaining'], 0);
    });

    it('the note of a TMDB run stopped by its budget is set before any await (the script may end right after)', () => {
        const adapter = {
            log: { debug() {}, info() {}, warn() {}, error() {} },
            setStateAsync: () => new Promise(() => {}), // never answers: only the synchronous part runs
            updateMovieCount: async () => {},
        };
        const manager = new SyncManager(adapter, { dataDir: '.' });
        manager.limitNote = '';
        void manager.parseOutput(
            'Requests today [key tmdb]: 2000/20000\n⚠️  Request budget of this run used up: the next run goes on (de-DE at 2011, ru-RU misses 842)\n✓ Sync completed',
        );
        assert.strictEqual(
            manager.limitNote,
            'request budget of this run used up, the next run goes on (de-DE at 2011, ru-RU misses 842)',
        );
    });

    it('the script prints English and gets its key from stdin, not from the environment of the adapter', () => {
        const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'poiskkino-sync.cjs'), 'utf8');
        const printed = script.split('\n').filter(l => /console\.(log|error)|new Error/.test(l));
        assert.deepStrictEqual(
            printed.filter(l => /[Ѐ-ӿ]/.test(l)),
            [],
        );
        const manager = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sync-manager.js'), 'utf8');
        assert.ok(manager.includes("'--key-stdin'"));
        assert.ok(!manager.includes('process.env'));
        assert.ok(manager.includes('process.execPath'));
    });

    it('a row with other years or filters starts its range from the beginning (cursor and completed belong to one range)', () => {
        const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'poiskkino-sync.cjs'), 'utf8');
        const reset = script.indexOf('if (progress.rangeKey !== rangeKey)');
        assert.ok(reset > 0);
        // after the year override, before the check for a completed range
        assert.ok(reset > script.indexOf('progress.yearRange.end = yearOverride.end'));
        assert.ok(reset < script.indexOf('if (progress.completed)'));
        assert.match(script, /const rangeKey = .*yearRange.start.*yearRange.end.*MIN_VOTES.*MIN_RATING/);
    });
});

describe('automatic sync timing (AI pre-check)', () => {
    it('keeps the sync interval within 1-168 hours whatever the settings say', () => {
        assert.deepStrictEqual(
            [undefined, '', 0, -5, 'x', 0.4, 1, 4, '12', 168, 169, 10000].map(SyncManager.intervalHours),
            [24, 24, 24, 24, 24, 24, 1, 4, 12, 168, 168, 168],
        );
    });

    it('the daily sync at a fixed time starts up to 15 minutes later, the same offset every day', () => {
        const delays = [];
        const adapter = {
            log: { debug() {}, info() {}, warn() {}, error() {} },
            setTimeout: (fn, ms) => {
                delays.push(ms);
                return { fn };
            },
        };
        const manager = new SyncManager(adapter, { dataDir: '.' });
        assert.ok(manager.scheduleOffsetMs >= 0 && manager.scheduleOffsetMs < 15 * 60 * 1000);
        manager.startAutoSync({ syncScheduled: true, syncScheduledTime: '03:00' });
        const base = manager.msUntilTime('03:00');
        const expected =
            base + manager.scheduleOffsetMs < 60 * 1000
                ? base + manager.scheduleOffsetMs + 86400000
                : base + manager.scheduleOffsetMs;
        assert.ok(Math.abs(delays[0] - expected) < 1000, `${delays[0]} vs ${expected}`);
    });

    it('sync.reloadApp is a read-only indicator, not a button nothing handles', () => {
        const io = require('../io-package.json');
        const o = io.instanceObjects.find(x => x._id === 'sync.reloadApp');
        assert.deepStrictEqual(
            [o.common.role, o.common.read, o.common.write, o.common.type],
            ['indicator', true, false, 'boolean'],
        );
        // every writable state of the instance is subscribed in main.js
        const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
        for (const w of io.instanceObjects.filter(x => x.common && x.common.write)) {
            assert.ok(main.includes(`subscribeStates('${w._id}')`), `${w._id} is writable but not subscribed`);
        }
    });

    describe('both databases', () => {
        const os = require('node:os');
        let dir;
        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-both-sync-'));
        });
        afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

        /**
         * A manager whose scripts only record that they started
         *
         * @param {Record<string, unknown>} states states written
         * @returns {{ manager: SyncManager, started: string[], pushed: string[] }} manager and records
         */
        function make(states) {
            const started = [];
            const pushed = [];
            const store = source => ({ source, dataDir: dir, pushToStorage: async () => pushed.push(source) });
            const adapter = {
                log: { debug() {}, info() {}, warn() {}, error() {} },
                setStateAsync: async (id, val) => {
                    states[id] = val;
                },
                updateMovieCount: async () => {},
            };
            const stores = { tmdb: store('tmdb'), poiskkino: store('poiskkino') };
            const manager = new SyncManager(adapter, stores.tmdb, stores);
            manager.pause = 0;
            manager.startTmdb = async () => {
                manager.source = 'tmdb';
                started.push('tmdb');
            };
            manager.startPoiskkino = async (config, index) => {
                manager.source = 'poiskkino';
                manager.currentApiKeyIndex = index;
                started.push(`poiskkino:${index}`);
            };
            return { manager, started, pushed };
        }

        it('syncs the chosen source first, then the other one', async () => {
            const states = {};
            const { manager, started, pushed } = make(states);
            const config = { dataSource: 'tmdb', bothSources: true, apiKeys: [{ key: 'a' }], syncInterval: 24 };
            assert.strictEqual(await manager.syncAll(config), true);
            assert.deepStrictEqual(started, ['tmdb']);
            await manager.onClose(0, config, 'k');
            assert.deepStrictEqual(started, ['tmdb', 'poiskkino:0']);
            assert.strictEqual(states['sync.currentStep'], 'TMDB: Completed');
            await manager.onClose(0, { ...config, apiKeys: [{ key: 'a' }] }, 'a');
            assert.deepStrictEqual(pushed, ['tmdb', 'poiskkino']);
            assert.strictEqual(states['sync.status'], 'completed');
            assert.strictEqual(states['sync.currentStep'], 'PoiskKino: Completed');
            // without bothSources only the chosen source
            const one = make({});
            await one.manager.syncAll({ ...config, bothSources: false });
            await one.manager.onClose(0, config, 'k');
            assert.deepStrictEqual(one.started, ['tmdb']);
        });

        it('saves the PoiskKino database once, after the last key of a run', async () => {
            const states = {};
            const { manager, started, pushed } = make(states);
            manager.adapter.setStateAsync = async (id, val) => {
                states[id] = val;
            };
            const keys = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
            const config = { dataSource: 'poiskkino', bothSources: false, apiKeys: keys, syncInterval: 24 };
            await manager.syncAll(config);
            assert.deepStrictEqual(started, ['poiskkino:0']);
            // key 1 done: the next key, nothing copied yet (onClose waits 2 s before the next key)
            await manager.onClose(0, config, 'a');
            assert.deepStrictEqual(started, ['poiskkino:0', 'poiskkino:1']);
            assert.deepStrictEqual(pushed, []);
            await manager.onClose(0, config, 'b');
            assert.deepStrictEqual(pushed, []);
            // the last key: one copy
            await manager.onClose(0, config, 'c');
            assert.deepStrictEqual(pushed, ['poiskkino']);
            assert.strictEqual(states['sync.reloadApp'], true);
            assert.strictEqual(states['sync.status'], 'completed');
            // a stop after a key: the copy is made too
            const stopped = make({});
            await stopped.manager.syncAll(config);
            await stopped.manager.onClose(0, config, 'a');
            await stopped.manager.onClose(null, config, 'b');
            assert.deepStrictEqual(stopped.pushed, ['poiskkino']);
        }).timeout(20000);

        it('a source that cannot start is skipped, a stop ends the run', async () => {
            const states = {};
            const { manager, started } = make(states);
            // PoiskKino first, without keys: TMDB still runs, no error state
            const config = { dataSource: 'poiskkino', bothSources: true, apiKeys: [], syncInterval: 24 };
            assert.strictEqual(await manager.syncAll(config), true);
            assert.deepStrictEqual(started, ['tmdb']);
            assert.strictEqual(states['sync.status'], undefined);
            // nothing can start: an error state
            const none = make(states);
            none.manager.startTmdb = async () => {
                throw new Error('No TMDB API key configured');
            };
            assert.strictEqual(await none.manager.syncAll(config), false);
            assert.strictEqual(states['sync.status'], 'error');
            assert.match(String(states['sync.error']), /PoiskKino: No API keys configured; TMDB: No TMDB API key/);
            // a stop after the first source: the second does not start
            const stopped = make({});
            await stopped.manager.syncAll({ ...config, apiKeys: [{ key: 'a' }] });
            stopped.manager.stopRequested = true;
            await stopped.manager.onClose(0, { ...config, apiKeys: [{ key: 'a' }] }, 'a');
            assert.deepStrictEqual(stopped.started, ['poiskkino:0']);
        });

        it('PoiskKino rows: the table as it is, or year ranges built from each key once', () => {
            const table = [
                'k1',
                { key: ' k2 ', yearStart: 2000, yearEnd: 2001, minVotes: 300, minRating: 6 },
                { key: '' },
                { key: 'k1', yearStart: 1990, yearEnd: 1991 },
            ];
            // off: the rows of the table, empty keys left out
            assert.deepStrictEqual(
                SyncManager.poiskkinoRows({ apiKeys: table }).map(r => [r.key, r.yearStart]),
                [
                    ['k1', undefined],
                    ['k2', 2000],
                    ['k1', 1990],
                ],
            );
            // on: each key once, ranges from the last year back, the keys take turns
            const rows = SyncManager.poiskkinoRows(
                {
                    apiKeys: table,
                    poiskkinoAutoYears: true,
                    poiskkinoYearFrom: 2015,
                    poiskkinoYearTo: 0,
                    poiskkinoYearStep: 2,
                },
                2026,
            );
            assert.deepStrictEqual(
                rows.map(r => `${r.key} ${r.yearStart}-${r.yearEnd}`),
                ['k1 2025-2026', 'k2 2023-2024', 'k1 2021-2022', 'k2 2019-2020', 'k1 2017-2018', 'k2 2015-2016'],
            );
            assert.strictEqual(rows[1].minVotes, 300);
            assert.strictEqual(rows[1].minRating, 6);
            // the first range is cut at the first year; invalid values fall back to 1990 / this year / 2
            assert.deepStrictEqual(
                SyncManager.poiskkinoRows(
                    {
                        apiKeys: ['a'],
                        poiskkinoAutoYears: true,
                        poiskkinoYearFrom: 2020,
                        poiskkinoYearTo: 2024,
                        poiskkinoYearStep: 3,
                    },
                    2026,
                ).map(r => `${r.yearStart}-${r.yearEnd}`),
                ['2022-2024', '2020-2021'],
            );
            const fallback = SyncManager.poiskkinoRows(
                {
                    apiKeys: ['a'],
                    poiskkinoAutoYears: true,
                    poiskkinoYearFrom: 'x',
                    poiskkinoYearTo: 3000,
                    poiskkinoYearStep: 0,
                },
                2026,
            );
            assert.strictEqual(fallback.length, 19);
            assert.deepStrictEqual([fallback[0].yearEnd, fallback[18].yearStart], [2026, 1990]);
            assert.strictEqual(SyncManager.keyLabel(rows, 3), 'key 2/2');
        });

        it('a key with requests left today is used at once, rows of a used-up key are skipped', async () => {
            const states = {};
            const { manager, started } = make(states);
            const keys = [{ key: 'a' }, { key: 'b' }, { key: 'a' }, { key: 'b' }];
            const config = {
                dataSource: 'poiskkino',
                bothSources: false,
                apiKeys: keys,
                syncInterval: 24,
                dailyRequestLimit: 200,
            };
            const today = new Date().toISOString().split('T')[0];
            const write = stats =>
                fs.writeFileSync(path.join(dir, '.sync-progress.json'), JSON.stringify({ keyStats: stats }));
            // key a made a few requests today (a run this morning): it still starts, no waiting a whole interval
            write({ [manager.hashApiKey('a')]: { requestsToday: 40, lastRequestDate: today } });
            assert.strictEqual(await manager.syncAll(config), true);
            assert.deepStrictEqual(started, ['poiskkino:0']);
            // row 1 used key a up: row 3 (key a again) is skipped
            write({ [manager.hashApiKey('a')]: { requestsToday: 200, lastRequestDate: today } });
            await manager.onClose(0, config, 'a');
            assert.deepStrictEqual(started, ['poiskkino:0', 'poiskkino:1']);
            await manager.onClose(0, config, 'b');
            assert.deepStrictEqual(started, ['poiskkino:0', 'poiskkino:1', 'poiskkino:3']);
            await manager.onClose(0, config, 'b');
            assert.strictEqual(states['sync.status'], 'completed');
            // every key used up: the run does not start and says until when
            write({
                [manager.hashApiKey('a')]: { requestsToday: 200, lastRequestDate: today },
                [manager.hashApiKey('b')]: { requestsToday: 200, lastRequestDate: today },
            });
            const none = make({});
            const warned = [];
            none.manager.adapter.log.warn = text => warned.push(text);
            assert.strictEqual(await none.manager.syncAll({ ...config, bothSources: true, dataSource: 'tmdb' }), true);
            await none.manager.onClose(0, config, 'k');
            assert.ok(
                warned.join().includes('PoiskKino: All API keys have used their requests today (new requests from '),
                warned.join(),
            );
        }).timeout(20000);

        it('logs the result of every PoiskKino row and a summary of the run; sync.newMovies is the sum of the run', async () => {
            const states = {};
            const { manager } = make(states);
            const info = [];
            manager.adapter.log.info = text => info.push(text);
            const keys = [{ key: 'a' }, { key: 'b' }, { key: 'a' }];
            const config = { dataSource: 'poiskkino', bothSources: false, apiKeys: keys, syncInterval: 24 };
            const start = manager.startPoiskkino;
            manager.startPoiskkino = async (cfg, index) => {
                await start(cfg, index);
                const year = 2026 - index;
                manager.row = {
                    years: `${year}-${year}`,
                    saved: 0,
                    newMovies: null,
                    total: null,
                    requests: 0,
                    today: '',
                };
            };
            await manager.syncAll(config);
            // row 1: two saves, then the summary of the script
            await manager.parseOutput('✓ Saved 7 new movies (total: 30007)\n✓ Saved 5 new movies (total: 30012)');
            assert.strictEqual(states['sync.newMovies'], 12);
            // the end of the script comes right before the close of the process: not awaited
            void manager.parseOutput(
                '✓ Sync completed\n  New movies: 12\n  Total movies: 30000\n  Requests used: 38\n  Requests today [key ab12]: 58/200',
            );
            await manager.onClose(0, config);
            assert.ok(
                info.includes(
                    'PoiskKino row 1/3 done (key 1/2, years 2026-2026): +12 new movies, total 30012, 38 requests (key today: 58/200)',
                ),
                info.join('\n'),
            );
            // row 2; key a is used up meanwhile: row 3 is skipped
            await manager.parseOutput(
                '✓ Saved 3 new movies (total: 30015)\n  Requests used: 9\n  Requests today [key cd34]: 200/200',
            );
            assert.strictEqual(states['sync.newMovies'], 15);
            const today = new Date().toISOString().split('T')[0];
            fs.writeFileSync(
                path.join(dir, '.sync-progress.json'),
                JSON.stringify({
                    keyStats: { [manager.hashApiKey('a')]: { requestsToday: 200, lastRequestDate: today } },
                }),
            );
            await manager.onClose(0, config);
            assert.ok(
                info.includes(
                    'PoiskKino run finished: 2 rows, +15 new movies, total 30015, 47 requests; 1 rows skipped (key used up today)',
                ),
                info.join('\n'),
            );
            assert.strictEqual(states['sync.status'], 'completed');
        }).timeout(20000);

        it('a row that ends at the page limit still logs its requests and warns', async () => {
            const warn = [];
            const manager = new SyncManager(
                {
                    log: { debug() {}, info() {}, warn: m => warn.push(m), error() {} },
                    setStateAsync: async () => {},
                    updateMovieCount: async () => {},
                },
                { dataDir: '.' },
            );
            manager.source = 'poiskkino';
            manager.row = { years: '2022-2022', saved: 0, newMovies: null, total: null, requests: 0, today: '65/200' };
            await manager.parseOutput(
                '\n⚠️  Page limit of the demo plan reached: years 2022-2022 have more than 2500 movies with minVotes 500 and minRating 4\n  New movies: 0\n  Requests used: 10\n  Requests today [key ab12]: 75/200',
            );
            assert.strictEqual(manager.row.requests, 10);
            assert.strictEqual(manager.row.today, '75/200');
            assert.strictEqual(warn.length, 1);
            assert.match(warn[0], /years 2022-2022 have more than 2500 movies/);
            // every early end of the script prints the counts
            const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'poiskkino-sync.cjs'), 'utf8');
            const handler = script.slice(script.indexOf('if (error.isNetworkError ||'));
            assert.strictEqual((handler.match(/printCounts\(\);/g) || []).length, 4);
        });

        it('the script goes on below the fewest votes after the page limit and loads the whole year', async function () {
            this.timeout(60000);
            const os = require('node:os');
            const { spawnSync } = require('node:child_process');
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-pages-'));
            // fake API: 1200 movies of 2022 with 2000..801 votes, at most 2 pages per query
            const mock = path.join(dir, 'mock.cjs');
            fs.writeFileSync(
                mock,
                `const all = Array.from({ length: 1200 }, (_, i) => ({
                    id: i + 1, name: 'M' + (i + 1), year: 2022, rating: { kp: 7 }, votes: { kp: 2000 - i },
                    genres: [{ name: 'драма' }], countries: [], poster: { url: 'p' }, persons: [],
                }));
                global.__queries = [];
                global.fetch = async url => {
                    const u = new URL(url);
                    const [lo, hi] = u.searchParams.get('votes.kp').split('-').map(Number);
                    const page = Number(u.searchParams.get('next') || 0);
                    const size = Number(u.searchParams.get('limit'));
                    console.log('QUERY votes ' + lo + '-' + hi + ' page ' + page);
                    if (page >= 2) {
                        return { ok: false, status: 403, text: async () => 'demo plan: only 2 pages' };
                    }
                    const hits = all.filter(m => m.votes.kp >= lo && m.votes.kp <= hi);
                    const docs = hits.slice(page * size, (page + 1) * size);
                    const more = (page + 1) * size < hits.length;
                    return { ok: true, json: async () => ({ docs, next: more ? String(page + 1) : null, hasNext: more }) };
                };`,
            );
            const result = spawnSync(
                process.execPath,
                [
                    '-r',
                    mock,
                    path.join(__dirname, '..', 'scripts', 'poiskkino-sync.cjs'),
                    '--data-dir',
                    dir,
                    '--min-votes',
                    '500',
                    '--min-rating',
                    '4',
                    '--year-start',
                    '2022',
                    '--year-end',
                    '2022',
                ],
                { env: { ...process.env, MOVIESWIPE_API_KEY: 'k', MOVIESWIPE_DEMO_PAGES: '2' }, encoding: 'utf8' },
            );
            const out = result.stdout;
            assert.strictEqual(result.status, 0, out + result.stderr);
            const queries = out.match(/QUERY .*/g);
            assert.deepStrictEqual(queries, [
                'QUERY votes 500-10000000 page 0',
                'QUERY votes 500-10000000 page 1',
                'QUERY votes 500-10000000 page 2',
                'QUERY votes 500-1501 page 0',
                'QUERY votes 500-1501 page 1',
                'QUERY votes 500-1501 page 2',
                'QUERY votes 500-1002 page 0',
            ]);
            assert.match(out, /going on with votes 500-1501 for years 2022-2022/);
            assert.match(out, /Requests used: 5\n/);
            const db = JSON.parse(fs.readFileSync(path.join(dir, 'movies-poiskkino.json'), 'utf8'));
            assert.strictEqual(db.movies.length, 1200);
            fs.rmSync(dir, { recursive: true, force: true });
        });

        it('the script asks no more than the key has left today; a refusal before the 10th page is the key limit', async function () {
            this.timeout(60000);
            const os = require('node:os');
            const crypto = require('node:crypto');
            const { spawnSync } = require('node:child_process');
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-key-'));
            const today = new Date().toISOString().split('T')[0];
            const hash = crypto.createHash('md5').update('k').digest('hex').substring(0, 8);
            fs.writeFileSync(
                path.join(dir, '.sync-progress.json'),
                JSON.stringify({
                    apiKeyHash: hash,
                    totalMovies: 0,
                    keyStats: { [hash]: { requestsToday: 197, lastRequestDate: today } },
                    yearRange: { start: 2021, end: 2021 },
                }),
            );
            // fake API: 3000 movies, the key is refused (with the word of the plan) after 2 pages
            const mock = path.join(dir, 'mock.cjs');
            fs.writeFileSync(
                mock,
                `const all = Array.from({ length: 3000 }, (_, i) => ({
                    id: i + 1, name: 'M' + (i + 1), year: 2021, rating: { kp: 7 }, votes: { kp: 5000 - i },
                    genres: [], countries: [], poster: { url: 'p' }, persons: [],
                }));
                let served = 0;
                global.fetch = async url => {
                    const u = new URL(url);
                    const page = Number(u.searchParams.get('next') || 0);
                    console.log('QUERY votes ' + u.searchParams.get('votes.kp') + ' page ' + page);
                    if (served >= 2) {
                        return { ok: false, status: 403, text: async () => 'Дневной лимит запросов по тарифу исчерпан' };
                    }
                    served++;
                    const docs = all.slice(page * 250, (page + 1) * 250);
                    return { ok: true, json: async () => ({ docs, next: String(page + 1), hasNext: true }) };
                };`,
            );
            const script = path.join(__dirname, '..', 'scripts', 'poiskkino-sync.cjs');
            const args = ['-r', mock, script, '--data-dir', dir, '--min-votes', '500', '--max-requests', '250'];
            const run = () =>
                spawnSync(process.execPath, args, { env: { ...process.env, MOVIESWIPE_API_KEY: 'k' }, encoding: 'utf8' });
            const result = run();
            const out = result.stdout;
            assert.strictEqual(result.status, 0, out + result.stderr);
            assert.match(out, /Up to 3 requests will be made/);
            assert.deepStrictEqual(out.match(/QUERY .*/g), [
                'QUERY votes 500-10000000 page 0',
                'QUERY votes 500-10000000 page 1',
                'QUERY votes 500-10000000 page 2',
            ]);
            assert.ok(!out.includes('going on with votes'), out);
            assert.ok(!out.includes('Page limit'), out);
            assert.match(out, /Daily API limit reached\s+API answer: HTTP 403: Дневной лимит/);
            assert.match(out, /Requests used: 2\n/);
            fs.rmSync(dir, { recursive: true, force: true });
        });

        it('the adapter warns when the API refuses a key', async () => {
            const warn = [];
            const manager = new SyncManager(
                {
                    log: { debug() {}, info() {}, warn: m => warn.push(m), error() {} },
                    setStateAsync: async () => {},
                    updateMovieCount: async () => {},
                },
                { dataDir: '.' },
            );
            manager.source = 'poiskkino';
            manager.row = { years: '2021-2021', saved: 0, newMovies: null, total: null, requests: 0, today: '' };
            await manager.parseOutput(
                '\n⚠️  Daily API limit reached\n  API answer: HTTP 403: limit\nProgress saved.\n  Requests used: 2\n  Requests today [key ab12]: 199/200',
            );
            assert.deepStrictEqual(warn, ['PoiskKino: the API refused the key, daily limit: HTTP 403: limit']);
            assert.strictEqual(manager.row.requests, 2);
        });

        it('each source has its own interval; TMDB falls back to the PoiskKino interval', () => {
            assert.strictEqual(SyncManager.intervalOf({ syncInterval: 24, tmdbSyncInterval: 2 }, 'tmdb'), 2);
            assert.strictEqual(SyncManager.intervalOf({ syncInterval: 24, tmdbSyncInterval: 2 }, 'poiskkino'), 24);
            for (const unset of [undefined, '', 0, -1, 'x']) {
                assert.strictEqual(SyncManager.intervalOf({ syncInterval: 12, tmdbSyncInterval: unset }, 'tmdb'), 12);
            }
            assert.strictEqual(SyncManager.intervalOf({ syncInterval: 24, tmdbSyncInterval: 500 }, 'tmdb'), 168);
        });

        it('one timer per source; a timer that fires during a sync queues its source behind it', async () => {
            const states = {};
            const { manager, started } = make(states);
            const timers = [];
            manager.adapter.setInterval = (fn, ms) => {
                const t = { fn, ms };
                timers.push(t);
                return t;
            };
            manager.adapter.clearInterval = t => (t.cleared = true);
            const config = {
                dataSource: 'poiskkino',
                bothSources: true,
                apiKeys: [{ key: 'a' }],
                syncInterval: 24,
                tmdbSyncInterval: 2,
            };
            manager.startAutoSync(config);
            assert.deepStrictEqual(
                timers.map(t => t.ms / 3600000),
                [24, 2],
            );
            await new Promise(resolve => setImmediate(resolve));
            // the first run at once: PoiskKino, TMDB waits in the queue
            assert.deepStrictEqual(started, ['poiskkino:0']);
            // the TMDB timer fires while PoiskKino runs: not twice in the queue
            await manager.performAutoSync(config, ['tmdb']);
            assert.deepStrictEqual(manager.queue, ['tmdb']);
            await manager.onClose(0, config, 'a');
            assert.deepStrictEqual(started, ['poiskkino:0', 'tmdb']);
            await manager.onClose(0, config, 'k');
            // later the TMDB timer alone: only TMDB runs
            timers[1].fn();
            await new Promise(resolve => setImmediate(resolve));
            assert.deepStrictEqual(started, ['poiskkino:0', 'tmdb', 'tmdb']);
            await manager.onClose(0, config, 'k');
            // TMDB timer during a TMDB-only run, the PoiskKino timer fires: PoiskKino queued behind it
            timers[1].fn();
            await new Promise(resolve => setImmediate(resolve));
            await manager.performAutoSync(config, ['poiskkino']);
            assert.deepStrictEqual(manager.queue, ['poiskkino']);
            manager.stopAutoSync();
            assert.ok(timers.every(t => t.cleared));
        });
    });
});
