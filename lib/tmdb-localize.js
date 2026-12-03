'use strict';

/**
 * Title and description of a card in the language of the app, from TMDB, with the TMDB key of the adapter: for
 * a card whose database is in another language (PoiskKino is Russian; a TMDB database the app has no copy of in
 * its language). The app asks /api/localize; the TMDB key stays in the adapter. The requests go through the TMDB
 * client of the adapter (one at a time, its daily budget, its cache).
 */

const { LANGUAGES } = require('../scripts/tmdb-sync.cjs');

/** how long an answer stays in the cache of the client */
const TTL = 7 * 24 * 3600 * 1000;
const SERIES = ['tv-series', 'animated-series'];

/**
 * Normalizes a title for comparing
 *
 * @param {unknown} value title
 * @returns {string} normalized title
 */
function norm(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

/**
 * The year of a TMDB entry
 *
 * @param {Record<string, unknown>} item entry
 * @returns {number} year, 0 when unknown
 */
function yearOf(item) {
    return parseInt(String(item.release_date || item.first_air_date || '').slice(0, 4), 10) || 0;
}

/**
 * The TMDB entry of a movie: same title (original or of the database) and year ±1
 *
 * @param {Record<string, unknown>[]} results search results
 * @param {{ title?: string, originalTitle?: string, year?: number }} movie movie
 * @returns {Record<string, unknown> | null} entry
 */
function choose(results, movie) {
    const names = [norm(movie.originalTitle), norm(movie.title)].filter(Boolean);
    let best = null;
    let bestDiff = 99;
    for (const item of results) {
        const titles = [item.original_title, item.original_name, item.title, item.name].map(norm);
        if (!titles.some(t => t && names.includes(t))) {
            continue;
        }
        const diff = movie.year && yearOf(item) ? Math.abs(yearOf(item) - movie.year) : 0;
        if (diff <= 1 && diff < bestDiff) {
            best = item;
            bestDiff = diff;
        }
    }
    return best;
}

/** Cards in the language of the app, with the TMDB key of the adapter */
class TmdbLocalize {
    /**
     * @param {{ get: (apiPath: string, params: Record<string, string>, ttl: number) => Promise<unknown> }} client TMDB client of the adapter (lib/tmdb-online.js)
     * @param {string} [databaseLanguage] TMDB language of the titles of the database (ru-RU for PoiskKino)
     */
    constructor(client, databaseLanguage = 'ru-RU') {
        this.client = client;
        this.databaseLanguage = databaseLanguage;
    }

    /**
     * The TMDB id of a card
     *
     * @param {{ id: string, title?: string, originalTitle?: string, year?: number }} movie card
     * @param {boolean} series a series
     * @returns {Promise<number | null>} id
     */
    async tmdbId(movie, series) {
        const own = (series ? /^tmdb-tv-(\d+)$/ : /^tmdb-(\d+)$/).exec(movie.id);
        if (own) {
            return Number(own[1]);
        }
        const kind = series ? 'tv' : 'movie';
        const queries = [];
        if (movie.originalTitle) {
            queries.push([movie.originalTitle, 'en-US']);
        }
        if (movie.title) {
            // a PoiskKino card has its title in Russian, whatever the database of the adapter is
            queries.push([movie.title, /^kp-/.test(movie.id) ? 'ru-RU' : this.databaseLanguage]);
        }
        for (const [query, language] of queries) {
            const params = { query, language };
            if (movie.year) {
                params[series ? 'first_air_date_year' : 'year'] = String(movie.year);
            }
            const answer = await this.client.get(`/search/${kind}`, params, TTL);
            const hit = choose((answer && answer.results) || [], movie);
            if (hit) {
                return Number(hit.id);
            }
        }
        return null;
    }

    /**
     * Title, description and names of a card in a language
     *
     * @param {{ id: string, language: string, title?: string, originalTitle?: string, year?: number, type?: string }} card id, app language (de …) and what the app knows of the card
     * @returns {Promise<{ tmdbId: number | null, title: string, description: string, descriptionLanguage: string, director: string, cast: string[] }>} text, tmdbId null when TMDB does not know the title
     */
    async localize(card) {
        const key = String(card.language || 'en').toLowerCase();
        const language = LANGUAGES[key] || LANGUAGES.en;
        const series = SERIES.includes(String(card.type || ''));
        const empty = { tmdbId: null, title: '', description: '', descriptionLanguage: key, director: '', cast: [] };
        const tmdbId = await this.tmdbId(card, series);
        if (!tmdbId) {
            return empty;
        }
        const kind = series ? 'tv' : 'movie';
        const details = await this.client.get(`/${kind}/${tmdbId}`, { language, append_to_response: 'credits' }, TTL);
        if (!details) {
            return empty;
        }
        let description = details.overview || '';
        let descriptionLanguage = key;
        // no description in the language: English is easier to read than the text of the database
        if (!description && key !== 'en') {
            const english = await this.client.get(`/${kind}/${tmdbId}`, { language: 'en-US' }, TTL);
            if (english && english.overview) {
                description = english.overview;
                descriptionLanguage = 'en';
            }
        }
        const crew = (details.credits && details.credits.crew) || [];
        return {
            tmdbId,
            title: details.title || details.name || '',
            description,
            descriptionLanguage,
            director:
                (crew.find(c => c.job === 'Director') || {}).name || ((details.created_by || [])[0] || {}).name || '',
            cast: ((details.credits && details.credits.cast) || []).slice(0, 5).map(c => c.name),
        };
    }
}

module.exports = { TmdbLocalize, choose };
