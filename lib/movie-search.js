'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { countryCode, countryCodes, withoutPlaceholder } = require('./countries');

/**
 * Search in the movie database for AI agents (commands search, suggest, getMovie).
 *
 * The database has 80 000+ movies (about 140 MB of JSON, several hundred MB once parsed), so it is never loaded
 * into the adapter process: a worker thread loads a slim index on the first request and ends after IDLE_MS
 * without requests, which frees the memory again. The worker reloads the index when the file changed (sync,
 * upload in the Backup Manager).
 */

/** Content types an agent may ask for, mapped to `contentType` of the database */
const TYPES = {
    movie: ['movie'],
    series: ['tv-series'],
    cartoon: ['cartoon', 'animated-series'],
    anime: ['anime'],
    any: null,
};

const DESCRIPTION_CHARS = 300;
const MAX_LIMIT = 20;
const MAX_SUGGEST = 5;
const SUGGEST_POOL = 100;
const DEFAULT_MIN_RATING = 6.5;
/** suggest leaves these genres out unless they are asked for */
const SUGGEST_EXCLUDE = ['short', 'documentary', 'concert', 'talk-show'];
/** suggest offers movies of at least this many minutes unless minDuration is given */
const SUGGEST_MIN_MOVIE_MINUTES = 60;
const IDLE_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60 * 1000;

/**
 * Lower case, "ё" as "е", without punctuation
 *
 * @param {unknown} s text
 * @returns {string} normalized text
 */
function norm(s) {
    return String(s ?? '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

/**
 * The fields of a movie the search needs (descriptions are cut, posters dropped)
 *
 * @param {Record<string, unknown>} m movie of the database
 * @returns {Record<string, unknown>} slim movie
 */
function slim(m) {
    const cast = Array.isArray(m.cast) ? m.cast : [];
    const description = withoutPlaceholder(m.description);
    return {
        id: String(m.id),
        title: m.title || '',
        originalTitle: m.originalTitle || '',
        year: m.year || null,
        type: m.contentType || '',
        rating: typeof m.rating === 'number' ? Math.round(m.rating * 10) / 10 : null,
        duration: m.duration || null,
        genres: Array.isArray(m.genres) ? m.genres : [],
        moods: Array.isArray(m.moods) ? m.moods : [],
        countries: countryCodes(m.countries),
        director: withoutPlaceholder(m.director),
        cast: cast.slice(0, 3),
        description:
            description.length > DESCRIPTION_CHARS ? `${description.slice(0, DESCRIPTION_CHARS)}…` : description,
        _title: ` ${norm(m.title)} ${norm(m.originalTitle)} `,
        _people: ` ${norm(m.director)} ${norm(cast.join(' '))} `,
        _countries: countryCodes(m.countries),
        _poster: typeof m.poster === 'string' ? m.poster : '',
    };
}

/**
 * A movie for the answer: the slim movie without the search helpers
 *
 * @param {Record<string, unknown>} s slim movie
 * @returns {Record<string, unknown>} movie for the answer
 */
function brief(s) {
    const out = {};
    for (const [k, v] of Object.entries(s)) {
        if (!k.startsWith('_')) {
            out[k] = v;
        }
    }
    return out;
}

/**
 * A list argument: array, or a comma separated string
 *
 * @param {unknown} v value
 * @returns {string[]} list in lower case
 */
function list(v) {
    if (v === undefined || v === null || v === '') {
        return [];
    }
    const arr = Array.isArray(v) ? v : String(v).split(',');
    return arr.map(x => String(x).trim().toLowerCase()).filter(Boolean);
}

/**
 * A number argument, or undefined
 *
 * @param {unknown} v value
 * @returns {number | undefined} number
 */
function num(v) {
    if (v === undefined || v === null || v === '') {
        return undefined;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}

/**
 * Checks the arguments and turns them into a filter. Throws with a message for the agent on a wrong argument.
 *
 * @param {Record<string, unknown>} args arguments of the command
 * @param {{ genres: Set<string>, moods: Set<string> }} keys genre and mood keys of the database
 * @returns {Record<string, unknown>} filter
 */
function makeFilter(args, keys) {
    const f = {};
    if (args.type !== undefined && args.type !== null && args.type !== '') {
        const t = String(args.type).toLowerCase();
        if (!(t in TYPES)) {
            throw new Error(`Unknown type "${args.type}", use one of: ${Object.keys(TYPES).join(', ')}`);
        }
        f.types = TYPES[t];
    }
    f.genres = list(args.genres ?? args.genre);
    f.moods = list(args.moods ?? args.mood);
    /**
     * @param {string} name genre or mood
     * @param {string[]} values asked keys
     * @param {Set<string>} known keys of the database
     */
    const check = (name, values, known) => {
        const unknown = values.filter(v => !known.has(v));
        if (unknown.length) {
            throw new Error(`Unknown ${name} "${unknown.join(', ')}", use one of: ${[...known].sort().join(', ')}`);
        }
    };
    check('genre', f.genres, keys.genres);
    check('mood', f.moods, keys.moods);
    f.excludeGenres = list(args.excludeGenres);
    f.yearFrom = num(args.yearFrom);
    f.yearTo = num(args.yearTo);
    f.minRating = num(args.minRating);
    f.maxDuration = num(args.maxDuration);
    f.minDuration = num(args.minDuration);
    f.country = args.country ? countryCode(args.country) || norm(args.country) : '';
    f.query = norm(args.query);
    f.person = norm(args.person);
    // titles of an award (lib/awards.js): the ids come from the adapter
    f.ids = Array.isArray(args.ids) ? new Set(args.ids.map(String)) : null;
    return f;
}

/**
 * Whether a movie passes the filter
 *
 * @param {Record<string, unknown>} s slim movie
 * @param {Record<string, unknown>} f filter
 * @returns {boolean} true when it matches
 */
function matches(s, f) {
    if (f.ids && !f.ids.has(s.id)) {
        return false;
    }
    if (f.types && !f.types.includes(s.type)) {
        return false;
    }
    if (f.genres.length && !f.genres.some(g => s.genres.includes(g))) {
        return false;
    }
    if (f.moods.length && !f.moods.some(m => s.moods.includes(m))) {
        return false;
    }
    if (f.excludeGenres.length && f.excludeGenres.some(g => s.genres.includes(g))) {
        return false;
    }
    if (f.yearFrom !== undefined && !(s.year >= f.yearFrom)) {
        return false;
    }
    if (f.yearTo !== undefined && !(s.year <= f.yearTo)) {
        return false;
    }
    if (f.minRating !== undefined && !(s.rating >= f.minRating)) {
        return false;
    }
    if (f.maxDuration !== undefined && !(s.duration > 0 && s.duration <= f.maxDuration)) {
        return false;
    }
    if (f.minDuration !== undefined && !(s.duration >= f.minDuration)) {
        return false;
    }
    if (f.country && !s._countries.includes(f.country)) {
        return false;
    }
    if (f.query && !f.query.split(' ').every(w => s._title.includes(w) || s._people.includes(w))) {
        return false;
    }
    if (f.person && !f.person.split(' ').every(w => s._people.includes(w))) {
        return false;
    }
    return true;
}

/**
 * The genre and mood keys of a slim index
 *
 * @param {Record<string, unknown>[]} index slim movies
 * @returns {{ genres: Set<string>, moods: Set<string> }} keys
 */
function collectKeys(index) {
    const genres = new Set();
    const moods = new Set();
    for (const s of index) {
        s.genres.forEach(g => genres.add(g));
        s.moods.forEach(m => moods.add(m));
    }
    return { genres, moods };
}

/**
 * Command search: filter, sort, page
 *
 * @param {Record<string, unknown>[]} index slim movies
 * @param {{ genres: Set<string>, moods: Set<string> }} keys keys of the index
 * @param {Record<string, unknown>} args arguments
 * @returns {{ total: number, offset: number, movies: Record<string, unknown>[] }} answer
 */
function search(index, keys, args) {
    const f = makeFilter(args, keys);
    const hits = index.filter(s => matches(s, f));
    const sort = String(args.sort || (f.query ? 'relevance' : 'rating')).toLowerCase();
    const byRating = (a, b) => (b.rating || 0) - (a.rating || 0);
    if (sort === 'year') {
        hits.sort((a, b) => (b.year || 0) - (a.year || 0) || byRating(a, b));
    } else if (sort === 'relevance' && f.query) {
        // an exact title first, then the titles that start with the query, then the rest by rating
        const rank = s => (s._title.includes(` ${f.query} `) ? 0 : s._title.includes(` ${f.query}`) ? 1 : 2);
        hits.sort((a, b) => rank(a) - rank(b) || byRating(a, b));
    } else {
        hits.sort(byRating);
    }
    const limit = Math.min(Math.max(num(args.limit) ?? 10, 1), MAX_LIMIT);
    const offset = Math.max(num(args.offset) ?? 0, 0);
    return { total: hits.length, offset, movies: hits.slice(offset, offset + limit).map(brief) };
}

/**
 * Command suggest: random movies from the best rated matches that are not excluded, with the poster URL
 *
 * @param {Record<string, unknown>[]} index slim movies
 * @param {{ genres: Set<string>, moods: Set<string> }} keys keys of the index
 * @param {Record<string, unknown>} args arguments (type is required by the caller)
 * @param {string[]} exclude ids not to suggest
 * @param {() => number} [random] random source, for tests
 * @returns {{ total: number, movies: Record<string, unknown>[] }} answer
 */
function suggest(index, keys, args, exclude, random = Math.random) {
    const f = makeFilter(args, keys);
    if (f.minRating === undefined) {
        f.minRating = DEFAULT_MIN_RATING;
    }
    f.excludeGenres = [...new Set([...f.excludeGenres, ...SUGGEST_EXCLUDE.filter(g => !f.genres.includes(g))])];
    if (f.minDuration === undefined && f.types && f.types.includes('movie')) {
        f.minDuration = SUGGEST_MIN_MOVIE_MINUTES;
    }
    const skip = new Set(exclude);
    const hits = index.filter(s => !skip.has(s.id) && matches(s, f));
    const taste = args.taste && typeof args.taste === 'object' && args.taste.titles ? args.taste : null;
    let pool;
    if (taste) {
        // by taste: the rating counts, the fit to what the household liked counts more; a smaller pool
        const value = s => (s.rating || 0) / 10 + tasteScore(s, taste) * 2;
        hits.sort((a, b) => value(b) - value(a));
        pool = hits.slice(0, SUGGEST_POOL / 4);
    } else {
        hits.sort((a, b) => (b.rating || 0) - (a.rating || 0));
        pool = hits.slice(0, SUGGEST_POOL);
    }
    const count = Math.min(Math.max(num(args.count) ?? 3, 1), MAX_SUGGEST);
    const picked = [];
    while (picked.length < count && pool.length) {
        picked.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
    }
    return { total: hits.length, movies: picked.map(s => (s._poster ? { ...brief(s), poster: s._poster } : brief(s))) };
}

/** Genres too common to say much about taste or likeness */
const WEAK_GENRES = ['drama'];
/** Titles a taste profile looks at, newest first */
const TASTE_MAX_IDS = 300;

/**
 * The people of a slim movie: director and first actors, normalized
 *
 * @param {Record<string, unknown>} s slim movie
 * @returns {string[]} people
 */
function peopleOf(s) {
    return [s.director, ...(Array.isArray(s.cast) ? s.cast : [])].map(norm).filter(Boolean);
}

/**
 * The taste of some titles, each with a weight: genres, moods, people (director and first actors), directors and
 * countries with their weighted counts
 *
 * @param {{ s: Record<string, unknown>, w?: number }[]} titles titles (slim movies or details) and their weights (default 1)
 * @returns {{ titles: number, genres: Record<string, number>, moods: Record<string, number>, people: Record<string, number>, directors: Record<string, number>, countries: Record<string, number>, names: Record<string, string> }} weighted counts
 */
function profileFrom(titles) {
    const out = { titles: 0, genres: {}, moods: {}, people: {}, directors: {}, countries: {}, names: {} };
    const add = (map, k, w) => (map[k] = (map[k] || 0) + w);
    for (const { s, w = 1 } of titles) {
        if (!s || !(w > 0)) {
            continue;
        }
        out.titles += w;
        (Array.isArray(s.genres) ? s.genres : []).forEach(g => add(out.genres, g, w));
        (Array.isArray(s.moods) ? s.moods : []).forEach(m => add(out.moods, m, w));
        // "other" is every country the database does not tell apart: no taste
        (Array.isArray(s.countries) ? s.countries : [])
            .filter(c => c !== 'other')
            .forEach(c => add(out.countries, c, w));
        const director = norm(s.director);
        if (director) {
            add(out.directors, director, w);
        }
        const names = [s.director, ...(Array.isArray(s.cast) ? s.cast : [])].filter(Boolean);
        for (const name of names) {
            add(out.people, norm(name), w);
            out.names[norm(name)] = String(name);
        }
    }
    return out;
}

/**
 * The taste of the household: what the titles it liked or watched have in common
 *
 * @param {Map<string, Record<string, unknown>>} byId slim movies by id
 * @param {unknown} ids ids of liked or watched titles
 * @returns {ReturnType<typeof profileFrom>} counts
 */
function profileOf(byId, ids) {
    const list = Array.isArray(ids) ? [...new Set(ids.map(String))].slice(0, TASTE_MAX_IDS) : [];
    return profileFrom(list.map(id => ({ s: byId.get(id) })).filter(x => x.s));
}

/**
 * How well a title fits a taste profile, 0 … about 1
 *
 * @param {Record<string, unknown>} s slim movie
 * @param {ReturnType<typeof profileFrom>} p profile
 * @returns {number} score
 */
function tasteScore(s, p) {
    if (!p.titles) {
        return 0;
    }
    const share = (map, keys) =>
        map ? keys.reduce((sum, k) => sum + (map[k] || 0), 0) / p.titles / Math.max(keys.length, 1) : 0;
    const genres = share(
        p.genres,
        s.genres.filter(g => !WEAK_GENRES.includes(g)),
    );
    const moods = share(p.moods, s.moods);
    const people = Math.min(1, peopleOf(s).reduce((sum, n) => sum + (p.people[n] || 0), 0) / 2);
    const director = norm(s.director);
    const directors = director && p.directors ? Math.min(1, (p.directors[director] || 0) / 2) : 0;
    const countries = Math.min(1, share(p.countries, s._countries || s.countries || []) * 2);
    return genres * 0.45 + moods * 0.2 + directors * 0.15 + countries * 0.1 + people * 0.1;
}

/**
 * The most frequent keys of a count map
 *
 * @param {Record<string, number>} map counts
 * @param {number} n how many
 * @returns {{ key: string, count: number }[]} top keys
 */
function top(map, n) {
    return Object.entries(map)
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([key, count]) => ({ key, count }));
}

/**
 * Command similar: titles like one title (shared genres and moods, director, actors, years), best first
 *
 * @param {Record<string, unknown>[]} index slim movies
 * @param {Map<string, Record<string, unknown>>} byId slim movies by id
 * @param {Record<string, unknown>} args id, limit, minRating
 * @param {string[]} exclude ids to leave out (watched, skipped)
 * @returns {{ of: Record<string, unknown>, movies: Record<string, unknown>[] }} answer
 */
function similar(index, byId, args, exclude) {
    const base = byId.get(String(args.id ?? ''));
    if (!base) {
        throw new Error(`No title with id ${args.id}`);
    }
    const series = t => ['tv-series', 'animated-series'].includes(t);
    const skip = new Set(exclude);
    const minRating = num(args.minRating) ?? 6;
    const people = new Set(peopleOf(base));
    const director = norm(base.director);
    const scored = [];
    for (const s of index) {
        if (s.id === base.id || skip.has(s.id) || series(s.type) !== series(base.type) || !(s.rating >= minRating)) {
            continue;
        }
        const genres = s.genres.filter(g => base.genres.includes(g));
        const strong = genres.filter(g => !WEAK_GENRES.includes(g));
        const sameDirector = !!director && norm(s.director) === director;
        if (!strong.length && !sameDirector) {
            continue;
        }
        const moods = s.moods.filter(m => base.moods.includes(m));
        const cast = (Array.isArray(s.cast) ? s.cast : []).filter(c => people.has(norm(c)));
        const genreShare = genres.length / Math.max(base.genres.length, s.genres.length, 1);
        const years = base.year && s.year ? Math.max(0, 1 - Math.abs(base.year - s.year) / 30) : 0.5;
        const score =
            genreShare * 4 +
            moods.length * 0.8 +
            (sameDirector ? 3 : 0) +
            cast.length * 1.5 +
            years +
            ((s.rating || 0) - minRating) * 0.4;
        scored.push({ s, score, genres, moods, sameDirector, cast });
    }
    scored.sort((a, b) => b.score - a.score);
    const limit = Math.min(Math.max(num(args.limit) ?? 5, 1), MAX_LIMIT);
    return {
        of: brief(base),
        movies: scored.slice(0, limit).map(({ s, genres, moods, sameDirector, cast }) => ({
            ...brief(s),
            ...(s._poster ? { poster: s._poster } : {}),
            shared: {
                genres,
                moods,
                ...(sameDirector ? { director: s.director } : {}),
                ...(cast.length ? { cast } : {}),
            },
        })),
    };
}

/**
 * Command details: what a profile or a statistic needs of some titles (genres, moods, countries, people, duration)
 *
 * @param {Map<string, Record<string, unknown>>} byId slim movies by id
 * @param {unknown} ids ids
 * @returns {Record<string, unknown>[]} the titles that are in this database
 */
function details(byId, ids) {
    const list = Array.isArray(ids) ? [...new Set(ids.map(String))] : [];
    const out = [];
    for (const id of list) {
        const s = byId.get(id);
        if (s) {
            out.push({
                id: s.id,
                title: s.title,
                originalTitle: s.originalTitle,
                year: s.year,
                type: s.type,
                rating: s.rating,
                duration: s.duration,
                genres: s.genres,
                moods: s.moods,
                countries: s._countries,
                director: s.director,
                cast: s.cast,
            });
        }
    }
    return out;
}

/**
 * Keys of a title that are the same in both databases: title and original title with the year
 *
 * @param {Record<string, unknown>} m title (title, originalTitle, year)
 * @returns {string[]} keys
 */
function titleKeys(m) {
    const year = Number(m.year) || 0;
    return [m.title, m.originalTitle]
        .map(t => norm(t))
        .filter(Boolean)
        .map(t => `${t}|${year}`);
}

/** Titles of the best fitting that tonight picks from */
const TONIGHT_POOL = 80;

/**
 * Why a title fits the taste: the genres, the director, the country and the actors it shares with what was watched
 *
 * @param {Record<string, unknown>} s slim movie
 * @param {ReturnType<typeof profileFrom>} counts unweighted profile (number of titles)
 * @returns {Record<string, unknown>} reasons
 */
function reasonsOf(s, counts) {
    const why = {};
    const genres = s.genres
        .filter(g => !WEAK_GENRES.includes(g) && counts.genres[g] >= 1)
        .sort((a, b) => counts.genres[b] - counts.genres[a])
        .slice(0, 2)
        .map(g => ({ genre: g, titles: Math.round(counts.genres[g]) }));
    if (genres.length) {
        why.genres = genres;
    }
    const director = norm(s.director);
    if (director && counts.directors && counts.directors[director] >= 1) {
        why.director = { name: s.director, titles: Math.round(counts.directors[director]) };
    }
    const country = (s._countries || [])
        .filter(c => counts.countries && counts.countries[c] >= 1)
        .sort((a, b) => counts.countries[b] - counts.countries[a])[0];
    if (country) {
        why.country = { country, titles: Math.round(counts.countries[country]) };
    }
    const cast = (Array.isArray(s.cast) ? s.cast : []).filter(c => counts.people[norm(c)] >= 1);
    if (cast.length) {
        why.cast = cast;
    }
    return why;
}

/**
 * Command tonight: a few titles for this evening that fit the taste, not alike each other, with the reasons
 *
 * @param {Record<string, unknown>[]} index slim movies
 * @param {{ genres: Set<string>, moods: Set<string> }} keys keys of the index
 * @param {Record<string, unknown>} args taste (weighted profile with counts), count (default 3, max 5) and the filters of suggest; without type movies and series
 * @param {string[]} exclude ids to leave out
 * @param {() => number} [random] random source, for tests
 * @returns {{ total: number, movies: Record<string, unknown>[] }} answer
 */
function tonight(index, keys, args, exclude, random = Math.random) {
    const f = makeFilter(args, keys);
    if (f.minRating === undefined) {
        f.minRating = DEFAULT_MIN_RATING;
    }
    f.excludeGenres = [...new Set([...f.excludeGenres, ...SUGGEST_EXCLUDE.filter(g => !f.genres.includes(g))])];
    const mixed = !f.types;
    if (mixed) {
        f.types = [...TYPES.movie, ...TYPES.series];
    }
    const minMovie = f.minDuration === undefined ? SUGGEST_MIN_MOVIE_MINUTES : 0;
    const skip = new Set(exclude);
    // watched under the id of the other database
    const seen = new Set(Array.isArray(args.excludeTitles) ? args.excludeTitles.map(String) : []);
    const liked = new Set(Array.isArray(args.likedTitles) ? args.likedTitles.map(String) : []);
    const taste = args.taste && typeof args.taste === 'object' && args.taste.titles ? args.taste : null;
    const counts = taste && taste.counts && taste.counts.titles ? taste.counts : taste;
    const hits = index.filter(
        s =>
            !skip.has(s.id) &&
            !titleKeys(s).some(k => seen.has(k)) &&
            matches(s, f) &&
            (s.type !== 'movie' || !minMovie || s.duration >= minMovie),
    );
    // a little chance, so the evening is not the same every day
    const value = new Map(
        hits.map(s => [s, (s.rating || 0) / 10 + (taste ? tasteScore(s, taste) * 2 : 0) + random() * 0.15]),
    );
    hits.sort((a, b) => value.get(b) - value.get(a));
    const pool = hits.slice(0, TONIGHT_POOL);
    const strong = s => s.genres.filter(g => !WEAK_GENRES.includes(g));
    // how much a title repeats the ones already picked: same director, same genres
    const overlap = (s, picked) =>
        picked.reduce((most, p) => {
            const a = strong(s);
            const b = strong(p);
            const shared = a.filter(g => b.includes(g)).length / Math.max(new Set([...a, ...b]).size, 1);
            const sameDirector = !!s.director && norm(s.director) === norm(p.director) ? 1 : 0;
            return Math.max(most, shared + sameDirector);
        }, 0);
    const count = Math.min(Math.max(num(args.count) ?? 3, 1), MAX_SUGGEST);
    // movies and series mixed: at most half of the evening is series, while there are movies to pick
    const isSeries = s => TYPES.series.includes(s.type);
    const maxSeries = mixed ? Math.max(1, Math.floor(count / 2)) : count;
    const picked = [];
    while (picked.length < count && pool.length) {
        const seriesFull = picked.filter(isSeries).length >= maxSeries && pool.some(s => !isSeries(s));
        let best = -1;
        let bestValue = -Infinity;
        pool.forEach((s, i) => {
            if (seriesFull && isSeries(s)) {
                return;
            }
            const v = value.get(s) - overlap(s, picked) * 0.5;
            if (v > bestValue) {
                bestValue = v;
                best = i;
            }
        });
        picked.push(pool.splice(best, 1)[0]);
    }
    return {
        total: hits.length,
        movies: picked.map(s => ({
            ...brief(s),
            ...(s._poster ? { poster: s._poster } : {}),
            ...(counts ? { why: reasonsOf(s, counts) } : {}),
            ...(titleKeys(s).some(k => liked.has(k)) ? { liked: true } : {}),
        })),
    };
}

/**
 * Command rank: the best of some titles (new ones of a digest): rating, and the fit to the taste when given
 *
 * @param {Map<string, Record<string, unknown>>} byId slim movies by id
 * @param {Record<string, unknown>} args ids, count (default 5), minRating (default 6.5), taste (profile), types, genres
 * @param {string[]} exclude ids to leave out
 * @returns {{ total: number, movies: Record<string, unknown>[] }} answer
 */
function rank(byId, args, exclude) {
    const skip = new Set(exclude);
    const minRating = num(args.minRating) ?? DEFAULT_MIN_RATING;
    const taste = args.taste && typeof args.taste === 'object' && args.taste.titles ? args.taste : null;
    const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
    // only these types (movie, series, cartoon, anime) and genres (any of them), when given
    const types = (Array.isArray(args.types) ? args.types : [])
        .flatMap(t => TYPES[String(t).toLowerCase()] || [])
        .filter(Boolean);
    const genres = Array.isArray(args.genres) ? args.genres.map(String) : [];
    const hits = ids
        .map(id => byId.get(id))
        .filter(s => s && !skip.has(s.id) && s.rating >= minRating)
        .filter(s => !types.length || types.includes(s.type))
        .filter(s => !genres.length || genres.some(g => s.genres.includes(g)))
        .filter(s => !s.genres.some(g => SUGGEST_EXCLUDE.includes(g) && !genres.includes(g)));
    const value = s => (s.rating || 0) / 10 + (taste ? tasteScore(s, taste) * 2 : 0);
    hits.sort((a, b) => value(b) - value(a));
    const count = Math.min(Math.max(num(args.count) ?? 5, 1), MAX_LIMIT);
    return {
        total: hits.length,
        movies: hits.slice(0, count).map(s => (s._poster ? { ...brief(s), poster: s._poster } : brief(s))),
    };
}

/**
 * Runs the search in a worker thread that loads the database on the first request and ends when idle.
 */
class MovieSearch {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance (log, setTimeout)
     * @param {string} file path of the movie database
     * @param {number} [idleMs] end the worker after this time without requests
     */
    constructor(adapter, file, idleMs = IDLE_MS) {
        this.adapter = adapter;
        this.file = file;
        this.idleMs = idleMs;
        this.worker = null;
        this.pending = new Map();
        this.seq = 0;
        this.idleTimer = null;
    }

    /**
     * Runs an operation in the worker
     *
     * @param {string} op search | suggest | get
     * @param {Record<string, unknown>} args arguments
     * @param {string[]} [exclude] ids not to suggest
     * @returns {Promise<unknown>} result
     */
    run(op, args, exclude = []) {
        this.startWorker();
        this.touch();
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            const timer = this.adapter.setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('The movie search did not answer in time'));
            }, REQUEST_TIMEOUT_MS);
            this.pending.set(id, { resolve, reject, timer });
            this.worker.postMessage({ id, file: this.file, op, args, exclude });
        });
    }

    /**
     * Starts the worker thread of the search
     */
    startWorker() {
        if (this.worker) {
            return;
        }
        const worker = new Worker(path.join(__dirname, 'movie-search-worker.js'), {
            resourceLimits: { maxOldGenerationSizeMb: 1536 },
        });
        worker.on('message', ({ id, result, error }) => {
            const p = this.pending.get(id);
            if (!p) {
                return;
            }
            this.pending.delete(id);
            this.adapter.clearTimeout(p.timer);
            if (error) {
                p.reject(new Error(error));
            } else {
                p.resolve(result);
            }
        });
        const fail = err => {
            if (this.worker !== worker) {
                return;
            }
            this.worker = null;
            for (const p of this.pending.values()) {
                this.adapter.clearTimeout(p.timer);
                p.reject(err);
            }
            this.pending.clear();
        };
        worker.on('error', err => {
            this.adapter.log.warn(`Movie search worker failed: ${err.message}`);
            fail(err);
        });
        worker.on('exit', () => fail(new Error('The movie search stopped')));
        this.worker = worker;
        this.adapter.log.debug('Movie search worker started');
    }

    /** Restarts the idle timer */
    touch() {
        if (this.idleTimer) {
            this.adapter.clearTimeout(this.idleTimer);
        }
        this.idleTimer = this.adapter.setTimeout(() => {
            this.idleTimer = null;
            if (this.pending.size) {
                this.touch();
                return;
            }
            this.adapter.log.debug('Movie search idle, worker ended');
            this.stop();
        }, this.idleMs);
    }

    /** Ends the worker and frees its memory */
    stop() {
        if (this.idleTimer) {
            this.adapter.clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        const worker = this.worker;
        this.worker = null;
        for (const p of this.pending.values()) {
            this.adapter.clearTimeout(p.timer);
            p.reject(new Error('The movie search stopped'));
        }
        this.pending.clear();
        if (worker) {
            worker.terminate().catch(() => {});
        }
    }
}

module.exports = {
    MovieSearch,
    similar,
    rank,
    profileOf,
    profileFrom,
    tasteScore,
    details,
    tonight,
    titleKeys,
    reasonsOf,
    top,
    TYPES,
    DEFAULT_MIN_RATING,
    SUGGEST_EXCLUDE,
    SUGGEST_MIN_MOVIE_MINUTES,
    norm,
    slim,
    brief,
    makeFilter,
    matches,
    collectKeys,
    search,
    suggest,
};
