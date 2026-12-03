'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./fs-utils');

const FILE = 'digest.json';
const DAY = 24 * 60 * 60 * 1000;
/** How often the database is looked at for new titles (the database has no date of addition) */
const OBSERVE_MS = 6 * 60 * 60 * 1000;
/** Titles already sent are remembered up to this number */
const MAX_SENT = 5000;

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

/** Sections of a digest, in this order */
const SECTION_TYPES = ['movie', 'series', 'cartoon', 'anime'];

/** Titles of the sections */
const SECTIONS = {
    movie: {
        en: '🎬 Movies',
        de: '🎬 Filme',
        ru: '🎬 Фильмы',
        pt: '🎬 Filmes',
        nl: '🎬 Films',
        fr: '🎬 Films',
        it: '🎬 Film',
        es: '🎬 Películas',
        pl: '🎬 Filmy',
        uk: '🎬 Фільми',
        'zh-cn': '🎬 电影',
    },
    series: {
        en: '📺 Series',
        de: '📺 Serien',
        ru: '📺 Сериалы',
        pt: '📺 Séries',
        nl: '📺 Series',
        fr: '📺 Séries',
        it: '📺 Serie',
        es: '📺 Series',
        pl: '📺 Seriale',
        uk: '📺 Серіали',
        'zh-cn': '📺 剧集',
    },
    cartoon: {
        en: '🧸 Cartoons',
        de: '🧸 Zeichentrick',
        ru: '🧸 Мультфильмы',
        pt: '🧸 Desenhos animados',
        nl: '🧸 Tekenfilms',
        fr: '🧸 Dessins animés',
        it: '🧸 Cartoni animati',
        es: '🧸 Dibujos animados',
        pl: '🧸 Kreskówki',
        uk: '🧸 Мультфільми',
        'zh-cn': '🧸 动画',
    },
    anime: {
        en: '🐉 Anime',
        de: '🐉 Anime',
        ru: '🐉 Аниме',
        pt: '🐉 Anime',
        nl: '🐉 Anime',
        fr: '🐉 Anime',
        it: '🐉 Anime',
        es: '🐉 Anime',
        pl: '🐉 Anime',
        uk: '🐉 Аніме',
        'zh-cn': '🐉 日本动画',
    },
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
 * A number within limits
 *
 * @param {unknown} value value
 * @param {number} min lowest
 * @param {number} max highest
 * @param {number} fallback without a number
 * @returns {number} number
 */
function within(value, min, max, fallback) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n > 0 ? Math.min(Math.max(n, min), max) : fallback;
}

/**
 * Digest of the titles that came into the database in the last days, highest rated first; sent to the messenger of
 * the household settings. The database has no date of addition, so the digest notes when it first saw each title
 * (every 6 hours) and remembers what it sent.
 */
class Digest {
    /**
     * @param {ioBroker.Adapter} adapter adapter
     * @param {string} dataDir data directory of the instance
     * @param {{ search: { run: (op: string, args: Record<string, unknown>, exclude?: string[]) => Promise<unknown> }, excluded: () => string[], tasteIds: () => string[], send: (digest: { text: string, head: string, movies: Record<string, unknown>[], sections: { title: string, movies: Record<string, unknown>[] }[] }) => Promise<void>, language: () => string, days?: () => number, count?: () => number, types?: () => string[], genres?: () => string[] }} deps search, what to leave out, taste, sending, language, period, titles per section, types and genres
     */
    constructor(adapter, dataDir, deps) {
        this.adapter = adapter;
        this.file = path.join(dataDir, FILE);
        this.deps = deps;
        this.timer = null;
        this.observer = null;
        /** seen: id → first seen (0: in the database before the digest watched it); since: start of watching */
        this.state = { seen: null, since: 0, sent: [], lastRun: 0 };
        try {
            const json = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (json.seen && typeof json.seen === 'object') {
                this.state.seen = json.seen;
                this.state.since = Number(json.since) || 0;
            } else if (Array.isArray(json.ids)) {
                // 1.11.0 kept the ids of its last run
                this.state.seen = Object.fromEntries(json.ids.map(id => [id, 0]));
                this.state.since = Number(json.lastRun) || Date.now();
            }
            this.state.sent = Array.isArray(json.sent) ? json.sent.map(String) : [];
            this.state.lastRun = Number(json.lastRun) || 0;
        } catch {
            // first run
        }
    }

    /** Saves what was seen and sent */
    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            atomicWrite(this.file, JSON.stringify(this.state));
        } catch (e) {
            this.adapter.log.warn(`Digest: could not save its state: ${e.message}`);
        }
    }

    /**
     * Notes the titles that are new in the database
     *
     * @param {number} [now] timestamp, for tests
     * @returns {Promise<string[]>} the ids of the database
     */
    async observe(now = Date.now()) {
        const ids = (await this.deps.search.run('ids', {})) || [];
        if (!this.state.seen) {
            // the first look: everything there is was there before
            this.state.seen = Object.fromEntries(ids.map(id => [id, 0]));
            this.state.since = now;
            this.save();
            return ids;
        }
        let added = 0;
        for (const id of ids) {
            if (!(id in this.state.seen)) {
                this.state.seen[id] = now;
                added++;
            }
        }
        if (added) {
            this.save();
        }
        return ids;
    }

    /** Looks for new titles now and every 6 hours, so their dates are right whatever the day of the digest */
    watch() {
        const look = () =>
            this.observe().catch(e => this.adapter.log.debug(`Digest: could not look at the database: ${e.message}`));
        if (!this.observer) {
            this.observer = this.adapter.setInterval(look, OBSERVE_MS);
            look();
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
        if (this.timer) {
            this.adapter.clearTimeout(this.timer);
            this.timer = null;
        }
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
     * The highest rated titles that came into the database in the last days and were not sent yet, in sections by
     * type (when the digest has not watched that long and found nothing: the best of the last two years)
     *
     * @param {{ count?: number, days?: number, types?: string[], genres?: string[], byTaste?: boolean, keep?: boolean, now?: number }} [options] titles per section, days back, types (movie, series, cartoon, anime), genres (any of them), closest to the taste first (default: by rating only), remember them as sent
     * @returns {Promise<{ days: number, total: number, movies: Record<string, unknown>[], sections: { type: string, total: number, movies: Record<string, unknown>[] }[], first: boolean }>} titles
     */
    async newTitles(options = {}) {
        const now = options.now || Date.now();
        const count = within(options.count ?? (this.deps.count && this.deps.count()), 1, 20, 5);
        const days = within(options.days ?? (this.deps.days && this.deps.days()), 1, 365, 7);
        const asked = options.types ?? (this.deps.types && this.deps.types());
        const types = (Array.isArray(asked) && asked.length ? asked : SECTION_TYPES)
            .map(t => String(t).toLowerCase())
            .filter(t => SECTION_TYPES.includes(t));
        const genresAsked = options.genres ?? (this.deps.genres && this.deps.genres());
        const genres = Array.isArray(genresAsked) ? genresAsked.map(String).filter(Boolean) : [];
        await this.observe(now);
        const exclude = [...this.deps.excluded(), ...this.state.sent];
        const tasteIds = options.byTaste ? this.deps.tasteIds() : undefined;
        const from = now - days * DAY;
        const fresh = Object.entries(this.state.seen || {})
            .filter(([, ts]) => ts > 0 && ts >= from)
            .map(([id]) => id);
        const rankAll = async idsOf => {
            const sections = [];
            for (const type of types) {
                const ids = await idsOf(type);
                const answer = await this.deps.search.run(
                    'rank',
                    { ids, count, tasteIds, types: [type], genres },
                    exclude,
                );
                sections.push({ type, total: answer.total, movies: answer.movies });
            }
            return sections;
        };
        let sections = await rankAll(async () => fresh);
        // watching for a shorter time than the period: there may be new titles it could not see
        const first = sections.every(x => !x.movies.length) && this.state.since > from;
        if (first) {
            const year = new Date(now).getFullYear();
            sections = await rankAll(async type => {
                const query = { type, yearFrom: year - 1, minRating: 6.5, sort: 'rating', limit: 20 };
                let res;
                try {
                    res = await this.deps.search.run('search', genres.length ? { ...query, genres } : query);
                } catch {
                    // a genre the database does not know: rank filters the genres
                    res = await this.deps.search.run('search', query);
                }
                return (res.movies || []).map(m => m.id);
            });
        }
        sections = sections.filter(x => x.movies.length);
        const movies = sections.flatMap(x => x.movies);
        if (options.keep) {
            this.state.sent = [...this.state.sent, ...movies.map(m => String(m.id))].slice(-MAX_SENT);
            this.state.lastRun = now;
            this.save();
        }
        const total = sections.reduce((n, x) => n + (x.total || 0), 0);
        return { days, total, movies, sections, first };
    }

    /**
     * Line of a title in the digest
     *
     * @param {Record<string, unknown>} m title
     * @returns {string} line
     */
    static lineOf(m) {
        const genres = Array.isArray(m.genres) ? m.genres.slice(0, 3).join(', ') : '';
        return `${m.title}${m.year ? ` (${m.year})` : ''}${m.rating ? ` ★ ${m.rating}` : ''}${genres ? ` · ${genres}` : ''}`;
    }

    /**
     * Title of a section
     *
     * @param {string} type movie, series, cartoon, anime
     * @param {string} language language of the notes
     * @returns {string} title
     */
    static sectionOf(type, language) {
        const texts = SECTIONS[type] || SECTIONS.movie;
        return texts[language] || texts.en;
    }

    /**
     * Text of a digest
     *
     * @param {{ type: string, movies: Record<string, unknown>[] }[]} sections titles by type
     * @param {string} language language of the notes
     * @returns {string} text
     */
    textOf(sections, language) {
        const lines = [HEAD[language] || HEAD.en];
        for (const section of sections) {
            if (sections.length > 1) {
                lines.push('', Digest.sectionOf(section.type, language));
            }
            lines.push(...section.movies.map(m => `• ${Digest.lineOf(m)}`));
        }
        return lines.join('\n');
    }

    /** Builds and sends the digest; nothing new: nothing is sent */
    async run() {
        const { movies, sections, total, days } = await this.newTitles({ keep: true });
        if (!movies.length) {
            this.adapter.log.info(`Digest: nothing new in the last ${days} days`);
            return;
        }
        const language = this.deps.language();
        const text = this.textOf(sections, language);
        this.adapter.log.info(`Digest: ${movies.length} of ${total} new titles sent`);
        await this.adapter.setStateAsync('household.digest', text, true);
        await this.deps.send({
            text,
            head: HEAD[language] || HEAD.en,
            movies,
            sections: sections.map(x => ({ title: Digest.sectionOf(x.type, language), movies: x.movies })),
        });
    }

    /** Stops the timers */
    stop() {
        if (this.timer) {
            this.adapter.clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.observer) {
            this.adapter.clearInterval(this.observer);
            this.observer = null;
        }
    }
}

module.exports = { Digest, nextRun, HEAD, DAY, SECTIONS, SECTION_TYPES };
