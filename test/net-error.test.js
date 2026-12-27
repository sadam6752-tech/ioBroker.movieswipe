'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isNetworkError } = require('../scripts/net-error.cjs');
const { createClient, runAll, settingsOf } = require('../scripts/tmdb-sync.cjs');
const SyncManager = require('../lib/sync-manager');

/**
 * The error of fetch when the connection breaks while the answer is loading
 *
 * @returns {Error} error
 */
const broken = () => new TypeError('terminated', { cause: new Error('other side closed') });

describe('sync: lost connections', () => {
    it('tells temporary failures from answers of the server', () => {
        assert.equal(isNetworkError(broken()), true);
        assert.equal(isNetworkError(new TypeError('fetch failed')), true);
        assert.equal(isNetworkError(new DOMException('aborted due to timeout', 'TimeoutError')), true);
        assert.equal(isNetworkError(new Error('HTTP 502: Bad Gateway')), true);
        assert.equal(isNetworkError(new Error('TMDB answered 503')), true);
        assert.equal(isNetworkError(new Error('HTTP 403: network limit')), false);
        assert.equal(isNetworkError(new Error('The existing database is damaged')), false);
    });

    /**
     * Runs the PoiskKino script against a real local server that breaks the first answers in the middle
     *
     * @param {number} breaks how many answers break
     * @returns {{ status: number | null, stdout: string, stderr: string, movies: number }} result
     */
    function poiskkino(breaks) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-'));
        try {
            const mock = path.join(dir, 'mock.cjs');
            fs.writeFileSync(
                mock,
                `const http = require('node:http');
                const realFetch = global.fetch;
                const realTimeout = global.setTimeout;
                // the waits of the script (2 s and more) in milliseconds
                global.setTimeout = (fn, ms, ...a) => realTimeout(fn, ms >= 2000 ? ms / 1000 : ms, ...a);
                let asked = 0;
                const server = http.createServer((req, res) => {
                    asked++;
                    const body = JSON.stringify({ docs: [{ id: 1, name: 'M', year: 2023, rating: { kp: 7 },
                        votes: { kp: 50 }, genres: [], countries: [], poster: { url: 'p' }, persons: [] }], hasNext: false });
                    res.writeHead(200, { 'content-length': body.length, connection: 'close' });
                    if (asked <= ${breaks}) {
                        res.write(body.slice(0, 20));
                        realTimeout(() => res.destroy(), 30);
                    } else {
                        res.end(body);
                    }
                });
                const ready = new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
                server.unref();
                global.fetch = async (url, init) => {
                    await ready;
                    return realFetch('http://127.0.0.1:' + server.address().port, init);
                };`,
            );
            const script = path.join(__dirname, '..', 'scripts', 'poiskkino-sync.cjs');
            const r = spawnSync(process.execPath, ['-r', mock, script, '--data-dir', dir], {
                env: { ...process.env, MOVIESWIPE_API_KEY: 'k' },
                encoding: 'utf8',
                timeout: 20000,
            });
            const db = path.join(dir, 'movies-poiskkino.json');
            const movies = fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, 'utf8')).movies.length : 0;
            return { status: r.status, stdout: r.stdout, stderr: r.stderr, movies };
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    it('PoiskKino: an answer that breaks in the middle is asked for again', () => {
        const r = poiskkino(2);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /Network error \(attempt 2\/3\): terminated/);
        assert.equal(r.movies, 1);
    });

    it('PoiskKino: when every attempt fails the row ends without an error, so the next row follows', () => {
        const r = poiskkino(99);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.equal(r.stderr, '');
        assert.match(r.stdout, /Network error after all attempts: terminated/);
        assert.match(r.stdout, /Requests used: 0\n/);
    });

    it('TMDB: tries again after a break; without retry delays (online mode) it fails at once', async () => {
        const slept = [];
        let n = 0;
        const options = {
            apiKey: 'k',
            progress: { requestsToday: 0 },
            runLimit: 20,
            dayLimit: 20,
            fetch: async () => ({
                status: 200,
                headers: { get: () => null },
                json: async () => {
                    if (++n % 3) {
                        throw broken();
                    }
                    return { ok: true };
                },
            }),
            sleep: async ms => void slept.push(ms),
            now: () => 1e6 * (n + 1),
        };
        assert.deepEqual(await createClient({ ...options, retryDelays: [5, 15, 30] }).get('/x', {}), { ok: true });
        assert.deepEqual(slept, [5, 15]);
        await assert.rejects(createClient(options).get('/x', {}), e => e.network === true);
        assert.deepEqual(slept, [5, 15]);
    });

    it('TMDB: a run without a connection ends without an error and asks for no further language', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-'));
        try {
            let asked = 0;
            const lines = [];
            await runAll({
                dir,
                settings: settingsOf(['--language', 'de', '--extra-languages', 'ru'], new Date(2026, 5, 1)),
                apiKey: 'k',
                fetch: async () => {
                    asked++;
                    throw new TypeError('fetch failed');
                },
                sleep: async () => {},
                now: () => Date.now(),
                log: l => lines.push(l),
            });
            assert.equal(asked, 4);
            const out = lines.join('\n');
            assert.match(out, /Connection to TMDB lost \(fetch failed\): the next run goes on/);
            assert.ok(!out.includes('Request budget'), out);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('the adapter warns about a lost connection instead of logging an error', async () => {
        const warn = [];
        const manager = new SyncManager(
            {
                log: { debug() {}, info() {}, warn: m => warn.push(m), error: m => assert.fail(m) },
                setStateAsync: async () => {},
                updateMovieCount: async () => {},
            },
            { dataDir: '.' },
        );
        manager.source = 'poiskkino';
        manager.row = { years: '2023-2023', saved: 0, newMovies: null, total: null, requests: 0, today: '' };
        await manager.parseOutput('\n⚠️  Network error after all attempts: terminated\nProgress saved.\n');
        manager.source = 'tmdb';
        await manager.parseOutput('⚠️  Connection to TMDB lost (terminated): the next run goes on');
        assert.deepEqual(warn, [
            'PoiskKino: connection lost after several attempts (terminated), years 2023-2023 go on at the next run',
            'TMDB: connection lost after several attempts: terminated',
        ]);
        assert.match(manager.limitNote, /connection to TMDB lost/);
    });
});
