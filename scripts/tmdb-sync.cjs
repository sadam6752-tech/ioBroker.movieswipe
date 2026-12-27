#!/usr/bin/env node

/**
 * TMDB sync: builds the movie database from The Movie Database, in the language the adapter chose.
 *
 * TMDB has no daily quota but a rate limit (about 40-50 requests per second per IP). This script stays far below
 * it and below the budgets of the settings, whatever they say:
 * - one request at a time, at least 250 ms apart (at most 4 per second);
 * - a budget per run and a budget per day (both clamped to safe ranges), counted in the progress file;
 * - an answer 429 waits for Retry-After; three 429 in a row end the run (the progress is kept);
 * - a lost connection is tried again after 5, 15 and 30 s, then the run ends (the progress is kept).
 *
 * Every run goes on where the last one stopped: first the lists of popular titles year by year (discover), then
 * the details of each new title (title, description, director, cast, countries). When everything is loaded, a run
 * refreshes the last two years once a day, and once a week all years: titles of older years that reach the minimum
 * of votes or rating later, and gaps of an earlier pass, are found too. A refresh that the budget stops goes on in
 * the next run.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { countryCodes } = require('../lib/countries');
const { mapGenresToMoods } = require('./poiskkino-sync.cjs');
const { RETRY_DELAYS, isNetworkError } = require('./net-error.cjs');

const API = 'https://api.themoviedb.org/3';
const IMAGE = 'https://image.tmdb.org/t/p';
/** at most 4 requests per second, one at a time */
const MIN_INTERVAL_MS = 250;
/** TMDB serves at most 500 pages of a list */
const MAX_PAGES = 500;
/** safe ranges of the budgets, whatever the settings say */
const RUN_LIMITS = { min: 50, max: 5000, def: 2000 };
const DAY_LIMITS = { min: 100, max: 20000, def: 10000 };
const MAX_429 = 3;
/** the database is written every this many new titles */
const SAVE_EVERY = 50;
/** the requests of today, for every language together */
const BUDGET_FILE = '.tmdb-budget.json';
/** all years are checked again every this many days */
const FULL_PASS_DAYS = 7;

/** TMDB language codes of the app languages */
const LANGUAGES = {
    en: 'en-US',
    de: 'de-DE',
    ru: 'ru-RU',
    pt: 'pt-PT',
    nl: 'nl-NL',
    fr: 'fr-FR',
    it: 'it-IT',
    es: 'es-ES',
    pl: 'pl-PL',
    uk: 'uk-UA',
    'zh-cn': 'zh-CN',
};

/** TMDB genre ids -> our genres (movies and series share most ids) */
const GENRES = {
    28: ['action'],
    12: ['adventure'],
    35: ['comedy'],
    80: ['crime'],
    99: ['documentary'],
    18: ['drama'],
    10751: ['family'],
    14: ['fantasy'],
    36: ['historical'],
    27: ['horror'],
    10402: ['music'],
    9648: ['mystery'],
    10749: ['romance'],
    878: ['sci-fi'],
    53: ['thriller'],
    10752: ['war'],
    37: ['western'],
    10759: ['action', 'adventure'],
    10762: ['kids'],
    10764: ['reality'],
    10765: ['sci-fi', 'fantasy'],
    10766: ['melodrama'],
    10767: ['talk-show'],
    10768: ['war'],
};
const ANIMATION = 16;

/**
 * A number within a range
 *
 * @param {unknown} value value of the settings
 * @param {{ min: number, max: number, def: number }} range range and default
 * @returns {number} clamped value
 */
function clamp(value, range) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
        return range.def;
    }
    return Math.min(range.max, Math.max(range.min, Math.round(n)));
}

/**
 * The local calendar day
 *
 * @param {Date} [date] date
 * @returns {string} YYYY-MM-DD
 */
function today(date = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/**
 * Days from one day to another
 *
 * @param {string | undefined} from YYYY-MM-DD (none: very long ago)
 * @param {string} to YYYY-MM-DD
 * @returns {number} whole days
 */
function daysBetween(from, to) {
    const t = Date.parse(`${to}T00:00:00Z`);
    const f = Date.parse(`${from}T00:00:00Z`);
    return Number.isFinite(f) && Number.isFinite(t) ? Math.round((t - f) / 86400000) : Infinity;
}

/**
 * Converts a TMDB title (details with credits) to a movie of the database
 *
 * @param {Record<string, unknown>} item details of TMDB
 * @param {'movie' | 'tv'} kind movie or series
 * @returns {Record<string, unknown> | null} movie, null without poster
 */
function convert(item, kind) {
    if (!item || !item.poster_path) {
        return null;
    }
    const ids = (item.genres || []).map(g => g.id);
    const genres = [...new Set(ids.flatMap(id => GENRES[id] || []))];
    const animated = ids.includes(ANIMATION);
    const japanese = item.original_language === 'ja';
    let contentType = kind === 'tv' ? 'tv-series' : 'movie';
    if (animated) {
        contentType = japanese ? 'anime' : kind === 'tv' ? 'animated-series' : 'cartoon';
    }
    const date = kind === 'tv' ? item.first_air_date : item.release_date;
    const crew = (item.credits && item.credits.crew) || [];
    const director = (crew.find(c => c.job === 'Director') || {}).name || ((item.created_by || [])[0] || {}).name || '';
    const countries =
        kind === 'tv' ? item.origin_country || [] : (item.production_countries || []).map(c => c.iso_3166_1);
    const runtime = kind === 'tv' ? (item.episode_run_time || [])[0] : item.runtime;
    return {
        id: kind === 'tv' ? `tmdb-tv-${item.id}` : `tmdb-${item.id}`,
        title: (kind === 'tv' ? item.name : item.title) || '',
        originalTitle: (kind === 'tv' ? item.original_name : item.original_title) || '',
        year: parseInt(String(date || '').slice(0, 4), 10) || 0,
        description: item.overview || '',
        genres,
        moods: mapGenresToMoods(genres),
        countries: countryCodes(countries),
        contentType,
        rating: Math.round((item.vote_average || 0) * 10) / 10,
        duration: runtime || 0,
        director,
        cast: ((item.credits && item.credits.cast) || []).slice(0, 5).map(c => c.name),
        poster: `${IMAGE}/w500${item.poster_path}`,
        backdrop: item.backdrop_path ? `${IMAGE}/w1280${item.backdrop_path}` : `${IMAGE}/w500${item.poster_path}`,
    };
}

/**
 * A TMDB client that never exceeds the rate and the budgets
 *
 * @param {object} options options
 * @param {string} options.apiKey API key (v3)
 * @param {Record<string, unknown>} options.progress progress (requestsToday, day)
 * @param {number} options.runLimit requests of this run
 * @param {number} options.dayLimit requests of the day
 * @param {(url: string) => Promise<{ status: number, headers: { get: (n: string) => string | null }, json: () => Promise<unknown> }>} options.fetch fetch
 * @param {(ms: number) => Promise<void>} options.sleep waits
 * @param {() => number} options.now clock
 * @param {{ last: number }} [options.pace] time of the last request, shared by the clients of one run
 * @param {number[]} [options.retryDelays] waits before further attempts after a lost connection (none by default)
 * @returns {{ get: (path: string, params: Record<string, string>) => Promise<unknown>, used: () => number, left: () => number }} client
 */
function createClient({
    apiKey,
    progress,
    runLimit,
    dayLimit,
    fetch,
    sleep,
    now,
    pace = { last: 0 },
    retryDelays = [],
}) {
    let used = 0;
    // clients of one run share the time of the last request: the gap holds across the languages too
    const state = pace;
    const left = () => Math.max(0, Math.min(runLimit - used, dayLimit - progress.requestsToday));
    return {
        used: () => used,
        left,
        async get(apiPath, params) {
            let lost = 0;
            for (let attempt = 0; ;) {
                if (left() <= 0) {
                    throw Object.assign(new Error('request budget used up'), { budget: true });
                }
                const wait = state.last + MIN_INTERVAL_MS - now();
                if (wait > 0) {
                    await sleep(wait);
                }
                state.last = now();
                used++;
                progress.requestsToday++;
                const url = new URL(`${API}${apiPath}`);
                url.searchParams.set('api_key', apiKey);
                for (const [k, v] of Object.entries(params)) {
                    url.searchParams.set(k, v);
                }
                let res;
                let body;
                try {
                    res = await fetch(url.toString());
                    if (res.status >= 500) {
                        throw new Error(`TMDB answered ${res.status}`);
                    }
                    // the connection can also break while the answer is loading
                    body = res.status >= 200 && res.status < 300 ? await res.json() : null;
                } catch (error) {
                    if (!isNetworkError(error)) {
                        throw error;
                    }
                    if (lost >= retryDelays.length) {
                        throw Object.assign(error, { network: true });
                    }
                    await sleep(retryDelays[lost++]);
                    continue;
                }
                if (res.status === 429) {
                    if (++attempt >= MAX_429) {
                        throw Object.assign(new Error('TMDB rate limit answered three times'), { rateLimit: true });
                    }
                    const retry = Number(res.headers.get('retry-after')) || 10;
                    await sleep(Math.min(60, retry) * 1000);
                    continue;
                }
                if (res.status === 401) {
                    throw Object.assign(new Error('invalid TMDB API key'), { fatal: true });
                }
                if (res.status === 404) {
                    return null;
                }
                if (res.status < 200 || res.status >= 300) {
                    throw new Error(`TMDB answered ${res.status}`);
                }
                return body;
            }
        },
    };
}

/**
 * The progress of a new pass
 *
 * @param {Record<string, unknown>} settings settings of the run
 * @returns {Record<string, unknown>} progress
 */
function freshProgress(settings) {
    return {
        filters: settings.filters,
        language: settings.language,
        kinds: settings.kinds,
        kindIndex: 0,
        year: settings.yearEnd,
        page: 1,
        queue: [],
        complete: false,
        refreshDay: '',
        refreshFrom: 0,
        refreshing: false,
        fullPassDay: '',
        requestsToday: 0,
        day: today(),
    };
}

/**
 * One run: discover and load details until the work or the budget is done
 *
 * @param {object} ctx context
 * @param {Record<string, unknown>} ctx.settings language, years, filters, kinds, budgets
 * @param {Record<string, unknown>} ctx.progress progress (changed in place)
 * @param {{ movies: object[] }} ctx.db database (changed in place)
 * @param {ReturnType<typeof createClient>} ctx.client TMDB client
 * @param {(progress: Record<string, unknown>, db: object, final: boolean) => void} ctx.save writes progress and database
 * @param {(line: string) => void} ctx.log output
 * @returns {Promise<{ added: number, stopped: string }>} result
 */
async function run({ settings, progress, db, client, save, log }) {
    const known = new Set(db.movies.map(m => m.id));
    const queued = new Set(progress.queue.map(q => `${q.kind}:${q.id}`));
    let added = 0;
    let stopped = 'done';
    const fromYear = () => (progress.complete ? progress.refreshFrom : settings.yearStart);
    try {
        for (;;) {
            if (progress.queue.length) {
                const next = progress.queue[0];
                const details = await client.get(`/${next.kind}/${next.id}`, {
                    language: settings.language,
                    append_to_response: 'credits',
                });
                progress.queue.shift();
                const movie = convert(details, next.kind);
                if (movie && !known.has(movie.id)) {
                    db.movies.push(movie);
                    known.add(movie.id);
                    added++;
                    if (added % SAVE_EVERY === 0) {
                        save(progress, db, false);
                        log(`✓ Saved ${added} new movies (total: ${db.movies.length})`);
                    }
                }
                if (client.used() % 25 === 0) {
                    log(
                        `Progress: ${client.used()}/${client.used() + client.left()} requests, total: ${db.movies.length} movies`,
                    );
                    log(`  Requests today [key tmdb]: ${progress.requestsToday}/${settings.dayLimit}`);
                }
                continue;
            }
            if (progress.kindIndex >= progress.kinds.length || progress.year < fromYear()) {
                // the pass is over
                if (!progress.complete) {
                    progress.complete = true;
                    progress.fullPassDay = today();
                    log('✓ All titles of the year range are loaded');
                } else if (progress.refreshing && progress.refreshFrom <= settings.yearStart) {
                    progress.fullPassDay = today();
                    log(`✓ All years checked again (${added} new titles)`);
                }
                progress.refreshing = false;
                progress.refreshDay = today();
                break;
            }
            const kind = progress.kinds[progress.kindIndex];
            const answer = await client.get(`/discover/${kind}`, {
                language: settings.language,
                sort_by: 'vote_count.desc',
                include_adult: 'false',
                'vote_count.gte': String(settings.minVotes),
                'vote_average.gte': String(settings.minRating),
                [kind === 'tv' ? 'first_air_date_year' : 'primary_release_year']: String(progress.year),
                page: String(progress.page),
            });
            const results = (answer && answer.results) || [];
            for (const r of results) {
                const id = kind === 'tv' ? `tmdb-tv-${r.id}` : `tmdb-${r.id}`;
                const key = `${kind}:${r.id}`;
                if (!known.has(id) && !queued.has(key) && r.poster_path) {
                    progress.queue.push({ kind, id: r.id });
                    queued.add(key);
                }
            }
            log(`Received ${results.length} movies`);
            const pages = Math.min(MAX_PAGES, (answer && answer.total_pages) || 0);
            if (progress.page < pages) {
                progress.page++;
            } else {
                // next year, then the next kind
                progress.page = 1;
                progress.year--;
                if (progress.year < fromYear()) {
                    progress.kindIndex++;
                    progress.year = settings.yearEnd;
                }
            }
        }
    } catch (e) {
        if (e.budget) {
            stopped = 'budget';
        } else if (e.rateLimit) {
            stopped = 'rate';
            log(`⚠️  ${e.message}: the next run goes on`);
        } else if (e.network) {
            stopped = 'network';
            log(`⚠️  Connection to TMDB lost (${e.message}): the next run goes on`);
        } else {
            save(progress, db, true);
            throw e;
        }
    }
    save(progress, db, true);
    return { added, stopped };
}

/**
 * A further language: the titles of the main database, loaded once more in this language by their ids (no lists,
 * one request per title). Titles the main database no longer has are dropped.
 *
 * @param {object} ctx context
 * @param {string} ctx.language TMDB language (ru-RU …)
 * @param {{ movies: object[] }} ctx.main database of the main language
 * @param {{ language?: string, movies: object[] }} ctx.db database of this language (changed in place)
 * @param {ReturnType<typeof createClient>} ctx.client TMDB client with the share of this language
 * @param {(db: object) => void} ctx.save writes the database of this language
 * @param {(line: string) => void} ctx.log output
 * @returns {Promise<{ added: number, missing: number, stopped: string }>} result
 */
async function runExtra({ language, main, db, client, save, log }) {
    const wanted = new Set(main.movies.map(m => m.id));
    db.movies = db.movies.filter(m => wanted.has(m.id));
    db.language = language;
    db.source = 'tmdb';
    const have = new Set(db.movies.map(m => m.id));
    const missing = main.movies.filter(m => !have.has(m.id));
    let added = 0;
    let stopped = 'done';
    try {
        for (const m of missing) {
            const match = /^tmdb-(tv-)?(\d+)$/.exec(m.id);
            if (!match) {
                continue;
            }
            const kind = match[1] ? 'tv' : 'movie';
            const details = await client.get(`/${kind}/${match[2]}`, { language, append_to_response: 'credits' });
            // a title TMDB does not answer for keeps the text of the main language: no request for it again
            db.movies.push(convert(details, kind) || m);
            added++;
            if (added % SAVE_EVERY === 0) {
                save(db);
            }
            if (added % 25 === 0) {
                log(`Language ${language}: ${db.movies.length}/${main.movies.length} titles`);
            }
        }
    } catch (e) {
        if (e.budget) {
            stopped = 'budget';
        } else if (e.rateLimit) {
            stopped = 'rate';
            log(`⚠️  ${e.message}: the next run goes on`);
        } else if (e.network) {
            stopped = 'network';
            log(`⚠️  Connection to TMDB lost (${e.message}): the next run goes on`);
        } else {
            save(db);
            throw e;
        }
    }
    save(db);
    return { added, missing: missing.length - added, stopped };
}

/**
 * A whole run: the main language, then the further languages. The budget of the run holds for each language on
 * its own, so a further language catches up with the main one at the same pace; the daily budget and the gap
 * between two requests hold for all of them together.
 *
 * @param {object} ctx context
 * @param {string} ctx.dir data directory
 * @param {ReturnType<typeof settingsOf>} ctx.settings settings of the run
 * @param {string} ctx.apiKey TMDB API key
 * @param {(url: string) => Promise<{ status: number, headers: { get: (n: string) => string | null }, json: () => Promise<unknown> }>} ctx.fetch fetch
 * @param {(ms: number) => Promise<void>} ctx.sleep waits
 * @param {() => number} ctx.now clock
 * @param {(line: string) => void} ctx.log output
 * @returns {Promise<{ added: number, total: number, extras: { language: string, total: number, missing: number }[] }>} result
 */
async function runAll({ dir, settings, apiKey, fetch, sleep, now, log }) {
    const { progress, db } = load(dir, settings, log);
    log('🎬 TMDB sync');
    log(`  Requests today [key tmdb]: ${progress.requestsToday}/${settings.dayLimit}`);
    const pace = { last: 0 };
    const client = runLimit =>
        createClient({
            apiKey,
            progress,
            runLimit,
            dayLimit: settings.dayLimit,
            fetch,
            sleep,
            now,
            pace,
            retryDelays: RETRY_DELAYS,
        });
    const haltOf = stopped => (stopped === 'rate' || stopped === 'network' ? stopped : '');
    const readDb = language => {
        try {
            const d = JSON.parse(fs.readFileSync(path.join(dir, tmdbFiles(language).db), 'utf8'));
            if (d && Array.isArray(d.movies) && d.language === language) {
                return d;
            }
        } catch {
            // none yet
        }
        return { source: 'tmdb', language, movies: [] };
    };
    const extras = settings.extraLanguages.map(language => ({ language, db: readDb(language) }));
    const behind = e => {
        const have = new Set(e.db.movies.map(m => m.id));
        return db.movies.some(m => !have.has(m.id));
    };

    let added = 0;
    let runUsed = 0;
    let mainStopped = 'done';
    // TMDB does not answer (rate limit, lost connection): no further language in this run
    let halted = '';
    const mainDone =
        progress.complete && !progress.refreshing && progress.refreshDay === today() && !progress.queue.length;
    if (mainDone) {
        log('✓ Everything is loaded and refreshed today');
    } else {
        const c = client(settings.runLimit);
        const result = await run({ settings, progress, db, client: c, save: saver(dir, settings.language), log });
        added = result.added;
        mainStopped = result.stopped;
        runUsed += c.used();
        halted = haltOf(result.stopped);
    }

    const summary = [];
    for (const e of extras) {
        if (!halted && behind(e) && progress.requestsToday < settings.dayLimit) {
            const c = client(settings.runLimit);
            const save = d => {
                fs.mkdirSync(dir, { recursive: true });
                writeJson(path.join(dir, tmdbFiles(e.language).db), d);
                writeJson(path.join(dir, BUDGET_FILE), { day: progress.day, requestsToday: progress.requestsToday });
            };
            const result = await runExtra({ language: e.language, main: db, db: e.db, client: c, save, log });
            runUsed += c.used();
            halted = haltOf(result.stopped);
        }
        const have = new Set(e.db.movies.map(m => m.id));
        summary.push({
            language: e.language,
            total: e.db.movies.length,
            missing: db.movies.filter(m => !have.has(m.id)).length,
        });
    }

    if (progress.requestsToday >= settings.dayLimit) {
        log(
            `⚠️  Daily request limit reached (${progress.requestsToday}/${settings.dayLimit}): the sync goes on tomorrow`,
        );
    } else if (halted !== 'network' && (mainStopped !== 'done' || summary.some(s => s.missing > 0))) {
        const open = summary.filter(s => s.missing > 0).map(s => `${s.language} misses ${s.missing}`);
        const main = mainStopped !== 'done' ? [`${settings.language} at ${progress.year}`] : [];
        log(`⚠️  Request budget of this run used up: the next run goes on (${[...main, ...open].join(', ')})`);
    }
    log('✓ Sync completed');
    log(`  New movies: ${added}`);
    log(`  Total movies: ${db.movies.length}`);
    for (const s of summary) {
        log(`  Language ${s.language}: ${s.total}/${db.movies.length} titles`);
    }
    // the states show the requests of today, like the start line and the progress lines
    log(`  Requests of this run: ${runUsed}`);
    log(`  Requests today [key tmdb]: ${progress.requestsToday}/${settings.dayLimit}`);
    log(`  Requests left today: ${Math.max(0, settings.dayLimit - progress.requestsToday)}`);
    return { added, total: db.movies.length, extras: summary };
}

/**
 * Settings of the run from the command line
 *
 * @param {string[]} args arguments
 * @param {Date} [now] clock
 * @returns {Record<string, unknown>} settings
 */
function settingsOf(args, now = new Date()) {
    const get = name => {
        const i = args.indexOf(name);
        return i !== -1 ? args[i + 1] : undefined;
    };
    const year = now.getFullYear();
    const yearEnd = Math.min(year, Math.max(1900, parseInt(get('--year-end'), 10) || year));
    const yearStart = Math.min(yearEnd, Math.max(1900, parseInt(get('--year-start'), 10) || yearEnd - 20));
    const minVotes = Math.max(0, parseInt(get('--min-votes'), 10) || 300);
    const minRating = Math.min(10, Math.max(0, parseFloat(get('--min-rating')) || 6));
    const language = tmdbLanguage(get('--language'));
    const kinds = args.includes('--no-series') ? ['movie'] : ['movie', 'tv'];
    return {
        language,
        yearStart,
        yearEnd,
        minVotes,
        minRating,
        kinds,
        // more languages: the titles of the main database, loaded once more in each of them
        extraLanguages: [
            ...new Set(
                String(get('--extra-languages') || '')
                    .split(',')
                    .map(s => s.trim())
                    .filter(Boolean)
                    .map(tmdbLanguage),
            ),
        ].filter(l => l !== language),
        runLimit: clamp(get('--max-requests'), RUN_LIMITS),
        dayLimit: clamp(get('--daily-limit'), DAY_LIMITS),
        filters: crypto
            .createHash('sha256')
            .update(JSON.stringify([yearStart, minVotes, minRating, kinds]))
            .digest('hex')
            .slice(0, 12),
    };
}

/**
 * Reads progress and database, with the rules for a changed language or changed filters
 *
 * @param {string} dir data directory
 * @param {Record<string, unknown>} settings settings of the run
 * @param {(line: string) => void} log output
 * @returns {{ progress: Record<string, unknown>, db: { language?: string, source?: string, movies: object[] } }} state
 */
function load(dir, settings, log) {
    const read = f => {
        try {
            return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        } catch {
            return null;
        }
    };
    migrateLegacy(dir, log);
    const files = tmdbFiles(settings.language);
    let db = read(files.db);
    if (!db || !Array.isArray(db.movies) || (db.language && db.language !== settings.language)) {
        // a language without a database yet: it is loaded from the start; the other languages keep theirs
        if (fs.existsSync(dir) && fs.readdirSync(dir).some(f => /^movies-tmdb-.+\.json$/.test(f))) {
            log(`No database in ${settings.language} yet: it is loaded from the start`);
        }
        db = { source: 'tmdb', language: settings.language, movies: [] };
    }
    db.language = settings.language;
    let progress = read(files.progress);
    if (!progress || progress.filters !== settings.filters || String(progress.kinds) !== String(settings.kinds)) {
        progress = freshProgress(settings);
    }
    // the requests of today are counted for every language together: one daily budget per key
    const budget = read(BUDGET_FILE);
    if (budget && budget.day === today() && Number.isFinite(budget.requestsToday)) {
        progress.day = budget.day;
        progress.requestsToday = budget.requestsToday;
    } else if (progress.day !== today()) {
        progress.day = today();
        progress.requestsToday = 0;
    }
    if (progress.complete && !progress.refreshing && progress.refreshDay !== today() && !progress.queue.length) {
        // everything is loaded: refresh the last two years once a day, all years once a week
        const full = daysBetween(progress.fullPassDay, today()) >= FULL_PASS_DAYS;
        progress.kindIndex = 0;
        progress.year = settings.yearEnd;
        progress.page = 1;
        progress.refreshFrom = full ? settings.yearStart : Math.max(settings.yearStart, settings.yearEnd - 1);
        // a refresh that the budget stops goes on in the next run, also on another day
        progress.refreshing = true;
        if (full) {
            log(`Checking all years again (${settings.yearStart}-${settings.yearEnd}), once a week`);
        }
    }
    return { progress, db };
}

/**
 * Writes a file atomically
 *
 * @param {string} target file
 * @param {unknown} data JSON data
 */
function writeJson(target, data) {
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, target);
}

/**
 * Writes progress, database and the daily budget atomically
 *
 * @param {string} dir data directory
 * @param {string} language TMDB language of the database (de-DE …)
 * @returns {(progress: Record<string, unknown>, db: object) => void} writer
 */
function saver(dir, language) {
    const files = tmdbFiles(language);
    return (progress, db) => {
        fs.mkdirSync(dir, { recursive: true });
        writeJson(path.join(dir, files.db), db);
        writeJson(path.join(dir, files.progress), progress);
        writeJson(path.join(dir, BUDGET_FILE), { day: progress.day, requestsToday: progress.requestsToday });
    };
}

/**
 * The files of the database of one language: each language keeps its own, so a change of the language does not
 * lose the database of the other one
 *
 * @param {string} language TMDB language (de-DE …)
 * @returns {{ db: string, progress: string }} file names in the data directory
 */
function tmdbFiles(language) {
    return { db: `movies-tmdb-${language}.json`, progress: `.tmdb-progress-${language}.json` };
}

/**
 * The TMDB language of a language of ioBroker or of the settings
 *
 * @param {string} lang language (de, zh-cn …)
 * @returns {string} TMDB language (de-DE …)
 */
function tmdbLanguage(lang) {
    const s = String(lang || 'en')
        .trim()
        .toLowerCase()
        .replace('_', '-');
    // a key (de) or a TMDB code (de-DE): the adapter passes TMDB codes to the script
    const full = Object.values(LANGUAGES).find(code => code.toLowerCase() === s);
    if (full) {
        return full;
    }
    return LANGUAGES[s] || LANGUAGES[s.startsWith('zh') ? 'zh-cn' : s.split('-')[0]] || LANGUAGES.en;
}

/**
 * Betas of 1.9.0 wrote one database for every language (movies-tmdb.json): it becomes the database of its language
 *
 * @param {string} dir data directory
 * @param {(line: string) => void} [log] output
 */
function migrateLegacy(dir, log = () => {}) {
    const legacy = path.join(dir, 'movies-tmdb.json');
    const legacyProgress = path.join(dir, '.tmdb-progress.json');
    if (!fs.existsSync(legacy)) {
        return;
    }
    try {
        const db = JSON.parse(fs.readFileSync(legacy, 'utf8'));
        const language = (db && db.language) || '';
        const files = language ? tmdbFiles(language) : null;
        if (files && Array.isArray(db.movies) && !fs.existsSync(path.join(dir, files.db))) {
            fs.renameSync(legacy, path.join(dir, files.db));
            if (fs.existsSync(legacyProgress)) {
                const p = JSON.parse(fs.readFileSync(legacyProgress, 'utf8'));
                writeJson(path.join(dir, BUDGET_FILE), { day: p.day, requestsToday: p.requestsToday });
                fs.renameSync(legacyProgress, path.join(dir, files.progress));
            }
            log(`Database of ${language} kept as ${files.db}`);
            return;
        }
    } catch {
        // unreadable: removed below
    }
    fs.rmSync(legacy, { force: true });
    fs.rmSync(legacyProgress, { force: true });
}

/**
 * Removes the databases of the other languages (the setting "delete the database when the language changes")
 *
 * @param {string} dir data directory
 * @param {string | string[]} languages TMDB languages that stay (main and further languages)
 * @returns {string[]} removed database files
 */
function removeOtherLanguages(dir, languages) {
    const keep = [].concat(languages).map(tmdbFiles);
    const removed = [];
    let names = [];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return removed;
    }
    for (const name of names) {
        const db = /^movies-tmdb-.+\.json$/.test(name) && !keep.some(k => k.db === name);
        const progress = /^\.tmdb-progress-.+\.json$/.test(name) && !keep.some(k => k.progress === name);
        if (db || progress) {
            fs.rmSync(path.join(dir, name), { force: true });
            if (db) {
                removed.push(name);
            }
        }
    }
    return removed;
}

module.exports = {
    convert,
    createClient,
    run,
    runExtra,
    runAll,
    settingsOf,
    load,
    saver,
    tmdbFiles,
    tmdbLanguage,
    migrateLegacy,
    removeOtherLanguages,
    clamp,
    freshProgress,
    daysBetween,
    FULL_PASS_DAYS,
    LANGUAGES,
    MIN_INTERVAL_MS,
    RUN_LIMITS,
    DAY_LIMITS,
};

if (require.main === module) {
    const args = process.argv.slice(2);
    const dirIndex = args.indexOf('--data-dir');
    const dir = dirIndex !== -1 ? args[dirIndex + 1] : __dirname;
    const settings = settingsOf(args);
    const log = line => console.log(line);
    const readKey = () =>
        new Promise(resolve => {
            if (!args.includes('--key-stdin')) {
                resolve(String(process.env.TMDB_API_KEY || '').trim());
                return;
            }
            let text = '';
            process.stdin.setEncoding('utf8');
            process.stdin.on('data', chunk => (text += chunk));
            process.stdin.on('end', () => resolve(text.trim()));
        });
    readKey()
        .then(async apiKey => {
            if (!apiKey) {
                console.error('❌ Error: a TMDB API key is needed');
                process.exitCode = 1;
                return;
            }
            await runAll({
                dir,
                settings,
                apiKey,
                fetch: url => fetch(url, { signal: AbortSignal.timeout(30000) }),
                sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
                now: () => Date.now(),
                log,
            });
        })
        .catch(error => {
            console.error('❌ Sync error:', error.message);
            process.exitCode = error.fatal ? 2 : 1;
        });
}
