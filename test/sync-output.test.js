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
