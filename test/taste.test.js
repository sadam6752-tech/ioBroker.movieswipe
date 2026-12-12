'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { slim, collectKeys, tonight, details, profileFrom, titleKeys } = require('../lib/movie-search');
const { signalsOf, watchStats, tonightFor, periodOf } = require('../lib/taste');
const { Household, ANON } = require('../lib/household');

const DAY = 24 * 60 * 60 * 1000;

function movie(id, extra) {
    return {
        id,
        title: `T${id}`,
        originalTitle: `O${id}`,
        year: 2020,
        contentType: 'movie',
        rating: 7.5,
        duration: 110,
        genres: ['thriller'],
        moods: [],
        countries: ['США'],
        director: 'Someone',
        cast: [],
        ...extra,
    };
}

const DB = [
    movie('w1', { genres: ['sci-fi', 'drama'], director: 'Denis Villeneuve', countries: ['Великобритания'], year: 2016 }),
    movie('w2', { genres: ['sci-fi', 'thriller'], director: 'Denis Villeneuve', countries: ['США'], year: 2021 }),
    movie('w3', { genres: ['thriller', 'crime'], director: 'Bong Joon-ho', countries: ['Южная Корея'], year: 2019 }),
    movie('s1', { genres: ['crime', 'drama'], contentType: 'tv-series', duration: 50, year: 2022 }),
    // candidates
    movie('c1', { genres: ['sci-fi'], director: 'Denis Villeneuve', rating: 8.0, year: 2024 }),
    movie('c2', { genres: ['sci-fi'], director: 'Denis Villeneuve', rating: 7.9, year: 2010 }),
    movie('c3', { genres: ['thriller', 'crime'], countries: ['Южная Корея'], rating: 7.8 }),
    movie('c4', { genres: ['comedy'], rating: 9.0 }),
    movie('c5', { genres: ['sci-fi'], rating: 7.0, duration: 30 }),
];

describe('Taste: statistic, profile and tonight', () => {
    const index = DB.map(slim);
    const byId = new Map(index.map(s => [s.id, s]));
    const keys = collectKeys(index);

    it('details and a weighted profile: directors, countries, genres', () => {
        const d = details(byId, ['w1', 'w2', 'nope']);
        assert.deepStrictEqual(
            d.map(x => x.id),
            ['w1', 'w2'],
        );
        assert.deepStrictEqual(d[0].countries, ['GB']);
        const p = profileFrom([
            { s: d[0], w: 1 },
            { s: d[1], w: 0.5 },
        ]);
        assert.strictEqual(p.titles, 1.5);
        assert.strictEqual(p.directors['denis villeneuve'], 1.5);
        assert.deepStrictEqual(p.countries, { GB: 1, US: 0.5 });
        assert.strictEqual(p.genres['sci-fi'], 1.5);
    });

    it('tonight: fits the taste, not two of the same director, with the reasons; leaves out short movies', () => {
        const watched = details(byId, ['w1', 'w2', 'w3']);
        const counts = profileFrom(watched.map(s => ({ s })));
        const taste = { ...counts, counts };
        const res = tonight(index, keys, { taste, count: 3 }, ['w1', 'w2', 'w3', 's1'], () => 0);
        const ids = res.movies.map(m => m.id);
        assert.strictEqual(ids[0], 'c1', 'Villeneuve, sci-fi, new and well rated');
        assert.ok(!ids.includes('c2') || ids.indexOf('c2') === 2, 'the second Villeneuve is not right after the first');
        assert.ok(ids.includes('c3'), 'the Korean crime thriller');
        assert.ok(!ids.includes('c5'), 'a 30 minute movie is no evening');
        assert.deepStrictEqual(res.movies[0].why.director, { name: 'Denis Villeneuve', titles: 2 });
        assert.deepStrictEqual(res.movies[0].why.genres[0], { genre: 'sci-fi', titles: 2 });
        const korean = res.movies.find(m => m.id === 'c3');
        assert.deepStrictEqual(korean.why.country, { country: 'KR', titles: 1 });
        // without a taste: the best rated
        assert.strictEqual(tonight(index, keys, { count: 1 }, [], () => 0).movies[0].id, 'c4');
        // watched under the id of the other database (title and year), liked before: marked
        const other = tonight(
            index,
            keys,
            { taste, count: 5, excludeTitles: titleKeys({ title: 'Tc3', year: 2020 }), likedTitles: ['oc1|2024'] },
            ['w1', 'w2', 'w3', 's1'],
            () => 0,
        );
        assert.ok(!other.movies.some(m => m.id === 'c3'));
        assert.strictEqual(other.movies.find(m => m.id === 'c1').liked, true);
        assert.strictEqual(other.movies.find(m => m.id === 'c4').liked, undefined);
    });

    it('tonight mixes movies and series: at most half are series, unless a type is asked', () => {
        const many = [
            ...[1, 2, 3, 4, 5].map(i =>
                movie(`tv${i}`, { contentType: 'tv-series', genres: [`g${i}`], rating: 9, duration: 30 }),
            ),
            movie('m1', { genres: ['h1'], rating: 7 }),
            movie('m2', { genres: ['h2'], rating: 6.9 }),
            movie('m3', { genres: ['h3'], rating: 6.8 }),
        ].map(slim);
        const k = collectKeys(many);
        const five = tonight(many, k, { count: 5 }, [], () => 0).movies;
        assert.strictEqual(five.filter(m => m.type === 'tv-series').length, 2);
        assert.strictEqual(tonight(many, k, { count: 3 }, [], () => 0).movies.filter(m => m.type === 'tv-series').length, 1);
        const series = tonight(many, k, { count: 5, type: 'series' }, [], () => 0).movies;
        assert.strictEqual(series.length, 5);
        // no movies left: series fill the evening
        const onlySeries = tonight(many, k, { count: 5 }, ['m1', 'm2', 'm3'], () => 0).movies;
        assert.strictEqual(onlySeries.length, 5);
    });

    it('periods: this year, a year, all, from/to, days', () => {
        const now = new Date(2026, 11, 4, 20, 0).getTime();
        assert.strictEqual(periodOf({}, now).label, '2026');
        assert.strictEqual(periodOf({}, now).from, new Date(2026, 0, 1).getTime());
        assert.strictEqual(periodOf({ year: 2025 }, now).to, new Date(2026, 0, 1).getTime() - 1);
        assert.strictEqual(periodOf({ year: 'all' }, now).from, 0);
        assert.strictEqual(periodOf({ from: '2026-11-01' }, now).from, new Date(2026, 10, 1).getTime());
        assert.strictEqual(periodOf({ days: 30 }, now).from, now - 30 * DAY);
    });

    function context(extra = {}) {
        const now = new Date(2026, 11, 4, 20, 0).getTime();
        const added = [];
        const searched = [];
        const ctx = {
            now,
            added,
            searched,
            search: {
                run: async (op, args, exclude) => {
                    searched.push({ op, args, exclude });
                    if (op === 'details') {
                        return details(byId, args.ids);
                    }
                    if (op === 'tonight') {
                        return tonight(index, keys, args, exclude, () => 0);
                    }
                },
            },
            history: {
                statuses: () =>
                    new Map([
                        ['w1', { status: 'watched', ts: now - 400 * DAY }],
                        ['w2', { status: 'watched', ts: now - 10 * DAY }],
                        ['x', { status: 'skipped', ts: now - 5 * DAY }],
                    ]),
                excluded: () => ['x'],
                add: async movies => added.push(...movies.map(m => m.id)),
            },
            household: {
                likes: () => [
                    { id: 'w3', ts: now - 2 * DAY },
                    { id: 'w2', ts: now - 1 * DAY },
                ],
                dislikedIds: () => ['c4'],
                dislikes: () => [
                    { id: 'c4', ts: now - 3 * DAY },
                    { id: 'w2', ts: now - 4 * DAY },
                ],
            },
            lampaSync: { marks: () => [{ id: 's1', list: 'viewed', ts: now - 20 * DAY }] },
            ...extra,
        };
        return ctx;
    }

    it('signals: one per title, watched before liked, Lampa lists', () => {
        const s = signalsOf(context());
        assert.deepStrictEqual(
            s.map(x => [x.id, x.kind]),
            [
                ['w3', 'liked'],
                ['w2', 'watched'],
                ['s1', 'lampa-viewed'],
                ['w1', 'watched'],
            ],
        );
    });

    it('watchStats: this year by default, watched and liked apart, hours of watched movies only', async () => {
        const ctx = context();
        const all = await watchStats(ctx, {}, ctx.now);
        assert.strictEqual(all.period, '2026');
        assert.strictEqual(all.titles, 3, 'w1 was last year');
        assert.strictEqual(all.watched, 2);
        assert.strictEqual(all.liked, 1);
        assert.deepStrictEqual(all.types, { movie: 2, series: 1 });
        assert.strictEqual(all.movieHours, 1.8, 'w2: 110 minutes; the series and the like do not count');
        assert.deepStrictEqual(all.countries[0], { country: 'US', titles: 2 });
        assert.deepStrictEqual(
            all.decades.map(d => d.decade),
            ['2020s', '2010s'],
        );
        assert.strictEqual(all.list[0].how, 'liked');
        assert.deepStrictEqual(all.years, [2026, 2025]);
        assert.ok(all.note, 'few titles');
        const watched = await watchStats(ctx, { kind: 'watched', days: 15 }, ctx.now);
        assert.deepStrictEqual(
            watched.list.map(t => t.id),
            ['w2'],
        );
        // not wanted: disliked in the app (c4); x was skipped but is not in the database; w2 was watched
        assert.deepStrictEqual(
            all.dislikedList.map(t => [t.id, t.how]),
            [['c4', 'disliked']],
        );
        assert.strictEqual(all.disliked, 1);
        const last = await watchStats(ctx, { year: 2025 }, ctx.now);
        assert.strictEqual(last.titles, 1, 'w1 was watched 400 days ago');
    });

    it('tonight: leaves out watched, disliked and skipped titles and notes the suggestions', async () => {
        const ctx = context();
        const res = await tonightFor(ctx, { count: 2 }, ctx.now);
        const call = ctx.searched.find(c => c.op === 'tonight');
        for (const id of ['x', 'w1', 'w2', 's1', 'c4']) {
            assert.ok(call.exclude.includes(id), id);
        }
        assert.ok(!call.exclude.includes('w3'), 'a liked title may come again');
        assert.ok(call.args.taste.titles > 0);
        assert.deepStrictEqual(res.basedOn, { watched: 3, liked: 1 }, 'the taste looks at all time');
        assert.deepStrictEqual(ctx.added, res.movies.map(m => m.id));
        assert.ok(res.movies[0].why);
    });
});

describe('Likes without a name', () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-taste-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    function adapter() {
        return {
            namespace: 'movieswipe.0',
            systemLanguage: 'en',
            log: { info() {}, debug() {}, warn() {}, error() {} },
            async setObjectNotExistsAsync() {},
            async setStateAsync() {},
            async setStateChangedAsync() {},
            async writeFileAsync() {},
            async fileExistsAsync() {
                return false;
            },
        };
    }

    it('count for the taste with the switch on, never for names or matches; favorites upload once', async () => {
        let on = false;
        const matches = [];
        const h = new Household(adapter(), dir, { tasteOn: () => on, onMatch: m => matches.push(m) });
        await h.init();
        const m = { id: 'kp-1', title: 'A', year: 2020 };
        await assert.rejects(h.vote('', m, 'like'), /adapter settings/);
        await assert.rejects(h.upload([{ id: 'kp-2', ts: 5 }]), /adapter settings/);
        on = true;
        await h.vote('', m, 'like', 1000);
        await h.vote('Anna', m, 'like', 2000);
        assert.deepStrictEqual(h.profiles(), ['Anna']);
        assert.strictEqual(matches.length, 0, 'the app without a name is no second person');
        assert.deepStrictEqual(await h.upload([{ id: 'kp-2', ts: 5 }, { id: 'kp-1', ts: 6 }, { id: '' }], 3000), {
            added: 1,
        });
        assert.deepStrictEqual(
            h.likes().map(e => e.id),
            ['kp-1', 'kp-2'],
        );
        assert.strictEqual(h.data.votes['kp-1'][ANON].ts, 1000, 'an earlier swipe stays');
        assert.deepStrictEqual(h.pending('Bob', 50, 3000).map(p => p.by), [['Anna']]);
        await h.vote('', { id: 'kp-3' }, 'dislike', 4000);
        assert.deepStrictEqual(h.dislikedIds(), ['kp-3']);
    });
});
