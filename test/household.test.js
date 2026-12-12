'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Household, joinNames } = require('../lib/household');
const { slim, similar, profileOf, suggest, collectKeys } = require('../lib/movie-search');
const { runCommand } = require('../lib/agent-commands');

function fakeAdapter() {
    const a = {
        namespace: 'movieswipe.0',
        systemLanguage: 'ru',
        objects: {},
        states: {},
        files: {},
        logs: [],
        log: { info: m => a.logs.push(m), debug() {}, warn: m => a.logs.push(`warn ${m}`), error() {} },
        async setObjectNotExistsAsync(id, obj) {
            a.objects[id] = a.objects[id] || obj;
        },
        async setStateAsync(id, val) {
            a.states[id] = val;
        },
        async setStateChangedAsync(id, val) {
            a.states[id] = val;
        },
        async writeFileAsync(mount, file, data) {
            a.files[file] = data;
        },
        async fileExistsAsync(mount, file) {
            return file in a.files;
        },
        async readFileAsync(mount, file) {
            return { file: a.files[file] };
        },
    };
    return a;
}

const GENTLEMEN = {
    id: '1',
    title: 'Джентльмены',
    originalTitle: 'The Gentlemen',
    year: 2019,
    type: 'movie',
    poster: 'https://p/1.jpg',
};

describe('Household swipes', () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-household-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('a title liked by two names is a match, once; the note goes to onMatch and to states', async () => {
        const adapter = fakeAdapter();
        const sent = [];
        const h = new Household(adapter, dir, { onMatch: m => sent.push(m) });
        await h.init();
        let r = await h.vote('Алекс', GENTLEMEN, 'like', 1000);
        assert.strictEqual(r.match, null);
        r = await h.vote('Елена', GENTLEMEN, 'dislike', 2000);
        assert.strictEqual(r.match, null);
        assert.deepStrictEqual(r.likedBy, ['Алекс']);
        r = await h.vote('Елена', GENTLEMEN, 'like', 3000);
        assert.strictEqual(r.match.title, 'Джентльмены');
        assert.deepStrictEqual(r.match.profiles, ['Алекс', 'Елена']);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].text, '🎬 Совпадение! Алекс и Елена хотят посмотреть «Джентльмены (2019)»');
        assert.strictEqual(adapter.states['household.matchText'], sent[0].text);
        assert.strictEqual(JSON.parse(adapter.states['household.lastMatch']).id, '1');
        assert.deepStrictEqual(JSON.parse(adapter.states['household.profiles']), ['Алекс', 'Елена']);
        // a third like does not repeat the match
        r = await h.vote('Миша', GENTLEMEN, 'like', 4000);
        assert.strictEqual(r.match, null);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(h.likedIds(), ['1']);
        assert.deepStrictEqual(h.likesOf('Алекс'), ['1']);

        // kept in the data directory and in the file storage
        const again = new Household(fakeAdapter(), dir);
        await again.init();
        assert.strictEqual(again.matches()[0].title, 'Джентльмены');
        assert.ok(adapter.files['household.json'].includes('Gentlemen'));
    });

    it('the same title in the other catalog (other id) makes a match too, a series of the same name does not', async () => {
        const h = new Household(fakeAdapter(), dir);
        await h.init();
        await h.vote('iPad', { ...GENTLEMEN, id: '535341' }, 'like', 1000);
        await h.vote(
            'PC',
            { id: 'tmdb-tv-9', title: 'Джентльмены', originalTitle: 'The Gentlemen', year: 2024, type: 'tv-series' },
            'like',
            1500,
        );
        const r = await h.vote(
            'PC',
            { id: 'tmdb-522627', title: 'The Gentlemen', originalTitle: 'The Gentlemen', year: 2020, type: 'movie' },
            'like',
            2000,
        );
        assert.deepStrictEqual(r.match && r.match.profiles, ['iPad', 'PC']);
        const again = await h.vote('Миша', { ...GENTLEMEN, id: '535341' }, 'like', 3000);
        assert.strictEqual(again.match, null);

        // pending: what others liked and this name did not swipe, in either catalog
        await h.vote('iPad', { id: 'x', title: 'Икс', originalTitle: 'X', year: 2001, type: 'movie' }, 'like', 4000);
        assert.deepStrictEqual(
            h.pending('Миша', 50, 5000).map(p => [p.id, p.by]),
            [
                ['x', ['iPad']],
                ['tmdb-tv-9', ['PC']],
            ],
        );
        assert.deepStrictEqual(
            h.pending('PC', 50, 5000).map(p => p.id),
            ['x'],
        );
    });

    it('seen: what a name swiped (both catalogs), and titles seen elsewhere', async () => {
        const h = new Household(fakeAdapter(), dir, { seenElsewhere: () => ['tmdb-597', 'kp-1'] });
        await h.init();
        await h.vote('iPad', { ...GENTLEMEN, id: '535341' }, 'dislike', 1000);
        await h.vote(
            'PC',
            { id: 'tmdb-522627', title: 'The Gentlemen', originalTitle: 'The Gentlemen', year: 2020, type: 'movie' },
            'like',
            2000,
        );
        assert.deepStrictEqual(h.seen('iPad').sort(), ['535341', 'kp-1', 'tmdb-522627', 'tmdb-597']);
        assert.deepStrictEqual(h.seen('').sort(), ['kp-1', 'tmdb-597']);
        const broken = new Household(fakeAdapter(), dir, {
            seenElsewhere: () => {
                throw new Error('not ready');
            },
        });
        assert.deepStrictEqual(broken.seen('nobody'), []);
    });

    it('old likes make no match; clear removes a vote; bad input is refused', async () => {
        const h = new Household(fakeAdapter(), dir);
        await h.init();
        const day = 24 * 60 * 60 * 1000;
        await h.vote('A', GENTLEMEN, 'like', 0);
        const r = await h.vote('B', GENTLEMEN, 'like', 61 * day);
        assert.strictEqual(r.match, null);
        await h.vote('B', GENTLEMEN, 'clear', 62 * day);
        assert.deepStrictEqual(h.profiles(), ['A']);
        await assert.rejects(h.vote('', GENTLEMEN, 'like'), /adapter settings/);
        await assert.rejects(h.vote('A', GENTLEMEN, 'love'), /needed/);
    });

    it('routes: swipes only from the own pages, matches for everyone of the app', async () => {
        const h = new Household(fakeAdapter(), dir);
        await h.init();
        const routes = {};
        const app = {
            post: (p, mw, fn) => (routes[`POST ${p}`] = fn),
            get: (p, fn) => (routes[`GET ${p}`] = fn),
        };
        h.routes(app);
        const res = () => {
            const r = { code: 200, body: null, headers: {} };
            r.status = c => ((r.code = c), r);
            r.json = b => ((r.body = b), r);
            r.set = (k, v) => (r.headers[k] = v);
            return r;
        };
        const req = (origin, body) => ({
            body,
            protocol: 'http',
            get: k => (k === 'origin' ? origin : 'ha:3000'),
        });
        const bad = res();
        await routes['POST /api/household/swipe'](
            req('http://evil', { profile: 'A', movie: GENTLEMEN, vote: 'like' }),
            bad,
        );
        assert.strictEqual(bad.code, 403);
        const ok = res();
        await routes['POST /api/household/swipe'](
            req('http://ha:3000', { profile: 'A', movie: GENTLEMEN, vote: 'like' }),
            ok,
        );
        assert.deepStrictEqual(ok.body, { match: null, likedBy: [] });
        const list = res();
        routes['GET /api/household']({}, list);
        assert.deepStrictEqual(list.body, { profiles: ['A'], matches: [] });
    });

    it('names are joined in the language', () => {
        assert.strictEqual(joinNames(['A'], 'and'), 'A');
        assert.strictEqual(joinNames(['A', 'B', 'C'], 'and'), 'A, B and C');
    });
});

const DB = [
    {
        id: 'i',
        title: 'Интерстеллар',
        originalTitle: 'Interstellar',
        year: 2014,
        contentType: 'movie',
        rating: 8.6,
        genres: ['sci-fi', 'drama', 'adventure'],
        moods: ['epic', 'thoughtful'],
        director: 'Christopher Nolan',
        cast: ['Matthew McConaughey', 'Anne Hathaway'],
    },
    {
        id: 'n',
        title: 'Начало',
        originalTitle: 'Inception',
        year: 2010,
        contentType: 'movie',
        rating: 8.7,
        genres: ['sci-fi', 'action', 'thriller'],
        moods: ['epic', 'thoughtful'],
        director: 'Christopher Nolan',
        cast: ['Leonardo DiCaprio'],
    },
    {
        id: 'm',
        title: 'Марсианин',
        originalTitle: 'The Martian',
        year: 2015,
        contentType: 'movie',
        rating: 7.9,
        genres: ['sci-fi', 'drama', 'adventure'],
        moods: ['epic'],
        director: 'Ridley Scott',
        cast: ['Matt Damon'],
    },
    {
        id: 'c',
        title: 'Комедия',
        originalTitle: 'Comedy',
        year: 2015,
        contentType: 'movie',
        rating: 8.0,
        genres: ['comedy', 'drama'],
        moods: ['light-positive'],
        director: 'X',
        cast: [],
    },
    {
        id: 's',
        title: 'Тьма',
        originalTitle: 'Dark',
        year: 2017,
        contentType: 'tv-series',
        rating: 8.5,
        genres: ['sci-fi', 'drama'],
        moods: ['thoughtful'],
        director: '',
        cast: [],
    },
    {
        id: 'w',
        title: 'Гравитация',
        originalTitle: 'Gravity',
        year: 2013,
        contentType: 'movie',
        rating: 7.7,
        genres: ['sci-fi', 'drama'],
        moods: ['epic'],
        director: 'Alfonso Cuarón',
        cast: ['Sandra Bullock'],
        duration: 91,
    },
].map(m => ({ duration: 120, ...m }));

describe('Similar titles and taste', () => {
    const index = DB.map(slim);
    const byId = new Map(index.map(s => [s.id, s]));
    const keys = collectKeys(index);

    it('similar: same director and genres first, no series for a movie, no drama-only match, excluded left out', () => {
        const r = similar(index, byId, { id: 'i' }, ['w']);
        assert.strictEqual(r.of.title, 'Интерстеллар');
        const ids = r.movies.map(m => m.id);
        assert.deepStrictEqual(ids, ['n', 'm']);
        assert.strictEqual(r.movies[0].shared.director, 'Christopher Nolan');
        assert.throws(() => similar(index, byId, { id: 'nope' }, []), /No title/);
    });

    it('profile counts genres and people; suggest by taste prefers what fits', () => {
        const p = profileOf(byId, ['i', 'n', 'unknown']);
        assert.strictEqual(p.titles, 2);
        assert.strictEqual(p.genres['sci-fi'], 2);
        assert.strictEqual(p.people['christopher nolan'], 2);
        // by taste the sci-fi titles win over the comedy of the same rating
        const r = suggest(index, keys, { type: 'movie', count: 1, taste: p }, ['i', 'n'], () => 0);
        assert.ok(['m', 'w'].includes(r.movies[0].id), r.movies[0].id);
        // without the taste the better rated comedy comes first
        const plain = suggest(index, keys, { type: 'movie', count: 1 }, ['i', 'n'], () => 0);
        assert.strictEqual(plain.movies[0].id, 'c');
    });

    it('agent commands similar, tasteProfile, matches and suggest byTaste', async () => {
        const calls = [];
        const ctx = {
            tasteOn: true,
            search: {
                run: async (op, args, exclude) => {
                    calls.push({ op, args, exclude });
                    if (op === 'details') {
                        return args.ids.map(id => ({ id, genres: ['crime'], moods: [], countries: ['GB'], cast: [] }));
                    }
                    return op === 'suggest' ? { total: 0, movies: [] } : { titles: 1 };
                },
            },
            history: {
                statuses: () =>
                    new Map([
                        ['i', { status: 'watched', ts: 5 }],
                        ['x', { status: 'skipped', ts: 6 }],
                    ]),
                excluded: () => ['i', 'x'],
                add: async () => {},
            },
            household: {
                likedIds: () => ['n', 'i'],
                likes: () => [
                    { id: 'n', ts: 7 },
                    { id: 'i', ts: 4 },
                ],
                profiles: () => ['A', 'B'],
                matches: () => [{ id: 'n' }],
            },
        };
        await runCommand('similar', { id: 'i' }, ctx);
        assert.deepStrictEqual(calls[0], {
            op: 'similar',
            args: { id: 'i', limit: undefined, minRating: undefined },
            exclude: ['i', 'x'],
        });
        const taste = await runCommand('tasteProfile', {}, ctx);
        assert.deepStrictEqual(calls[1].args, { ids: ['n', 'i'] }, 'one signal per title, the like of n is newer');
        assert.deepStrictEqual(taste.basedOn, { watched: 1, liked: 1 });
        assert.deepStrictEqual(taste.genres, [{ genre: 'crime', titles: 2 }]);
        assert.deepStrictEqual(taste.countries, [{ country: 'GB', titles: 2 }]);
        await runCommand('suggest', { type: 'movie', byTaste: true }, ctx);
        assert.deepStrictEqual(calls[2].args, { type: 'movie', tasteIds: ['i', 'n'] });
        // switched off in the settings: no taste, the agent is told where to switch it on
        const off = { ...ctx, tasteOn: false };
        assert.strictEqual((await runCommand('tonight', {}, off)).off, true);
        await runCommand('suggest', { type: 'movie', byTaste: true }, off);
        assert.deepStrictEqual(calls[calls.length - 1].args, { type: 'movie' });
        assert.deepStrictEqual(await runCommand('matches', {}, ctx), { profiles: ['A', 'B'], matches: [{ id: 'n' }] });
    });
});
