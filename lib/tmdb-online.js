'use strict';

/**
 * Online mode of the TMDB source: no own database, every request of an AI agent and the list of the web app ask
 * TMDB. It answers like MovieSearch (same operations, same answers), but slower: every answer waits for TMDB.
 *
 * The limits are the same as for the sync (scripts/tmdb-sync.cjs): one request at a time, at most 4 per second, and
 * the budget per day of the settings, counted in a small file of the instance so a restart does not reset it.
 * Answers are cached in memory (lists 6 hours, details 24 hours), so a repeated question costs nothing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createClient, convert, clamp, LANGUAGES, DAY_LIMITS } = require('../scripts/tmdb-sync.cjs');
const { mapGenresToMoods } = require('../scripts/poiskkino-sync.cjs');
const { slim, brief, makeFilter, matches, search, suggest, norm } = require('./movie-search');
const { countryCodes } = require('./countries');

const IMAGE = 'https://image.tmdb.org/t/p';
const LIST_TTL = 6 * 3600 * 1000;
const DETAILS_TTL = 24 * 3600 * 1000;
const CACHE_SIZE = 500;
/** titles of the web app list: popular movies and series, 20 per page */
const APP_PAGES = 15;

/** our genres -> TMDB genre ids, for movies and for series */
const MOVIE_GENRES = {
    action: 28,
    adventure: 12,
    comedy: 35,
    crime: 80,
    noir: 80,
    documentary: 99,
    drama: 18,
    family: 10751,
    kids: 10751,
    fantasy: 14,
    historical: 36,
    horror: 27,
    music: 10402,
    musical: 10402,
    concert: 10402,
    mystery: 9648,
    detective: 9648,
    romance: 10749,
    melodrama: 10749,
    'sci-fi': 878,
    thriller: 53,
    war: 10752,
    western: 37,
};
const TV_GENRES = {
    action: 10759,
    adventure: 10759,
    comedy: 35,
    crime: 80,
    documentary: 99,
    drama: 18,
    family: 10751,
    kids: 10762,
    fantasy: 10765,
    'sci-fi': 10765,
    mystery: 9648,
    detective: 9648,
    reality: 10764,
    melodrama: 10766,
    'talk-show': 10767,
    war: 10768,
    western: 37,
};
/** TMDB genre ids -> our genres (the same table as the sync) */
const FROM_TMDB = {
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
const ALL_GENRES = [
    ...new Set([
        ...Object.keys(MOVIE_GENRES),
        ...Object.keys(TV_GENRES),
        'biography',
        'comic',
        'erotic',
        'short',
        'sport',
    ]),
];
const ALL_MOODS = [
    'light-positive',
    'romance',
    'energize',
    'relax',
    'emotional',
    'comedy',
    'philosophical',
    'adrenaline',
    'cozy',
    'nostalgia',
    'horror',
    'fantasy',
];

/**
 * A movie of the database from a list entry of TMDB (no director, cast, duration and, for movies, countries)
 *
 * @param {Record<string, unknown>} item entry of discover or search
 * @param {'movie' | 'tv'} kind movie or series
 * @returns {Record<string, unknown> | null} movie, null without poster
 */
function fromList(item, kind) {
    if (!item || !item.poster_path) {
        return null;
    }
    const ids = item.genre_ids || [];
    const genres = [...new Set(ids.flatMap(id => FROM_TMDB[id] || []))];
    let contentType = kind === 'tv' ? 'tv-series' : 'movie';
    if (ids.includes(16)) {
        contentType = item.original_language === 'ja' ? 'anime' : kind === 'tv' ? 'animated-series' : 'cartoon';
    }
    const date = kind === 'tv' ? item.first_air_date : item.release_date;
    return {
        id: kind === 'tv' ? `tmdb-tv-${item.id}` : `tmdb-${item.id}`,
        title: (kind === 'tv' ? item.name : item.title) || '',
        originalTitle: (kind === 'tv' ? item.original_name : item.original_title) || '',
        year: parseInt(String(date || '').slice(0, 4), 10) || 0,
        description: item.overview || '',
        genres,
        moods: mapGenresToMoods(genres),
        countries: countryCodes(item.origin_country || []),
        contentType,
        rating: Math.round((item.vote_average || 0) * 10) / 10,
        duration: 0,
        director: '',
        cast: [],
        poster: `${IMAGE}/w500${item.poster_path}`,
        backdrop: item.backdrop_path ? `${IMAGE}/w1280${item.backdrop_path}` : `${IMAGE}/w500${item.poster_path}`,
    };
}

/**
 * Genres of moods (the reverse of the mood table)
 *
 * @param {string[]} moods moods
 * @returns {string[]} genres
 */
function genresOfMoods(moods) {
    const out = new Set();
    for (const g of ALL_GENRES) {
        if (mapGenresToMoods([g]).some(m => moods.includes(m))) {
            out.add(g);
        }
    }
    return [...out];
}

/** Answers the operations of MovieSearch from TMDB, without an own database */
class TmdbOnline {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance (log, setTimeout)
     * @param {object} options options
     * @param {string} options.apiKey TMDB API key (v3)
     * @param {string} options.language app language (en, de, ...)
     * @param {unknown} options.dailyLimit budget per day of the settings
     * @param {Record<string, unknown>} options.filters minVotes, minRating, yearStart, yearEnd, series (list of the app)
     * @param {string} options.dataDir data directory (budget file)
     * @param {(url: string) => Promise<unknown>} [options.fetch] fetch, for tests
     * @param {(ms: number) => Promise<void>} [options.sleep] waits, for tests
     * @param {() => number} [options.now] clock, for tests
     */
    constructor(adapter, options) {
        this.adapter = adapter;
        this.language = LANGUAGES[String(options.language || 'en').toLowerCase()] || LANGUAGES.en;
        this.filters = options.filters || {};
        this.dayLimit = clamp(options.dailyLimit, DAY_LIMITS);
        this.file = path.join(options.dataDir, '.tmdb-online.json');
        this.now = options.now || (() => Date.now());
        this.budget = this.readBudget();
        this.cache = new Map();
        this.queue = Promise.resolve();
        this.client = createClient({
            apiKey: options.apiKey,
            progress: this.budget,
            runLimit: Number.MAX_SAFE_INTEGER,
            dayLimit: this.dayLimit,
            fetch: options.fetch || (url => fetch(url, { signal: AbortSignal.timeout(30000) })),
            sleep: options.sleep || (ms => new Promise(resolve => adapter.setTimeout(resolve, ms))),
            now: this.now,
        });
    }

    /** @returns {{ day: string, requestsToday: number }} the budget of today, from the file */
    readBudget() {
        const day = this.today();
        try {
            const b = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (b && b.day === day && Number.isFinite(b.requestsToday)) {
                return { day, requestsToday: b.requestsToday };
            }
        } catch {
            // no file yet
        }
        return { day, requestsToday: 0 };
    }

    /** @returns {string} the local day */
    today() {
        const d = new Date(this.now());
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }

    /**
     * A TMDB request: from the cache, else queued (one at a time) and counted
     *
     * @param {string} apiPath path
     * @param {Record<string, string>} params parameters
     * @param {number} ttl cache time
     * @returns {Promise<unknown>} answer
     */
    get(apiPath, params, ttl) {
        const key = `${apiPath}?${new URLSearchParams(params)}`;
        const hit = this.cache.get(key);
        if (hit && this.now() - hit.t < ttl) {
            return Promise.resolve(hit.value);
        }
        const task = this.queue.then(async () => {
            if (this.budget.day !== this.today()) {
                this.budget.day = this.today();
                this.budget.requestsToday = 0;
            }
            try {
                const value = await this.client.get(apiPath, { language: this.language, ...params });
                this.cache.set(key, { t: this.now(), value });
                if (this.cache.size > CACHE_SIZE) {
                    this.cache.delete(this.cache.keys().next().value);
                }
                return value;
            } catch (e) {
                if (e.budget) {
                    throw new Error(
                        `The TMDB budget of today (${this.dayLimit} requests) is used up; it is renewed tomorrow`,
                    );
                }
                throw e;
            } finally {
                this.saveBudget();
            }
        });
        this.queue = task.catch(() => undefined);
        return task;
    }

    /** writes the budget of today */
    saveBudget() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify(this.budget));
        } catch (e) {
            this.adapter.log.debug(`TMDB online budget not saved: ${e.message}`);
        }
    }

    /**
     * The same operations as MovieSearch.run
     *
     * @param {string} op search, suggest, get, brief, keys
     * @param {Record<string, unknown>} [args] arguments
     * @param {string[]} [exclude] ids not to suggest
     * @returns {Promise<unknown>} answer
     */
    async run(op, args = {}, exclude = []) {
        if (op === 'keys') {
            return { genres: [...ALL_GENRES].sort(), moods: [...ALL_MOODS].sort(), movies: null, online: true };
        }
        if (op === 'get' || op === 'brief') {
            const movie = await this.details(String(args.id ?? ''));
            if (!movie) {
                return null;
            }
            const s = slim(movie);
            if (op === 'brief') {
                return { id: s.id, title: s.title, originalTitle: s.originalTitle || '', year: s.year, type: s.type };
            }
            return { ...brief(s), cast: movie.cast, description: movie.description, poster: movie.poster };
        }
        if (op === 'search' || op === 'suggest') {
            return this.find(op, args, exclude);
        }
        throw new Error(`Unknown operation ${op}`);
    }

    /**
     * Details of one title by its id (tmdb-<id> or tmdb-tv-<id>)
     *
     * @param {string} id id
     * @returns {Promise<Record<string, unknown> | null>} movie
     */
    async details(id) {
        const m = /^tmdb-(tv-)?(\d+)$/.exec(id);
        if (!m) {
            return null;
        }
        const kind = m[1] ? 'tv' : 'movie';
        const item = await this.get(`/${kind}/${m[2]}`, { append_to_response: 'credits' }, DETAILS_TTL);
        return convert(item, kind);
    }

    /**
     * search and suggest: TMDB filters what it can, the filter of MovieSearch does the rest
     *
     * @param {'search' | 'suggest'} op operation
     * @param {Record<string, unknown>} args arguments
     * @param {string[]} exclude ids not to suggest
     * @returns {Promise<unknown>} answer like MovieSearch
     */
    async find(op, args, exclude) {
        const keys = { genres: new Set(ALL_GENRES), moods: new Set(ALL_MOODS) };
        const f = makeFilter(args, keys); // checks the arguments like the local search
        const kinds = !f.types
            ? ['movie', 'tv']
            : [
                  ...new Set(
                      f.types.map(t =>
                          ['tv-series', 'animated-series'].includes(t) ? 'tv' : t === 'anime' ? 'any' : 'movie',
                      ),
                  ),
              ].flatMap(k => (k === 'any' ? ['movie', 'tv'] : [k]));
        const items = [];
        if (f.query || f.person) {
            for (const kind of kinds) {
                const answer = await this.get(
                    `/search/${kind}`,
                    { query: String(args.query || args.person) },
                    LIST_TTL,
                );
                for (const r of (answer && answer.results) || []) {
                    const movie = fromList(r, kind);
                    if (movie) {
                        items.push(movie);
                    }
                }
            }
            // TMDB searched title and names: the rest of the filter, in the order of TMDB
            const rest = { ...f, query: '', person: '', minDuration: undefined, maxDuration: undefined };
            const hits = items.map(slim).filter(s => matches(s, rest));
            const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 20);
            const offset = Math.max(Number(args.offset) || 0, 0);
            return { total: hits.length, offset, movies: hits.slice(offset, offset + limit).map(brief), online: true };
        }
        const wanted = [...new Set([...f.genres, ...genresOfMoods(f.moods)])];
        const minRuntime = args.minDuration ?? (op === 'suggest' ? 60 : undefined);
        for (const kind of kinds) {
            const table = kind === 'tv' ? TV_GENRES : MOVIE_GENRES;
            const withGenres = [...new Set(wanted.map(g => table[g]).filter(Boolean))];
            const params = {
                sort_by: 'vote_count.desc',
                include_adult: 'false',
                'vote_count.gte': '100',
                page: String(op === 'suggest' ? 1 + Math.floor(Math.random() * 3) : 1),
            };
            if (withGenres.length) {
                params.with_genres = withGenres.join('|');
            }
            const without = [...new Set(f.excludeGenres.map(g => table[g]).filter(Boolean))];
            if (without.length) {
                params.without_genres = without.join(',');
            }
            const field = kind === 'tv' ? 'first_air_date' : 'primary_release_date';
            if (f.yearFrom !== undefined) {
                params[`${field}.gte`] = `${f.yearFrom}-01-01`;
            }
            if (f.yearTo !== undefined) {
                params[`${field}.lte`] = `${f.yearTo}-12-31`;
            }
            if (f.minRating !== undefined || op === 'suggest') {
                params['vote_average.gte'] = String(f.minRating ?? 6.5);
            }
            if (kind === 'movie' && minRuntime !== undefined) {
                params['with_runtime.gte'] = String(minRuntime);
            }
            if (kind === 'movie' && f.maxDuration !== undefined) {
                params['with_runtime.lte'] = String(f.maxDuration);
            }
            if (f.country) {
                params.with_origin_country = String(f.country);
            }
            // cartoons and anime: animation (16) and, if asked, one more genre
            const animated = f.types && f.types.every(t => ['cartoon', 'animated-series', 'anime'].includes(t));
            if (animated) {
                params.with_genres = withGenres.length ? `16,${withGenres[0]}` : '16';
            }
            if (f.types && f.types.length === 1 && f.types[0] === 'anime') {
                params.with_original_language = 'ja';
            }
            const answer = await this.get(`/discover/${kind}`, params, LIST_TTL);
            for (const r of (answer && answer.results) || []) {
                const movie = fromList(r, kind);
                if (movie) {
                    if (f.country) {
                        movie.countries = [f.country]; // TMDB filtered by it
                    }
                    items.push(movie);
                }
            }
        }
        // TMDB filtered duration and country: the local filter must not drop titles without these fields
        const local = { ...args, minDuration: 0, maxDuration: undefined, country: undefined };
        const index = items.map(slim);
        const answer = op === 'suggest' ? suggest(index, keys, local, exclude) : search(index, keys, local);
        return { ...answer, online: true };
    }

    /**
     * The list of the web app: popular movies and series of the filters of the settings, cached for a day
     *
     * @returns {Promise<{ source: string, online: boolean, movies: object[] }>} database for the web app
     */
    async appList() {
        const year = new Date(this.now()).getFullYear();
        const kinds = this.filters.series === false ? ['movie'] : ['movie', 'tv'];
        const seen = new Set();
        const movies = [];
        for (const kind of kinds) {
            const field = kind === 'tv' ? 'first_air_date' : 'primary_release_date';
            for (let page = 1; page <= APP_PAGES; page++) {
                const params = {
                    sort_by: 'popularity.desc',
                    include_adult: 'false',
                    'vote_count.gte': String(Number(this.filters.minVotes) || 300),
                    'vote_average.gte': String(Number(this.filters.minRating) || 6),
                    [`${field}.gte`]: `${Number(this.filters.yearStart) || year - 20}-01-01`,
                    [`${field}.lte`]: `${Number(this.filters.yearEnd) || year}-12-31`,
                    page: String(page),
                };
                const answer = await this.get(`/discover/${kind}`, params, DETAILS_TTL);
                const results = (answer && answer.results) || [];
                for (const r of results) {
                    const movie = fromList(r, kind);
                    if (movie && !seen.has(movie.id)) {
                        seen.add(movie.id);
                        movies.push(movie);
                    }
                }
                if (page >= Math.min(500, (answer && answer.total_pages) || 0)) {
                    break;
                }
            }
        }
        return { source: 'tmdb', online: true, language: this.language, movies };
    }

    /** @returns {{ day: string, requestsToday: number, dayLimit: number }} use of today */
    usage() {
        return { ...this.budget, dayLimit: this.dayLimit };
    }

    /** nothing to stop: no worker, no timer */
    stop() {}
}

module.exports = { TmdbOnline, fromList, genresOfMoods, norm };
