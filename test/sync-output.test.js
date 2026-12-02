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
});
