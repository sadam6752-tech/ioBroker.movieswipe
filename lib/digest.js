'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./fs-utils');

const FILE = 'digest.json';
const DAY = 24 * 60 * 60 * 1000;

/**
 * Head line of the digest in the languages of ioBroker
 */
const HEAD = {
    en: '🍿 New in MovieSwipe:',
    de: '🍿 Neu in MovieSwipe:',
    ru: '🍿 Новое в MovieSwipe:',
    pt: '🍿 Novidades no MovieSwipe:',
    nl: '🍿 Nieuw in MovieSwipe:',
    fr: '🍿 Nouveautés dans MovieSwipe :',
    it: '🍿 Novità in MovieSwipe:',
    es: '🍿 Novedades en MovieSwipe:',
    pl: '🍿 Nowości w MovieSwipe:',
    uk: '🍿 Нове в MovieSwipe:',
    'zh-cn': '🍿 MovieSwipe 新片：',
};

/**
 * The next time of a weekday and time of day (local time)
 *
 * @param {number} weekday 0 Sunday … 6 Saturday
 * @param {string} time HH:MM
 * @param {number} now timestamp
 * @returns {number} timestamp
 */
function nextRun(weekday, time, now) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim()) || [null, '19', '00'];
    const d = new Date(now);
    d.setHours(Math.min(Number(m[1]), 23), Math.min(Number(m[2]), 59), 0, 0);
    let days = (weekday - d.getDay() + 7) % 7;
    if (days === 0 && d.getTime() <= now) {
        days = 7;
    }
    d.setDate(d.getDate() + days);
    return d.getTime();
}

/**
 * Weekly digest of the titles that came into the database since the last one, best rated and closest to the taste
 * of the household first; sent to the messenger of the household settings. The database has no date of addition,
 * so the digest keeps the ids of its last run.
 */
class Digest {
    /**
     * @param {ioBroker.Adapter} adapter adapter
     * @param {string} dataDir data directory of the instance
     * @param {{ search: { run: (op: string, args: Record<string, unknown>, exclude?: string[]) => Promise<unknown> }, excluded: () => string[], tasteIds: () => string[], send: (text: string, movies: Record<string, unknown>[]) => Promise<void>, language: () => string }} deps search, what to leave out, taste, sending, language
     */
    constructor(adapter, dataDir, deps) {
        this.adapter = adapter;
        this.file = path.join(dataDir, FILE);
        this.deps = deps;
        this.timer = null;
        this.state = { ids: null, lastRun: 0 };
        try {
            const json = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            this.state = { ids: Array.isArray(json.ids) ? json.ids : null, lastRun: Number(json.lastRun) || 0 };
        } catch {
            // first run
        }
    }

    /**
     * Plans the next digest
     *
     * @param {number} weekday 0 Sunday … 6 Saturday, -1 off
     * @param {string} time HH:MM local time
     * @param {number} [now] timestamp, for tests
     */
    schedule(weekday, time, now = Date.now()) {
        this.stop();
        if (!(weekday >= 0 && weekday <= 6)) {
            return;
        }
        const at = nextRun(weekday, time, now);
        this.adapter.log.debug(`Digest: next one ${new Date(at).toString()}`);
        this.timer = this.adapter.setTimeout(
            async () => {
                this.timer = null;
                try {
                    await this.run();
                } catch (e) {
                    this.adapter.log.warn(`Digest failed: ${e.message}`);
                }
                this.schedule(weekday, time);
            },
            Math.max(1000, at - now),
        );
    }

    /**
     * The best titles that are new since the last digest (on the first run: the best of the last two years)
     *
     * @param {{ count?: number, byTaste?: boolean, keep?: boolean }} [options] count, by taste (default true), keep the ids as seen
     * @returns {Promise<{ since: number, total: number, movies: Record<string, unknown>[], first: boolean }>} titles
     */
    async newTitles(options = {}) {
        const count = Math.min(Math.max(Number(options.count) || 5, 1), 20);
        const ids = await this.deps.search.run('ids', {});
        const exclude = this.deps.excluded();
        const tasteIds = options.byTaste === false ? undefined : this.deps.tasteIds();
        let answer;
        const first = !this.state.ids;
        if (first) {
            const year = new Date().getFullYear();
            const res = await this.deps.search.run('search', {
                yearFrom: year - 1,
                minRating: 6.5,
                sort: 'rating',
                limit: 20,
            });
            const fresh = (res.movies || []).map(m => m.id);
            answer = await this.deps.search.run('rank', { ids: fresh, count, tasteIds }, exclude);
        } else {
            const known = new Set(this.state.ids);
            const fresh = ids.filter(id => !known.has(id));
            answer = await this.deps.search.run('rank', { ids: fresh, count, tasteIds }, exclude);
        }
        const since = this.state.lastRun;
        if (options.keep) {
            this.state = { ids, lastRun: Date.now() };
            try {
                fs.mkdirSync(path.dirname(this.file), { recursive: true });
                atomicWrite(this.file, JSON.stringify(this.state));
            } catch (e) {
                this.adapter.log.warn(`Digest: could not save its state: ${e.message}`);
            }
        }
        return { since, total: answer.total, movies: answer.movies, first };
    }

    /**
     * Text of a digest
     *
     * @param {Record<string, unknown>[]} movies titles
     * @param {string} language language of ioBroker
     * @returns {string} text
     */
    textOf(movies, language) {
        const head = HEAD[language] || HEAD.en;
        const lines = movies.map(m => {
            const genres = Array.isArray(m.genres) ? m.genres.slice(0, 3).join(', ') : '';
            return `• ${m.title}${m.year ? ` (${m.year})` : ''}${m.rating ? ` ★ ${m.rating}` : ''}${genres ? ` · ${genres}` : ''}`;
        });
        return [head, ...lines].join('\n');
    }

    /** Builds and sends the digest; nothing new: nothing is sent */
    async run() {
        const { movies, total } = await this.newTitles({ keep: true });
        if (!movies.length) {
            this.adapter.log.info('Digest: nothing new since the last one');
            return;
        }
        const text = this.textOf(movies, this.deps.language());
        this.adapter.log.info(`Digest: ${movies.length} of ${total} new titles sent`);
        await this.adapter.setStateAsync('household.digest', text, true);
        await this.deps.send(text, movies);
    }

    /** Stops the timer */
    stop() {
        if (this.timer) {
            this.adapter.clearTimeout(this.timer);
            this.timer = null;
        }
    }
}

module.exports = { Digest, nextRun, HEAD, DAY };
