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
