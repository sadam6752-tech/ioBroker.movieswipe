'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CombinedSearch } = require('../lib/combined-search');
const { PoiskkinoOnline } = require('../lib/poiskkino-online');

/** a search that knows some ids and titles */
function fake(name, movies) {
    const calls = [];
    return {
        calls,
        stopped: false,
        stop() {
            this.stopped = true;
        },
        async run(op, args) {
            calls.push([op, args]);
            if (op === 'search') {
                const hits = movies.filter(m => !args.query || m.title.includes(args.query));
                return { total: hits.length, offset: 0, movies: hits };
            }
            if (op === 'get' || op === 'brief') {
                return movies.find(m => m.id === args.id) || null;
            }
            return { source: name };
        },
    };
}

describe('search over two sources', () => {
    const local = fake('local', [{ id: 'kp-1', title: 'Дюна' }]);
    const tmdb = fake('tmdb', [{ id: 'tmdb-7', title: 'Der Grinch' }]);
    const search = new CombinedSearch(local, [{ name: 'TMDB', ids: /^tmdb-/, search: tmdb }], /^kp-/);

    it('a title the chosen source has comes from it, without asking the other one', async () => {
        const answer = await search.run('search', { query: 'Дюна' });
        assert.deepStrictEqual(
            answer.movies.map(m => m.id),
            ['kp-1'],
        );
        assert.strictEqual(tmdb.calls.length, 0);
    });

    it('a title it does not have is looked up in the other source and marked', async () => {
        const answer = await search.run('search', { query: 'Grinch' });
        assert.strictEqual(answer.source, 'TMDB');
        assert.deepStrictEqual(answer.movies, [{ id: 'tmdb-7', title: 'Der Grinch', source: 'TMDB' }]);
        assert.match(answer.note, /found in TMDB/);
    });

    it('an id of the other source is answered by it; suggestions stay with the chosen source', async () => {
        assert.deepStrictEqual(await search.run('get', { id: 'tmdb-7' }), {
            id: 'tmdb-7',
            title: 'Der Grinch',
            source: 'TMDB',
        });
        assert.deepStrictEqual(await search.run('brief', { id: 'kp-1' }), { id: 'kp-1', title: 'Дюна' });
        assert.strictEqual(await search.run('get', { id: 'tmdb-99' }), null);
        tmdb.calls.length = 0;
        assert.deepStrictEqual(await search.run('suggest', { type: 'movie' }), { source: 'local' });
        assert.strictEqual(tmdb.calls.length, 0);
    });

    it('titles like a title of the other source come from that source', async () => {
        const similar = {
            run: async (op, args, exclude) => ({ of: { id: args.id }, movies: [{ id: 'tmdb-8' }], exclude }),
            stop() {},
        };
        const s = new CombinedSearch(local, [{ name: 'TMDB', ids: /^tmdb-/, search: similar }], /^kp-/);
        assert.deepStrictEqual(await s.run('similar', { id: 'tmdb-7' }, ['x']), {
            of: { id: 'tmdb-7' },
            movies: [{ id: 'tmdb-8', source: 'TMDB' }],
            exclude: ['x'],
            source: 'TMDB',
        });
        assert.deepStrictEqual(await s.run('similar', { id: 'kp-1' }), { source: 'local' });
    });

    it('a failing second source does not break the search', async () => {
        const broken = { run: async () => Promise.reject(new Error('offline')), stop() {} };
        const s = new CombinedSearch(local, [{ name: 'TMDB', ids: /^tmdb-/, search: broken }], /^kp-/);
        assert.strictEqual((await s.run('search', { query: 'Nothing' })).total, 0);
        s.stop();
        assert.ok(local.stopped);
    });
});

describe('PoiskKino lookups', () => {
    function kp(dir, extra = {}) {
        const calls = [];
        const doc = {
            id: 326,
            name: 'Побег из Шоушенка',
            enName: 'The Shawshank Redemption',
            year: 1994,
            rating: { kp: 9.1 },
            poster: { url: 'p' },
            genres: [{ name: 'драма' }],
            countries: [{ name: 'США' }],
            movieLength: 142,
            type: 'movie',
        };
        const o = new PoiskkinoOnline(
            { log: { debug() {} }, delay: ms => new Promise(r => setTimeout(r, ms)) },
            {
                apiKey: 'K',
                dataDir: dir,
                dailyLimit: 2,
                fetch: async (url, init) => {
                    calls.push([url, init.headers['X-API-KEY']]);
                    return { status: 200, json: async () => (url.includes('/search') ? { docs: [doc] } : doc) };
                },
                sleep: async () => {},
                ...extra,
            },
        );
        return { o, calls };
    }

    it('finds by title and by kp- id, in the format of the local search', async () => {
        const { o, calls } = kp(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-')));
        const found = await o.run('search', { query: 'Shawshank' });
        assert.deepStrictEqual(
            [found.total, found.movies[0].id, found.movies[0].countries, found.movies[0].genres],
            [1, 'kp-326', ['US'], ['drama']],
        );
        const movie = await o.run('get', { id: 'kp-326' });
        assert.strictEqual(movie.duration, 142);
        assert.ok(calls[0][0].startsWith('https://api.poiskkino.dev/v1.5/movie/search?'));
        assert.strictEqual(calls[0][1], 'K');
        assert.strictEqual(await o.run('get', { id: 'tmdb-1' }), null);
    });

    it('keeps its small daily budget, also after a restart', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
        const { o, calls } = kp(dir);
        await o.run('search', { query: 'a' });
        await o.run('search', { query: 'b' });
        assert.deepStrictEqual(await o.run('search', { query: 'c' }), { total: 0, offset: 0, movies: [] });
        assert.strictEqual(calls.length, 2);
        const again = kp(dir);
        await again.o.run('search', { query: 'd' });
        assert.strictEqual(again.calls.length, 0);
    });
});
