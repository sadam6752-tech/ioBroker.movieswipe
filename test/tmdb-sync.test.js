'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    convert,
    createClient,
    run,
    settingsOf,
    load,
    saver,
    removeOtherLanguages,
    tmdbLanguage,
    runAll,
    clamp,
    MIN_INTERVAL_MS,
    RUN_LIMITS,
    DAY_LIMITS,
    daysBetween,
} = require('../scripts/tmdb-sync.cjs');

/** A fake TMDB: `pages` discover pages per year and kind, 20 titles each, details for every id */
function fakeTmdb({ pages = 2, status = () => 200 } = {}) {
    const calls = [];
    const fetch = async url => {
        const u = new URL(url);
        calls.push(u.pathname + u.search);
        const s = status(calls.length);
        const headers = { get: n => (n === 'retry-after' ? '2' : null) };
        if (s !== 200) {
            return { status: s, headers, json: async () => ({}) };
        }
        const m = u.pathname.match(/^\/3\/discover\/(movie|tv)$/);
        if (m) {
            const year = Number(u.searchParams.get(m[1] === 'tv' ? 'first_air_date_year' : 'primary_release_year'));
            const page = Number(u.searchParams.get('page'));
            const results = Array.from({ length: 20 }, (_, i) => ({
                id: year * 1000 + page * 20 + i,
                poster_path: '/p.jpg',
            }));
            return { status: 200, headers, json: async () => ({ results, total_pages: pages }) };
        }
        const d = u.pathname.match(/^\/3\/(movie|tv)\/(\d+)$/);
        const id = Number(d[2]);
        return {
            status: 200,
            headers,
            json: async () => ({
                id,
                title: `Film ${id}`,
                name: `Serie ${id}`,
                original_title: `Film ${id}`,
                original_name: `Serie ${id}`,
                release_date: '2024-05-01',
                first_air_date: '2023-01-01',
                overview: `Beschreibung ${id}`,
                genres: [{ id: 35 }],
                production_countries: [{ iso_3166_1: 'DE' }],
                origin_country: ['US'],
                runtime: 101,
                episode_run_time: [45],
                vote_average: 7.26,
                poster_path: '/p.jpg',
                credits: { crew: [{ job: 'Director', name: 'Regie' }], cast: [{ name: 'A' }, { name: 'B' }] },
            }),
        };
    };
    return { fetch, calls };
}

/** A clock that only moves when the client sleeps */
function clock() {
    const c = { t: 0, slept: [] };
    c.now = () => c.t;
    c.sleep = async ms => {
        c.slept.push(ms);
        c.t += ms;
    };
    return c;
}

const SETTINGS = settingsOf(
    ['--language', 'de', '--year-start', '2025', '--year-end', '2026', '--no-series'],
    new Date(2026, 5, 1),
);

describe('TMDB sync', () => {
    it('clamps the budgets of the settings to safe ranges', () => {
        assert.strictEqual(clamp(999999, RUN_LIMITS), RUN_LIMITS.max);
        assert.strictEqual(clamp(1, RUN_LIMITS), RUN_LIMITS.min);
        assert.strictEqual(clamp('', DAY_LIMITS), DAY_LIMITS.def);
        assert.strictEqual(settingsOf(['--daily-limit', '1000000']).dayLimit, DAY_LIMITS.max);
        assert.strictEqual(settingsOf(['--language', 'xx']).language, 'en-US');
    });

    it('converts movies and series to the database format', () => {
        const movie = convert(
            {
                id: 7,
                title: 'Der Grinch',
                original_title: 'The Grinch',
                release_date: '2018-11-08',
                overview: 'x',
                genres: [{ id: 16 }, { id: 10751 }],
                production_countries: [{ iso_3166_1: 'US' }, { iso_3166_1: 'FR' }],
                runtime: 86,
                vote_average: 7.04,
                poster_path: '/g.jpg',
                credits: {
                    crew: [{ job: 'Director', name: 'Yarrow Cheney' }],
                    cast: [{ name: 'Benedict Cumberbatch' }],
                },
            },
            'movie',
        );
        assert.deepStrictEqual(
            {
                id: movie.id,
                type: movie.contentType,
                genres: movie.genres,
                countries: movie.countries,
                director: movie.director,
                year: movie.year,
                rating: movie.rating,
            },
            {
                id: 'tmdb-7',
                type: 'cartoon',
                genres: ['family'],
                countries: ['US', 'FR'],
                director: 'Yarrow Cheney',
                year: 2018,
                rating: 7,
            },
        );
        assert.ok(movie.moods.includes('cozy'));
        const anime = convert(
            {
                id: 8,
                name: 'X',
                original_language: 'ja',
                first_air_date: '2020-01-01',
                genres: [{ id: 16 }],
                origin_country: ['JP'],
                poster_path: '/a.jpg',
                created_by: [{ name: 'Creator' }],
            },
            'tv',
        );
        assert.deepStrictEqual(
            [anime.id, anime.contentType, anime.director, anime.countries],
            ['tmdb-tv-8', 'anime', 'Creator', ['JP']],
        );
        assert.strictEqual(convert({ id: 9, title: 'no poster' }, 'movie'), null);
    });

    it('never sends more than 4 requests per second and stops at the run budget', async () => {
        const tmdb = fakeTmdb({ pages: 3 });
        const c = clock();
        const progress = load(fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-')), SETTINGS, () => {}).progress;
        const db = { movies: [] };
        const client = createClient({
            apiKey: 'k',
            progress,
            runLimit: 30,
            dayLimit: 1000,
            fetch: tmdb.fetch,
            sleep: c.sleep,
            now: c.now,
        });
        const result = await run({ settings: SETTINGS, progress, db, client, save: () => {}, log: () => {} });
        assert.strictEqual(result.stopped, 'budget');
        assert.strictEqual(tmdb.calls.length, 30);
        // 30 requests need at least 29 gaps of 250 ms
        assert.ok(c.t >= 29 * MIN_INTERVAL_MS, `took ${c.t} ms`);
        assert.ok(db.movies.length > 0);
        assert.ok(tmdb.calls.every(u => u.includes('api_key=k') && /language=de-DE/.test(u)));
    });

    it('counts the requests of the day across runs and stops at the daily budget', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
        const tmdb = fakeTmdb({ pages: 5 });
        const c = clock();
        const settings = { ...SETTINGS, dayLimit: 40, runLimit: 1000 };
        const save = saver(dir, SETTINGS.language);
        for (let i = 0; i < 3; i++) {
            const { progress, db } = load(dir, settings, () => {});
            const client = createClient({
                apiKey: 'k',
                progress,
                runLimit: 25,
                dayLimit: settings.dayLimit,
                fetch: tmdb.fetch,
                sleep: c.sleep,
                now: c.now,
            });
            await run({ settings, progress, db, client, save, log: () => {} });
        }
        // 25 + 15 + 0: the third run sends nothing
        assert.strictEqual(tmdb.calls.length, 40);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.tmdb-budget.json'), 'utf8')).requestsToday, 40);
    });

    it('goes on where the last run stopped and finishes the pass without duplicates', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
        const tmdb = fakeTmdb({ pages: 2 });
        const c = clock();
        const save = saver(dir, SETTINGS.language);
        let result;
        for (let i = 0; i < 6 && (!result || result.stopped !== 'done'); i++) {
            const { progress, db } = load(dir, SETTINGS, () => {});
            const client = createClient({
                apiKey: 'k',
                progress,
                runLimit: 50,
                dayLimit: 10000,
                fetch: tmdb.fetch,
                sleep: c.sleep,
                now: c.now,
            });
            result = await run({ settings: SETTINGS, progress, db, client, save, log: () => {} });
        }
        assert.strictEqual(result.stopped, 'done');
        const db = JSON.parse(fs.readFileSync(path.join(dir, 'movies-tmdb-de-DE.json'), 'utf8'));
        // 2 years x 2 pages x 20 titles, each once
        assert.strictEqual(db.movies.length, 80);
        assert.strictEqual(new Set(db.movies.map(m => m.id)).size, 80);
        assert.strictEqual(db.language, 'de-DE');
        const progress = JSON.parse(fs.readFileSync(path.join(dir, '.tmdb-progress-de-DE.json'), 'utf8'));
        assert.strictEqual(progress.complete, true);
    });

    it('waits for Retry-After on 429 and ends the run after three in a row', async () => {
        const c = clock();
        const progress = { requestsToday: 0 };
        let n = 0;
        const fetch = async () => {
            n++;
            return { status: n <= 1 ? 429 : 200, headers: { get: () => '2' }, json: async () => ({ ok: true }) };
        };
        const client = createClient({
            apiKey: 'k',
            progress,
            runLimit: 10,
            dayLimit: 10,
            fetch,
            sleep: c.sleep,
            now: c.now,
        });
        assert.deepStrictEqual(await client.get('/x', {}), { ok: true });
        assert.ok(c.slept.includes(2000));
        const always = createClient({
            apiKey: 'k',
            progress: { requestsToday: 0 },
            runLimit: 10,
            dayLimit: 10,
            fetch: async () => ({ status: 429, headers: { get: () => null }, json: async () => ({}) }),
            sleep: c.sleep,
            now: c.now,
        });
        await assert.rejects(always.get('/x', {}), e => e.rateLimit === true);
    });

    it('each language keeps its own database; the beta database becomes the one of its language', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
        const d = new Date();
        const p = n => String(n).padStart(2, '0');
        const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        // the single database of the betas, in English, with 1900 requests today
        fs.writeFileSync(
            path.join(dir, 'movies-tmdb.json'),
            JSON.stringify({ language: 'en-US', movies: [{ id: 'tmdb-1' }] }),
        );
        fs.writeFileSync(
            path.join(dir, '.tmdb-progress.json'),
            JSON.stringify({ filters: SETTINGS.filters, kinds: SETTINGS.kinds, requestsToday: 1900, day }),
        );
        // German: a database of its own, the requests of today stay counted
        const de = load(dir, SETTINGS, () => {});
        assert.deepStrictEqual(de.db.movies, []);
        assert.strictEqual(de.db.language, 'de-DE');
        assert.strictEqual(de.progress.requestsToday, 1900);
        assert.ok(!fs.existsSync(path.join(dir, 'movies-tmdb.json')));
        assert.ok(fs.existsSync(path.join(dir, 'movies-tmdb-en-US.json')));
        saver(dir, 'de-DE')({ ...de.progress, requestsToday: 1950 }, { ...de.db, movies: [{ id: 'tmdb-2' }] });
        // English again: its database is back, the budget is shared
        const en = load(dir, { ...SETTINGS, language: 'en-US' }, () => {});
        assert.deepStrictEqual(
            en.db.movies.map(m => m.id),
            ['tmdb-1'],
        );
        assert.strictEqual(en.progress.requestsToday, 1950);
        assert.deepStrictEqual(
            load(dir, SETTINGS, () => {}).db.movies.map(m => m.id),
            ['tmdb-2'],
        );
    });

    it('removes the databases of the other languages when asked to', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
        for (const name of [
            'movies-tmdb-de-DE.json',
            '.tmdb-progress-de-DE.json',
            'movies-tmdb-ru-RU.json',
            '.tmdb-progress-ru-RU.json',
            '.tmdb-budget.json',
            'movies-poiskkino.json',
        ]) {
            fs.writeFileSync(path.join(dir, name), '{}');
        }
        assert.deepStrictEqual(removeOtherLanguages(dir, 'de-DE'), ['movies-tmdb-ru-RU.json']);
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), [
            '.tmdb-budget.json',
            '.tmdb-progress-de-DE.json',
            'movies-poiskkino.json',
            'movies-tmdb-de-DE.json',
        ]);
        assert.strictEqual(tmdbLanguage('zh-cn'), 'zh-CN');
        assert.strictEqual(tmdbLanguage(''), 'en-US');
        // the adapter passes TMDB codes (--extra-languages de-DE): they must stay, not turn into English
        assert.strictEqual(tmdbLanguage('de-DE'), 'de-DE');
        assert.strictEqual(tmdbLanguage('zh-CN'), 'zh-CN');
        assert.strictEqual(tmdbLanguage('ru_RU'), 'ru-RU');
        assert.strictEqual(tmdbLanguage('de-AT'), 'de-DE');
        assert.strictEqual(tmdbLanguage('xx'), 'en-US');
    });
    it('loads the titles of the main database in further languages, each with the budget of a run', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
        const base = fakeTmdb({ pages: 1 });
        // the answer in the asked language
        const fetch = async url => {
            const res = await base.fetch(url);
            const lang = new URL(url).searchParams.get('language');
            const json = await res.json();
            return { ...res, json: async () => ({ ...json, title: `${lang} ${json.title}` }) };
        };
        const c = clock();
        const settings = settingsOf(
            [
                '--language',
                'de',
                '--extra-languages',
                'ru,de',
                '--year-start',
                '2025',
                '--year-end',
                '2026',
                '--no-series',
                '--max-requests',
                '50',
            ],
            new Date(2026, 5, 1),
        );
        assert.deepStrictEqual(settings.extraLanguages, ['ru-RU']);
        const lines = [];
        const go = () =>
            runAll({ dir, settings, apiKey: 'k', fetch, sleep: c.sleep, now: c.now, log: l => lines.push(l) });

        // one run: the main language needs 2 lists + 40 titles, Russian its own 40 of another 50
        const first = await go();
        assert.strictEqual(first.total, 40);
        assert.deepStrictEqual(first.extras, [{ language: 'ru-RU', total: 40, missing: 0 }]);
        assert.strictEqual(base.calls.length, 82);
        // second run: German is complete for today, Russian too
        await go();
        assert.strictEqual(base.calls.length, 82);
        const ru = JSON.parse(fs.readFileSync(path.join(dir, 'movies-tmdb-ru-RU.json'), 'utf8'));
        assert.strictEqual(ru.language, 'ru-RU');
        assert.ok(ru.movies.every(m => m.title.startsWith('ru-RU ')));
        const de = JSON.parse(fs.readFileSync(path.join(dir, 'movies-tmdb-de-DE.json'), 'utf8'));
        assert.ok(de.movies.every(m => m.title.startsWith('de-DE ')));
        assert.deepStrictEqual(ru.movies.map(m => m.id).sort(), de.movies.map(m => m.id).sort());
        // the requests of today count both languages, the progress names the language
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.tmdb-budget.json'), 'utf8')).requestsToday, 82);
        assert.ok(lines.includes('  Language ru-RU: 40/40 titles'));
        // the gap of 250 ms holds across the languages
        assert.ok(c.t >= 81 * MIN_INTERVAL_MS);
    });

    it('checks all years again once a week and finds a title an earlier pass missed', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
        const settings = settingsOf(
            ['--language', 'de', '--year-start', '2023', '--year-end', '2026', '--no-series'],
            new Date(2026, 5, 1),
        );
        const tmdb = fakeTmdb({ pages: 1 });
        const c = clock();
        const go = async () => {
            const lines = [];
            const { progress, db } = load(dir, settings, l => lines.push(l));
            const client = createClient({
                apiKey: 'k',
                progress,
                runLimit: 1000,
                dayLimit: 10000,
                fetch: tmdb.fetch,
                sleep: c.sleep,
                now: c.now,
            });
            const result = await run({
                settings,
                progress,
                db,
                client,
                save: saver(dir, settings.language),
                log: l => lines.push(l),
            });
            return { result, lines };
        };
        await go();
        const files = {
            db: path.join(dir, 'movies-tmdb-de-DE.json'),
            progress: path.join(dir, '.tmdb-progress-de-DE.json'),
        };
        const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
        assert.strictEqual(read(files.db).movies.length, 80);
        // a gap of an earlier pass in 2023, the day refresh was yesterday
        const db = read(files.db);
        db.movies = db.movies.filter(m => m.id !== 'tmdb-2023025');
        fs.writeFileSync(files.db, JSON.stringify(db));
        const progress = read(files.progress);
        progress.refreshDay = '2000-01-01';
        fs.writeFileSync(files.progress, JSON.stringify(progress));
        // the full check of this week is done: only 2025 and 2026 are refreshed, the gap stays
        await go();
        assert.strictEqual(read(files.db).movies.length, 79);
        // a week later: all years again, the gap is closed
        const p2 = read(files.progress);
        p2.refreshDay = '2000-01-01';
        p2.fullPassDay = '2000-01-01';
        fs.writeFileSync(files.progress, JSON.stringify(p2));
        const { lines } = await go();
        assert.ok(lines.some(l => l.startsWith('Checking all years again (2023-2026)')));
        assert.ok(lines.includes('✓ All years checked again (1 new titles)'));
        assert.strictEqual(read(files.db).movies.length, 80);
        assert.notStrictEqual(read(files.progress).fullPassDay, '2000-01-01');
        assert.strictEqual(read(files.progress).refreshing, false);
    });

    it('a refresh stopped by the budget goes on in the next run, also on another day', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmdb-'));
        const progress = {
            filters: SETTINGS.filters,
            kinds: SETTINGS.kinds,
            kindIndex: 0,
            year: 2025,
            page: 3,
            queue: [],
            complete: true,
            refreshing: true,
            refreshDay: '2000-01-01',
            refreshFrom: 1900,
            fullPassDay: '2000-01-01',
        };
        fs.writeFileSync(path.join(dir, '.tmdb-progress-de-DE.json'), JSON.stringify(progress));
        const loaded = load(dir, SETTINGS, () => {}).progress;
        assert.strictEqual(loaded.year, 2025);
        assert.strictEqual(loaded.page, 3);
        assert.strictEqual(loaded.refreshFrom, 1900);
    });

    it('counts the days between two dates', () => {
        assert.strictEqual(daysBetween('2026-12-03', '2026-12-10'), 7);
        assert.strictEqual(daysBetween('', '2026-12-10'), Infinity);
        assert.strictEqual(daysBetween(undefined, '2026-12-10'), Infinity);
    });
});
