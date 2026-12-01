'use strict';

/**
 * PoiskKino asked directly, only as a second source: when an AI agent looks for a title that the database of the
 * chosen source does not have. PoiskKino allows 200 requests per day and key and the sync needs them, so these
 * lookups have a small budget of their own (default 20 per day, kept across restarts), one request at a time.
 */

const fs = require('node:fs');
const path = require('node:path');
const { convertMovie } = require('../scripts/poiskkino-sync.cjs');
const { slim, brief } = require('./movie-search');

const MIN_INTERVAL_MS = 250;
const TTL = 24 * 3600 * 1000;

/** PoiskKino lookups by title and by id, for titles the chosen source does not have */
class PoiskkinoOnline {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance (log, setTimeout)
     * @param {object} options options
     * @param {string} options.apiKey a PoiskKino API key
     * @param {boolean} [options.euServer] use the EU mirror
     * @param {number} [options.dailyLimit] lookups per day (1-50, default 20)
     * @param {string} options.dataDir data directory (budget file)
     * @param {(url: string, init: object) => Promise<{ status: number, json: () => Promise<unknown> }>} [options.fetch] fetch, for tests
     * @param {(ms: number) => Promise<void>} [options.sleep] waits, for tests
     * @param {() => number} [options.now] clock, for tests
     */
    constructor(adapter, options) {
        this.adapter = adapter;
        this.apiKey = options.apiKey;
        this.base = options.euServer ? 'https://eu-api.poiskkino.dev' : 'https://api.poiskkino.dev';
        this.dayLimit = Math.min(50, Math.max(1, Math.round(Number(options.dailyLimit) || 20)));
        this.file = path.join(options.dataDir, '.poiskkino-online.json');
        this.fetch = options.fetch || ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20000) }));
        this.sleep = options.sleep || (ms => new Promise(resolve => adapter.setTimeout(resolve, ms)));
        this.now = options.now || (() => Date.now());
        this.cache = new Map();
        this.queue = Promise.resolve();
        this.last = 0;
        this.budget = this.readBudget();
    }

    /** @returns {string} the local day */
    today() {
        const d = new Date(this.now());
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }

    /** @returns {{ day: string, requestsToday: number }} budget of today */
    readBudget() {
        try {
            const b = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (b && b.day === this.today() && Number.isFinite(b.requestsToday)) {
                return b;
            }
        } catch {
            // no file yet
        }
        return { day: this.today(), requestsToday: 0 };
    }

    /**
     * One request: cached, queued, counted
     *
     * @param {string} apiPath path with query
     * @returns {Promise<unknown>} answer, null when nothing was found or the budget is used up
     */
    get(apiPath) {
        const hit = this.cache.get(apiPath);
        if (hit && this.now() - hit.t < TTL) {
            return Promise.resolve(hit.value);
        }
        const task = this.queue.then(async () => {
            if (this.budget.day !== this.today()) {
                this.budget = { day: this.today(), requestsToday: 0 };
            }
            if (this.budget.requestsToday >= this.dayLimit) {
                this.adapter.log.debug('PoiskKino lookups of today used up');
                return null;
            }
            const wait = this.last + MIN_INTERVAL_MS - this.now();
            if (wait > 0) {
                await this.sleep(wait);
            }
            this.last = this.now();
            this.budget.requestsToday++;
            try {
                fs.mkdirSync(path.dirname(this.file), { recursive: true });
                fs.writeFileSync(this.file, JSON.stringify(this.budget));
            } catch (e) {
                this.adapter.log.debug(`PoiskKino budget not saved: ${e.message}`);
            }
            const res = await this.fetch(`${this.base}${apiPath}`, {
                headers: { 'X-API-KEY': this.apiKey, Accept: 'application/json' },
            });
            if (res.status !== 200) {
                this.adapter.log.debug(`PoiskKino answered ${res.status}`);
                return null;
            }
            const value = await res.json();
            this.cache.set(apiPath, { t: this.now(), value });
            return value;
        });
        this.queue = task.catch(() => undefined);
        return task;
    }

    /**
     * The operations of MovieSearch that make sense for a lookup: search by title, get and brief by kp- id
     *
     * @param {string} op search, get, brief
     * @param {Record<string, unknown>} [args] arguments
     * @returns {Promise<unknown>} answer like MovieSearch, null or an empty list when nothing was found
     */
    async run(op, args = {}) {
        if (op === 'search') {
            const query = String(args.query || '').trim();
            if (!query) {
                return { total: 0, offset: 0, movies: [] };
            }
            const answer = await this.get(`/v1.4/movie/search?page=1&limit=10&query=${encodeURIComponent(query)}`);
            const movies = ((answer && answer.docs) || [])
                .filter(d => d && d.poster && d.poster.url)
                .map(d => slim(convertMovie(d)))
                .map(brief);
            return { total: movies.length, offset: 0, movies };
        }
        if (op === 'get' || op === 'brief') {
            const m = /^kp-(\d+)$/.exec(String(args.id || ''));
            if (!m) {
                return null;
            }
            const doc = await this.get(`/v1.4/movie/${m[1]}`);
            if (!doc || !doc.id) {
                return null;
            }
            const movie = convertMovie(doc);
            const s = slim(movie);
            if (op === 'brief') {
                return { id: s.id, title: s.title, originalTitle: s.originalTitle || '', year: s.year, type: s.type };
            }
            return { ...brief(s), cast: movie.cast, description: movie.description, poster: movie.poster };
        }
        return null;
    }

    /** nothing to stop */
    stop() {}
}

module.exports = { PoiskkinoOnline };
