'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TmdbOnline } = require('../lib/tmdb-online');

function fakeTmdb() {
    const calls = [];
    let active = 0;
    let maxActive = 0;
    const fetch = async url => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise(r => setImmediate(r));
        active--;
        const u = new URL(url);
        calls.push(u);
        const headers = { get: () => null };
        const kind = u.pathname.includes('/tv') ? 'tv' : 'movie';
        if (/\/(discover|search)\//.test(u.pathname)) {
            const results = Array.from({ length: 20 }, (_, i) => ({
                id: 100 + i,
                title: `Film ${i}`,
                name: `Serie ${i}`,
                release_date: '2020-01-01',
                first_air_date: '2020-01-01',
                vote_average: 6 + (i % 4),
                genre_ids: [35],
                poster_path: '/p.jpg',
            }));
            return { status: 200, headers, json: async () => ({ results, total_pages: 1 }) };
        }
        const id = Number(u.pathname.split('/').pop());
        return {
            status: 200,
            headers,
            json: async () => ({
                id,
                title: 'Der Grinch',
                name: 'Serie',
                original_title: 'The Grinch',
                release_date: '2018-11-08',
                overview: 'Beschreibung',
                genres: [{ id: 35 }],
                production_countries: [{ iso_3166_1: 'US' }],
                runtime: 86,
                vote_average: 7,
                poster_path: '/g.jpg',
                credits: {
                    crew: [{ job: 'Director', name: 'Yarrow Cheney' }],
                    cast: [{ name: 'Benedict Cumberbatch' }],
                },
                kind,
            }),
        };
    };
    return { fetch, calls, maxActive: () => maxActive };
}

function online(tmdb, dir, extra = {}) {
    let t = 0;
    return new TmdbOnline(
        { log: { debug() {}, warn() {} }, delay: ms => new Promise(r => setTimeout(r, ms)) },
        {
            apiKey: 'k',
            language: 'de',
            dailyLimit: 500,
            dataDir: dir,
            fetch: tmdb.fetch,
            sleep: async ms => {
                t += ms;
            },
            now: () => Date.UTC(2026, 11, 1, 10) + t,
            ...extra,
        },
    );
}

describe('TMDB online mode', () => {
    it('suggest asks TMDB with the filters it can apply and leaves out the history', async () => {
        const tmdb = fakeTmdb();
        const o = online(tmdb, fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-on-')));
        const answer = await o.run('suggest', { type: 'movie', genres: 'comedy', yearFrom: 2015, count: 3 }, [
            'tmdb-100',
            'tmdb-101',
        ]);
        assert.strictEqual(answer.online, true);
        assert.strictEqual(answer.movies.length, 3);
        assert.ok(answer.movies.every(m => !['tmdb-100', 'tmdb-101'].includes(m.id) && m.rating >= 6.5));
        const u = tmdb.calls[0];
        assert.strictEqual(u.pathname, '/3/discover/movie');
        assert.strictEqual(u.searchParams.get('with_genres'), '35');
        assert.strictEqual(u.searchParams.get('with_runtime.gte'), '60');
        assert.strictEqual(u.searchParams.get('primary_release_date.gte'), '2015-01-01');
        assert.strictEqual(u.searchParams.get('language'), 'de-DE');
    });

    it('get answers like the local search, with director and cast, and the cache saves the second request', async () => {
        const tmdb = fakeTmdb();
        const o = online(tmdb, fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-on-')));
        const movie = await o.run('get', { id: 'tmdb-507089' });
        assert.deepStrictEqual(
            [movie.id, movie.title, movie.director, movie.cast, movie.duration, movie.countries],
            ['tmdb-507089', 'Der Grinch', 'Yarrow Cheney', ['Benedict Cumberbatch'], 86, ['US']],
        );
        await o.run('brief', { id: 'tmdb-507089' });
        assert.strictEqual(tmdb.calls.length, 1);
        assert.strictEqual(await o.run('get', { id: 'kp-1' }), null);
    });

    it('search by title asks the TMDB search and keeps its order', async () => {
        const tmdb = fakeTmdb();
        const o = online(tmdb, fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-on-')));
        const answer = await o.run('search', { query: 'Grinch', type: 'series', limit: 5 });
        assert.strictEqual(tmdb.calls[0].pathname, '/3/search/tv');
        assert.strictEqual(answer.movies.length, 5);
        assert.strictEqual(answer.movies[0].id, 'tmdb-tv-100');
    });

    it('sends one request at a time and keeps the daily budget across a restart', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-on-'));
        const tmdb = fakeTmdb();
        const o = online(tmdb, dir, { dailyLimit: 100 });
        await Promise.all([1, 2, 3, 4, 5].map(i => o.run('get', { id: `tmdb-${i}` })));
        assert.strictEqual(tmdb.maxActive(), 1);
        assert.strictEqual(o.usage().requestsToday, 5);
        // a new instance (restart) reads the use of today
        const again = online(tmdb, dir, { dailyLimit: 100 });
        assert.strictEqual(again.usage().requestsToday, 5);
        const tight = online(fakeTmdb(), fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-on-')), { dailyLimit: 100 });
        tight.budget.requestsToday = 100;
        await assert.rejects(tight.run('get', { id: 'tmdb-9' }), /budget of today/);
    });

    it('the list of the web app is popular titles in the language, without duplicates', async () => {
        const tmdb = fakeTmdb();
        const o = online(tmdb, fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-on-')), { filters: { series: false } });
        const list = await o.appList();
        assert.strictEqual(list.online, true);
        assert.strictEqual(list.movies.length, 20);
        assert.ok(
            tmdb.calls.every(
                u => u.pathname === '/3/discover/movie' && u.searchParams.get('sort_by') === 'popularity.desc',
            ),
        );
        // cached: a second app start asks nothing
        await o.appList();
        assert.strictEqual(tmdb.calls.length, 1);
    });
});
