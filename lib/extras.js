'use strict';

/**
 * Trailers and where to watch, from TMDB with the key of the adapter, and playing a trailer on a TV: in Lampa
 * (lib/lampa-bridge.js) or in the YouTube app through ioBroker.youtube-remote.
 */

const express = require('express');
const { LANGUAGES } = require('../scripts/tmdb-sync.cjs');

const TTL = 3 * 24 * 3600 * 1000;
const SERIES = ['tv-series', 'animated-series'];
const MAX_VIDEOS = 5;
/** Kinds of TMDB videos, best first */
const KINDS = ['Trailer', 'Teaser'];
/** Groups of the watch providers of TMDB */
const OFFERS = ['flatrate', 'free', 'ads', 'rent', 'buy'];

/**
 * TMDB language and country of a language of ioBroker or a TMDB language (de, de-DE)
 *
 * @param {unknown} language language
 * @returns {{ tmdb: string, short: string, country: string }} languages
 */
function languageOf(language) {
    const raw = String(language || 'en');
    const tmdb = /^[a-z]{2}-[A-Z]{2}$/.test(raw) ? raw : LANGUAGES[raw.toLowerCase()] || LANGUAGES.en;
    return { tmdb, short: tmdb.slice(0, 2), country: tmdb.slice(3) };
}

/**
 * The YouTube trailers of an answer of /videos, best first: trailers before teasers, official ones, in the language
 *
 * @param {unknown} answer TMDB answer
 * @param {string} short two letters of the language
 * @returns {{ key: string, name: string, type: string, language: string, official: boolean, url: string }[]} videos
 */
function pickVideos(answer, short) {
    const list = ((answer && answer.results) || []).filter(
        v => v && v.site === 'YouTube' && typeof v.key === 'string' && KINDS.includes(v.type),
    );
    const rank = v =>
        KINDS.indexOf(v.type) * 4 + (v.iso_639_1 === short ? 0 : v.iso_639_1 === 'en' ? 1 : 2) + (v.official ? 0 : 0.5);
    const seen = new Set();
    return list
        .sort((a, b) => rank(a) - rank(b) || String(b.published_at || '').localeCompare(String(a.published_at || '')))
        .filter(v => !seen.has(v.key) && seen.add(v.key))
        .slice(0, MAX_VIDEOS)
        .map(v => ({
            key: v.key,
            name: String(v.name || ''),
            type: v.type,
            language: String(v.iso_639_1 || ''),
            official: !!v.official,
            url: `https://www.youtube.com/watch?v=${v.key}`,
        }));
}

/**
 * Where a title can be watched in a country, from an answer of /watch/providers
 *
 * @param {unknown} answer TMDB answer
 * @param {string} country country code
 * @returns {{ country: string, link: string, offers: Record<string, { name: string, logo: string }[]> }} offers (empty when TMDB knows none)
 */
function pickProviders(answer, country) {
    const here = (answer && answer.results && answer.results[country]) || {};
    const offers = {};
    for (const kind of OFFERS) {
        const list = Array.isArray(here[kind]) ? here[kind] : [];
        if (list.length) {
            offers[kind] = list
                .slice()
                .sort((a, b) => (a.display_priority ?? 99) - (b.display_priority ?? 99))
                .map(p => ({
                    name: String(p.provider_name || ''),
                    logo: p.logo_path ? `https://image.tmdb.org/t/p/w92${p.logo_path}` : '',
                }));
        }
    }
    return { country, link: typeof here.link === 'string' ? here.link : '', offers };
}

/** Trailers, where to watch, playing a trailer on a TV */
class Extras {
    /**
     * @param {ioBroker.Adapter} adapter adapter (config, log, sendToAsync, getForeignObjectAsync)
     * @param {{ localizer: import('./tmdb-localize').TmdbLocalize | null, client: { get: (p: string, q: Record<string, string>, ttl: number) => Promise<unknown> } | null, lampa?: import('./lampa-bridge').LampaBridge | null, language?: string, country?: string, youtubeRemote?: string }} options TMDB, Lampa, language and country, youtube-remote instance
     */
    constructor(adapter, options) {
        this.adapter = adapter;
        this.localizer = options.localizer;
        this.client = options.client;
        this.lampa = options.lampa || null;
        const lang = languageOf(options.language);
        this.language = lang;
        this.country = /^[A-Z]{2}$/.test(String(options.country || '').toUpperCase())
            ? String(options.country).toUpperCase()
            : lang.country;
        // undefined: the default instance; '' (switched off in the settings): none
        this.youtubeRemote =
            options.youtubeRemote === undefined ? 'youtube-remote.0' : String(options.youtubeRemote || '').trim();
    }

    /**
     * TMDB id and kind of a title
     *
     * @param {{ id: string, title?: string, originalTitle?: string, year?: number | null, type?: string }} movie title
     * @returns {Promise<{ id: number, kind: string } | null>} id, null when TMDB does not know it
     */
    async tmdbOf(movie) {
        if (!this.localizer || !this.client) {
            throw new Error('Trailers and providers need a TMDB API key in the MovieSwipe adapter settings');
        }
        const series = SERIES.includes(String(movie.type || '')) || /^tmdb-tv-/.test(String(movie.id));
        const id = await this.localizer.tmdbId({ ...movie, year: movie.year || undefined }, series);
        return id ? { id, kind: series ? 'tv' : 'movie' } : null;
    }

    /**
     * The YouTube trailers of a title, in the language of the adapter, else English, else any
     *
     * @param {{ id: string, title?: string, originalTitle?: string, year?: number | null, type?: string }} movie title
     * @returns {Promise<{ tmdbId: number | null, videos: ReturnType<typeof pickVideos> }>} trailers
     */
    async trailers(movie) {
        const tmdb = await this.tmdbOf(movie);
        if (!tmdb) {
            return { tmdbId: null, videos: [] };
        }
        const answer = await this.client.get(
            `/${tmdb.kind}/${tmdb.id}/videos`,
            { language: this.language.tmdb, include_video_language: `${this.language.short},en,null` },
            TTL,
        );
        let videos = pickVideos(answer, this.language.short);
        if (!videos.length) {
            // some titles have their videos only without a language filter
            const all = await this.client.get(
                `/${tmdb.kind}/${tmdb.id}/videos`,
                { include_video_language: 'en,ru,de,fr,es,it,pt,pl,nl,uk,zh,ja,ko,null' },
                TTL,
            );
            videos = pickVideos(all, this.language.short);
        }
        return { tmdbId: tmdb.id, videos };
    }

    /**
     * Where to watch a title in the country of the adapter (streaming, rent, buy)
     *
     * @param {{ id: string, title?: string, originalTitle?: string, year?: number | null, type?: string }} movie title
     * @param {unknown} [country] another country (two letters)
     * @returns {Promise<{ tmdbId: number | null, country: string, link: string, offers: Record<string, { name: string, logo: string }[]> }>} offers
     */
    async providers(movie, country) {
        const code = /^[A-Za-z]{2}$/.test(String(country || '')) ? String(country).toUpperCase() : this.country;
        const tmdb = await this.tmdbOf(movie);
        if (!tmdb) {
            return { tmdbId: null, country: code, link: '', offers: {} };
        }
        const answer = await this.client.get(`/${tmdb.kind}/${tmdb.id}/watch/providers`, {}, TTL);
        return { tmdbId: tmdb.id, ...pickProviders(answer, code) };
    }

    /**
     * Whether ioBroker.youtube-remote is installed and running
     *
     * @returns {Promise<boolean>} running
     */
    async youtubeRemoteAlive() {
        if (!/^youtube-remote\.\d+$/.test(this.youtubeRemote)) {
            return false;
        }
        try {
            const alive = await this.adapter.getForeignStateAsync(`system.adapter.${this.youtubeRemote}.alive`);
            return !!(alive && alive.val);
        } catch {
            return false;
        }
    }

    /**
     * The TVs of ioBroker.youtube-remote
     *
     * @returns {Promise<{ id: string, name: string, room?: string, active?: boolean }[]>} players, empty without the adapter
     */
    async youtubePlayers() {
        if (!(await this.youtubeRemoteAlive())) {
            return [];
        }
        const answer = await this.ask(this.youtubeRemote, 'getPlayers', {});
        return answer && Array.isArray(answer.players) ? answer.players : [];
    }

    /**
     * sendTo with a timeout
     *
     * @param {string} instance instance
     * @param {string} command command
     * @param {Record<string, unknown>} message message
     * @param {number} [ms] timeout
     * @returns {Promise<Record<string, unknown>>} answer
     */
    ask(instance, command, message, ms = 20000) {
        return Promise.race([
            this.adapter.sendToAsync(instance, command, message),
            new Promise((_, reject) => setTimeout(() => reject(new Error(`${instance} did not answer`)), ms).unref?.()),
        ]);
    }

    /**
     * Plays a trailer on a TV: in Lampa, or in the YouTube app through ioBroker.youtube-remote
     *
     * @param {{ key: string, name?: string }} video trailer
     * @param {string} title title of the movie
     * @param {{ on?: unknown, device?: unknown }} target on: lampa | youtube; device: name of the device
     * @returns {Promise<Record<string, unknown>>} answer
     */
    async play(video, title, target) {
        const on = String(target.on || '').toLowerCase();
        if (on === 'lampa') {
            if (!this.lampa) {
                throw new Error('The Lampa connection needs the web server of the adapter, which is not running');
            }
            return this.lampa.trailer(video.key, title, target.device);
        }
        if (on === 'youtube' || on === 'tv') {
            if (!(await this.youtubeRemoteAlive())) {
                throw new Error(
                    `${this.youtubeRemote} (ioBroker.youtube-remote) is not running: install it and pair the TV, or use on: lampa`,
                );
            }
            const message = { uri: video.key };
            if (target.device) {
                message.device = String(target.device);
            }
            const answer = await this.ask(this.youtubeRemote, 'play', message, 40000);
            if (answer && answer.error) {
                throw new Error(`YouTube on the TV: ${answer.error}${answer.reason ? ` (${answer.reason})` : ''}`);
            }
            return {
                on: 'youtube',
                device: answer && answer.device ? answer.device.name || answer.device.id : String(target.device || ''),
                status: answer && answer.pending ? 'pending' : 'playing',
                title,
                trailer: video.name,
            };
        }
        throw new Error('on must be lampa or youtube');
    }

    /**
     * Routes of the web app: trailers, providers, the TVs to play on, and playing; only pages of this server
     *
     * @param {import('express').Express} app express app
     */
    routes(app) {
        const json = express.json({ limit: '16kb' });
        const own = (req, res) => {
            const origin = req.get('origin');
            if (origin && origin !== `${req.protocol}://${req.get('host')}`) {
                res.status(403).json({ error: 'Only the MovieSwipe web app of this server may do this' });
                return false;
            }
            return true;
        };
        const movieOf = body => {
            const m = (body && body.movie) || {};
            const year = Number(m.year);
            return {
                id: String(m.id || '').slice(0, 64),
                title: String(m.title || '').slice(0, 200),
                originalTitle: String(m.originalTitle || '').slice(0, 200),
                year: Number.isInteger(year) && year > 1800 && year < 3000 ? year : null,
                type: String(m.type || '').slice(0, 30),
            };
        };
        const run = handler => async (req, res) => {
            if (!own(req, res)) {
                return;
            }
            try {
                res.json(await handler(req.body || {}));
            } catch (e) {
                res.status(409).json({ error: e.message });
            }
        };
        app.post(
            '/api/extras/info',
            json,
            run(async body => {
                const movie = movieOf(body);
                if (!this.localizer || !this.client) {
                    throw new Error('Trailers and providers need a TMDB API key in the MovieSwipe adapter settings');
                }
                // one failing part (TMDB busy, youtube-remote slow) does not hide the others
                const [trailers, providers, players] = await Promise.all([
                    this.trailers(movie).catch(e => {
                        this.adapter.log.debug(`Trailers of ${movie.id}: ${e.message}`);
                        return { videos: [] };
                    }),
                    this.providers(movie).catch(e => {
                        this.adapter.log.debug(`Providers of ${movie.id}: ${e.message}`);
                        return null;
                    }),
                    this.youtubePlayers().catch(() => []),
                ]);
                return {
                    videos: trailers.videos,
                    providers,
                    youtube: players.map(p => ({ id: p.id, name: p.name })),
                    lampa: this.lampa ? this.lampa.online().map(d => ({ name: d.name })) : [],
                };
            }),
        );
        app.post(
            '/api/extras/play',
            json,
            run(async body => {
                const key = String(body.key || '');
                if (!/^[\w-]{6,20}$/.test(key)) {
                    throw new Error('The trailer is missing');
                }
                return this.play({ key, name: String(body.name || '') }, String(body.title || '').slice(0, 200), {
                    on: body.on,
                    device: body.device,
                });
            }),
        );
    }
}

module.exports = { Extras, pickVideos, pickProviders, languageOf };
