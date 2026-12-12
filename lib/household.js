'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { atomicWrite } = require('./fs-utils');

const FILE = 'household.json';
/** Likes older than this do not make a match any more */
const MATCH_DAYS = 60;
const DAY = 24 * 60 * 60 * 1000;
const MAX_MATCHES = 500;
const MAX_VOTED = 20000;
const VOTES = ['like', 'dislike', 'clear'];
/** Swipes of an app without a name: they count for the taste, not for matches */
const ANON = '*';
/** Likes the app may upload at once (its favorites from before) */
const MAX_UPLOAD = 2000;

/**
 * Text of a match note in the languages of ioBroker; {names}, {title}
 */
const MATCH_TEXT = {
    en: '🎬 Match! {names} all want to watch "{title}"',
    de: '🎬 Treffer! {names} wollen alle „{title}“ sehen',
    ru: '🎬 Совпадение! {names} хотят посмотреть «{title}»',
    pt: '🎬 Combinação! {names} querem ver "{title}"',
    nl: '🎬 Match! {names} willen allemaal "{title}" kijken',
    fr: '🎬 Match ! {names} veulent tous regarder « {title} »',
    it: '🎬 Match! {names} vogliono tutti guardare "{title}"',
    es: '🎬 ¡Coincidencia! {names} quieren ver "{title}"',
    pl: '🎬 Dopasowanie! {names} chcą obejrzeć „{title}”',
    uk: '🎬 Збіг! {names} хочуть подивитися «{title}»',
    'zh-cn': '🎬 匹配！{names} 都想看《{title}》',
};

/** The word between the last two names */
const AND = {
    en: 'and',
    de: 'und',
    ru: 'и',
    pt: 'e',
    nl: 'en',
    fr: 'et',
    it: 'e',
    es: 'y',
    pl: 'i',
    uk: 'і',
    'zh-cn': '和',
};

/**
 * Names of the objects
 */
const NAMES = {
    root: {
        en: 'Household: swipes of everyone',
        de: 'Haushalt: Swipes aller',
        ru: 'Семья: свайпы всех',
        pt: 'Casa: swipes de todos',
        nl: 'Huishouden: swipes van iedereen',
        fr: 'Foyer : swipes de chacun',
        it: 'Famiglia: swipe di tutti',
        es: 'Hogar: swipes de todos',
        pl: 'Dom: przesunięcia wszystkich',
        uk: 'Родина: свайпи всіх',
        'zh-cn': '家庭：所有人的滑动',
    },
    lastMatch: {
        en: 'Last match (JSON)',
        de: 'Letzter Treffer (JSON)',
        ru: 'Последнее совпадение (JSON)',
        pt: 'Última combinação (JSON)',
        nl: 'Laatste match (JSON)',
        fr: 'Dernier match (JSON)',
        it: 'Ultimo match (JSON)',
        es: 'Última coincidencia (JSON)',
        pl: 'Ostatnie dopasowanie (JSON)',
        uk: 'Останній збіг (JSON)',
        'zh-cn': '最近的匹配（JSON）',
    },
    matchText: {
        en: 'Last match as text',
        de: 'Letzter Treffer als Text',
        ru: 'Последнее совпадение текстом',
        pt: 'Última combinação como texto',
        nl: 'Laatste match als tekst',
        fr: 'Dernier match en texte',
        it: 'Ultimo match come testo',
        es: 'Última coincidencia como texto',
        pl: 'Ostatnie dopasowanie jako tekst',
        uk: 'Останній збіг текстом',
        'zh-cn': '最近的匹配（文本）',
    },
    digest: {
        en: 'Last digest of new titles',
        de: 'Letzte Übersicht neuer Titel',
        ru: 'Последняя подборка новинок',
        pt: 'Último resumo de novos títulos',
        nl: 'Laatste overzicht van nieuwe titels',
        fr: 'Dernier résumé des nouveaux titres',
        it: 'Ultimo riepilogo dei nuovi titoli',
        es: 'Último resumen de títulos nuevos',
        pl: 'Ostatnie zestawienie nowych tytułów',
        uk: 'Остання добірка новинок',
        'zh-cn': '最近的新片摘要',
    },
    profiles: {
        en: 'Names that swiped (JSON)',
        de: 'Namen, die geswipt haben (JSON)',
        ru: 'Имена, которые свайпали (JSON)',
        pt: 'Nomes que fizeram swipe (JSON)',
        nl: 'Namen die swipeten (JSON)',
        fr: 'Noms qui ont swipé (JSON)',
        it: 'Nomi che hanno fatto swipe (JSON)',
        es: 'Nombres que hicieron swipe (JSON)',
        pl: 'Imiona, które przesuwały (JSON)',
        uk: 'Імена, які свайпали (JSON)',
        'zh-cn': '滑动过的名字（JSON）',
    },
};

/**
 * Cleans a text sent by the web app
 *
 * @param {unknown} v value
 * @param {number} max maximal length
 * @returns {string} text
 */
function clean(v, max) {
    return (
        String(v ?? '')
            // eslint-disable-next-line no-control-regex -- control characters are removed on purpose
            .replace(/[\u0000-\u001f<>]/g, '')
            .trim()
            .slice(0, max)
    );
}

/**
 * A title for comparing: lower case, "ё" as "е", only letters and digits
 *
 * @param {unknown} s title
 * @returns {string} key
 */
function normTitle(s) {
    return String(s ?? '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * "A and B", "A, B and C"
 *
 * @param {string[]} names names
 * @param {string} and the word "and"
 * @returns {string} list
 */
function joinNames(names, and) {
    return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${and} ${names[names.length - 1]}`;
}

/**
 * Swipes of everyone in the household: each phone or browser of the MovieSwipe app sends its swipes with a name,
 * a title liked by two or more names is a match (a note goes to a messenger and to states)
 */
class Household {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance
     * @param {string} dataDir data directory of the instance
     * @param {{ onMatch?: (match: Record<string, unknown>) => Promise<void> | void }} [options] what to do on a match
     */
    constructor(adapter, dataDir, options = {}) {
        this.adapter = adapter;
        this.file = path.join(dataDir, FILE);
        this.mount = `${adapter.namespace}.storage`;
        this.onMatch = options.onMatch || null;
        /** likes without a name are taken only with the taste switched on in the settings */
        this.tasteOn = options.tasteOn || (() => false);
        /** titles the household dealt with elsewhere (marked watched or skipped, Lampa bookmarks) */
        this.seenElsewhere = options.seenElsewhere || (() => []);
        /* votes by title and name, the titles, the matches */
        this.data = { votes: {}, movies: {}, matches: [] };
        this.saving = Promise.resolve();
    }

    /** Loads the data (the local file, else the copy in the file storage) and creates the states */
    async init() {
        let text = null;
        try {
            text = fs.readFileSync(this.file, 'utf8');
        } catch {
            try {
                if (await this.adapter.fileExistsAsync(this.mount, FILE)) {
                    const { file } = await this.adapter.readFileAsync(this.mount, FILE);
                    text = Buffer.isBuffer(file) ? file.toString('utf8') : String(file);
                }
            } catch (e) {
                this.adapter.log.warn(`Could not read the household swipes from the file storage: ${e.message}`);
            }
        }
        if (text) {
            try {
                const json = JSON.parse(text);
                this.data = {
                    votes: json.votes && typeof json.votes === 'object' ? json.votes : {},
                    movies: json.movies && typeof json.movies === 'object' ? json.movies : {},
                    matches: Array.isArray(json.matches) ? json.matches : [],
                };
            } catch (e) {
                this.adapter.log.warn(`Household swipes are invalid and start empty: ${e.message}`);
            }
        }
        await this.adapter.setObjectNotExistsAsync('household', {
            type: 'channel',
            common: { name: NAMES.root },
            native: {},
        });
        for (const [id, role] of [
            ['lastMatch', 'json'],
            ['matchText', 'text'],
            ['digest', 'text'],
            ['profiles', 'json'],
        ]) {
            await this.adapter.setObjectNotExistsAsync(`household.${id}`, {
                type: 'state',
                common: {
                    name: NAMES[id],
                    role,
                    type: 'string',
                    read: true,
                    write: false,
                    def: id === 'profiles' ? '[]' : '',
                },
                native: {},
            });
        }
        await this.adapter.setStateChangedAsync('household.profiles', JSON.stringify(this.profiles()), true);
    }

    /**
     * Saves the data locally and in the file storage, one save after the other
     *
     * @returns {Promise<void>} done
     */
    save() {
        this.saving = this.saving.then(async () => {
            const data = JSON.stringify(this.data);
            try {
                fs.mkdirSync(path.dirname(this.file), { recursive: true });
                atomicWrite(this.file, data);
            } catch (e) {
                this.adapter.log.warn(`Could not save the household swipes: ${e.message}`);
            }
            try {
                await this.adapter.writeFileAsync(this.mount, FILE, data);
            } catch (e) {
                this.adapter.log.warn(`Could not copy the household swipes to the file storage: ${e.message}`);
            }
        });
        return this.saving;
    }

    /**
     * Every name that swiped, sorted
     *
     * @returns {string[]} names
     */
    profiles() {
        const names = new Set();
        for (const votes of Object.values(this.data.votes)) {
            Object.keys(votes)
                .filter(n => n !== ANON)
                .forEach(n => names.add(n));
        }
        return [...names].sort((a, b) => a.localeCompare(b));
    }

    /**
     * A swipe of a name
     *
     * @param {unknown} profile name
     * @param {Record<string, unknown>} movie id, title, originalTitle, year, type, poster
     * @param {unknown} vote like | dislike | clear
     * @param {number} [now] timestamp, for tests
     * @returns {Promise<{ match: Record<string, unknown> | null, likedBy: string[] }>} a new match, and the other names that like the title
     */
    async vote(profile, movie, vote, now = Date.now()) {
        const name = clean(profile, 40).replace(/^\*+$/, '') || ANON;
        if (name === ANON && !this.tasteOn()) {
            throw new Error('Swipes without a name need "Use watched and liked titles" in the adapter settings');
        }
        const id = clean(movie && movie.id, 64);
        const v = String(vote);
        if (!name || !id || !VOTES.includes(v)) {
            throw new Error('name, movie id and vote (like, dislike, clear) are needed');
        }
        const known = this.profiles();
        const votes = (this.data.votes[id] = this.data.votes[id] || {});
        if (v === 'clear') {
            delete votes[name];
            if (!Object.keys(votes).length) {
                delete this.data.votes[id];
                delete this.data.movies[id];
            }
        } else {
            votes[name] = { v, ts: now };
            const year = Number(movie.year);
            this.data.movies[id] = {
                title: clean(movie.title, 200),
                originalTitle: clean(movie.originalTitle, 200),
                year: Number.isInteger(year) && year > 1800 && year < 3000 ? year : null,
                type: clean(movie.type, 30),
                poster: /^https?:\/\//.test(String(movie.poster || '')) ? clean(movie.poster, 400) : '',
            };
        }
        this.trim();
        const since = now - MATCH_DAYS * DAY;
        // the same title in the other catalog (PoiskKino and TMDB ids differ): original title and year
        const same = this.sameTitle(id);
        const likedBy = [
            ...new Set(
                same.flatMap(other =>
                    Object.entries(this.data.votes[other] || {})
                        .filter(([n, e]) => n !== ANON && e.v === 'like' && e.ts >= since)
                        .map(([n]) => n),
                ),
            ),
        ];
        this.adapter.log.debug(
            `Household: ${name} ${v} ${id} "${(this.data.movies[id] || {}).title || ''}", liked by ${likedBy.join(', ') || 'nobody'}`,
        );
        let match = null;
        if (v === 'like' && likedBy.length >= 2 && !this.data.matches.some(m => same.includes(m.id))) {
            this.data.matches.push({ id, profiles: likedBy.sort((a, b) => a.localeCompare(b)), ts: now });
            if (this.data.matches.length > MAX_MATCHES) {
                this.data.matches = this.data.matches.slice(-MAX_MATCHES);
            }
            match = this.matchOf(this.data.matches[this.data.matches.length - 1]);
        }
        await this.save();
        if (name !== ANON && !known.includes(name)) {
            this.adapter.log.info(`Household: "${name}" swipes in MovieSwipe now`);
            await this.adapter.setStateChangedAsync('household.profiles', JSON.stringify(this.profiles()), true);
        }
        if (match) {
            await this.announce(match);
        }
        return { match, likedBy: likedBy.filter(n => n !== name) };
    }

    /**
     * Ids of the same title: the id itself, and titles of the other catalog with the same original title (else
     * title), the same kind and a year at most one off
     *
     * @param {string} id id
     * @returns {string[]} ids
     */
    sameTitle(id) {
        const m = this.data.movies[id];
        const key = movie => normTitle(movie.originalTitle || movie.title);
        if (!m || !key(m)) {
            return [id];
        }
        const series = movie => /series/.test(String(movie.type || ''));
        const ids = [id];
        for (const [other, o] of Object.entries(this.data.movies)) {
            if (
                other !== id &&
                key(o) === key(m) &&
                series(o) === series(m) &&
                (!m.year || !o.year || Math.abs(Number(m.year) - Number(o.year)) <= 1)
            ) {
                ids.push(other);
            }
        }
        return ids;
    }

    /** Keeps the number of titles bounded: the oldest votes go first */
    trim() {
        const ids = Object.keys(this.data.votes);
        if (ids.length <= MAX_VOTED) {
            return;
        }
        const newest = id => Math.max(...Object.values(this.data.votes[id]).map(e => e.ts));
        ids.sort((a, b) => newest(a) - newest(b));
        for (const id of ids.slice(0, ids.length - MAX_VOTED)) {
            delete this.data.votes[id];
            delete this.data.movies[id];
        }
    }

    /**
     * A match with its title
     *
     * @param {{ id: string, profiles: string[], ts: number }} m match
     * @returns {Record<string, unknown>} match
     */
    matchOf(m) {
        return { id: m.id, ...(this.data.movies[m.id] || {}), profiles: m.profiles, ts: m.ts };
    }

    /**
     * Text of a match in a language
     *
     * @param {Record<string, unknown>} match match
     * @param {string} [language] language of ioBroker
     * @returns {string} text
     */
    textOf(match, language) {
        const lang = MATCH_TEXT[language || ''] ? language : 'en';
        const title = `${match.title || match.originalTitle || match.id}${match.year ? ` (${match.year})` : ''}`;
        return MATCH_TEXT[lang]
            .replace('{names}', joinNames(Array.isArray(match.profiles) ? match.profiles.map(String) : [], AND[lang]))
            .replace('{title}', title);
    }

    /**
     * Writes the states of a match and tells onMatch
     *
     * @param {Record<string, unknown>} match match
     */
    async announce(match) {
        const text = this.textOf(
            match,
            (this.adapter.config && this.adapter.config.notifyLanguage) || this.adapter.systemLanguage,
        );
        this.adapter.log.info(`Household: ${text}`);
        await this.adapter.setStateAsync('household.lastMatch', JSON.stringify(match), true);
        await this.adapter.setStateAsync('household.matchText', text, true);
        if (this.onMatch) {
            try {
                await this.onMatch({ ...match, text });
            } catch (e) {
                this.adapter.log.warn(`Household: could not send the match: ${e.message}`);
            }
        }
    }

    /**
     * The matches, newest first
     *
     * @param {number} [limit] how many
     * @returns {Record<string, unknown>[]} matches
     */
    matches(limit = 50) {
        return this.data.matches
            .slice()
            .reverse()
            .slice(0, limit)
            .map(m => this.matchOf(m));
    }

    /**
     * Ids someone in the household liked, newest first (for the taste profile)
     *
     * @returns {string[]} ids
     */
    likedIds() {
        return this.likes().map(e => e.id);
    }

    /**
     * The titles someone liked, with the time of the last like, newest first
     *
     * @returns {{ id: string, ts: number }[]} likes
     */
    likes() {
        return Object.entries(this.data.votes)
            .map(([id, votes]) => {
                const likes = Object.values(votes).filter(e => e.v === 'like');
                return { id, ts: likes.length ? Math.max(...likes.map(e => e.ts)) : 0 };
            })
            .filter(e => e.ts)
            .sort((a, b) => b.ts - a.ts);
    }

    /**
     * The titles someone disliked and nobody liked, with the time of the last dislike, newest first
     *
     * @returns {{ id: string, ts: number }[]} dislikes
     */
    dislikes() {
        return Object.entries(this.data.votes)
            .map(([id, votes]) => {
                const all = Object.values(votes);
                const dislikes = all.filter(e => e.v === 'dislike');
                const liked = all.some(e => e.v === 'like');
                return { id, ts: dislikes.length && !liked ? Math.max(...dislikes.map(e => e.ts)) : 0 };
            })
            .filter(e => e.ts)
            .sort((a, b) => b.ts - a.ts);
    }

    /**
     * Ids someone disliked and nobody liked (tonight leaves them out)
     *
     * @returns {string[]} ids
     */
    dislikedIds() {
        return Object.entries(this.data.votes)
            .filter(([, votes]) => {
                const all = Object.values(votes);
                return all.some(e => e.v === 'dislike') && !all.some(e => e.v === 'like');
            })
            .map(([id]) => id);
    }

    /**
     * Likes of the app from before (its favorites), uploaded once: they count for the taste only; a title that has
     * a swipe of the app already is left as it is
     *
     * @param {unknown} likes [{ id, ts }]
     * @param {number} [now] timestamp, for tests
     * @returns {Promise<{ added: number }>} number of new likes
     */
    async upload(likes, now = Date.now()) {
        if (!this.tasteOn()) {
            throw new Error('Likes for the taste need "Use watched and liked titles" in the adapter settings');
        }
        if (!Array.isArray(likes)) {
            throw new Error('likes must be a list of { id, ts }');
        }
        let added = 0;
        for (const like of likes.slice(0, MAX_UPLOAD)) {
            const id = clean(like && like.id, 64);
            const ts = Number(like && like.ts);
            if (!id) {
                continue;
            }
            const votes = (this.data.votes[id] = this.data.votes[id] || {});
            if (votes[ANON]) {
                continue;
            }
            votes[ANON] = { v: 'like', ts: Number.isFinite(ts) && ts > 0 && ts <= now ? ts : now };
            added++;
        }
        if (added) {
            this.trim();
            await this.save();
            this.adapter.log.info(`Household: the app uploaded ${added} liked titles for the taste profile`);
        }
        return { added };
    }

    /**
     * Titles others liked that a name has not swiped yet (also not in the other catalog), newest first: the app
     * shows them first, so a match can happen
     *
     * @param {string} name name
     * @param {number} [limit] how many
     * @param {number} [now] timestamp, for tests
     * @returns {Record<string, unknown>[]} titles with the names that liked them
     */
    pending(name, limit = 50, now = Date.now()) {
        const since = now - MATCH_DAYS * DAY;
        const out = [];
        const seen = new Set();
        const list = Object.entries(this.data.votes)
            .map(([id, votes]) => {
                const likes = Object.entries(votes).filter(
                    ([n, e]) => n !== name && n !== ANON && e.v === 'like' && e.ts >= since,
                );
                return { id, by: likes.map(([n]) => n), ts: Math.max(0, ...likes.map(([, e]) => e.ts)) };
            })
            .filter(e => e.by.length)
            .sort((a, b) => b.ts - a.ts);
        for (const e of list) {
            if (seen.has(e.id)) {
                continue;
            }
            const same = this.sameTitle(e.id);
            same.forEach(id => seen.add(id));
            if (same.some(id => this.data.votes[id] && this.data.votes[id][name])) {
                continue;
            }
            out.push({ id: e.id, ...(this.data.movies[e.id] || {}), by: e.by });
            if (out.length >= limit) {
                break;
            }
        }
        return out;
    }

    /**
     * Titles the swipe page of a name should not offer again: what this name swiped (also the same title of the
     * other catalog), what the household marked watched or skipped, and the Lampa bookmarks
     *
     * @param {string} name name, empty for none
     * @returns {string[]} ids
     */
    seen(name) {
        const out = new Set();
        if (name) {
            for (const [id, votes] of Object.entries(this.data.votes)) {
                if (votes[name]) {
                    this.sameTitle(id).forEach(x => out.add(x));
                }
            }
        }
        let other = [];
        try {
            other = this.seenElsewhere() || [];
        } catch (e) {
            this.adapter.log.debug(`Household: titles seen elsewhere not read: ${e.message}`);
        }
        for (const id of other) {
            this.sameTitle(String(id)).forEach(x => out.add(x));
        }
        return [...out];
    }

    /**
     * The likes of a name, newest first
     *
     * @param {string} name name
     * @returns {string[]} ids
     */
    likesOf(name) {
        return Object.entries(this.data.votes)
            .filter(([, votes]) => votes[name] && votes[name].v === 'like')
            .sort((a, b) => b[1][name].ts - a[1][name].ts)
            .map(([id]) => id);
    }

    /**
     * Routes for the web app: swipes and matches; only pages of this server may send swipes
     *
     * @param {import('express').Express} app express app
     */
    routes(app) {
        const json = express.json({ limit: '16kb' });
        app.post('/api/household/swipe', json, async (req, res) => {
            const origin = req.get('origin');
            if (origin && origin !== `${req.protocol}://${req.get('host')}`) {
                res.status(403).json({ error: 'Only the MovieSwipe web app of this server may do this' });
                return;
            }
            const body = req.body || {};
            try {
                res.json(await this.vote(body.profile, body.movie || {}, body.vote));
            } catch (e) {
                res.status(400).json({ error: e.message });
            }
        });
        app.post('/api/household/likes', express.json({ limit: '256kb' }), async (req, res) => {
            const origin = req.get('origin');
            if (origin && origin !== `${req.protocol}://${req.get('host')}`) {
                res.status(403).json({ error: 'Only the MovieSwipe web app of this server may do this' });
                return;
            }
            try {
                res.json(await this.upload((req.body || {}).likes));
            } catch (e) {
                res.status(400).json({ error: e.message });
            }
        });
        app.get('/api/household/seen', (req, res) => {
            res.set('Cache-Control', 'no-store');
            res.json({ ids: this.seen(clean(req.query && req.query.profile, 40)) });
        });
        app.get('/api/household', (req, res) => {
            res.set('Cache-Control', 'no-store');
            const profile = clean(req.query && req.query.profile, 40);
            res.json({
                profiles: this.profiles(),
                matches: this.matches(),
                ...(profile ? { pending: this.pending(profile) } : {}),
            });
        });
    }
}

module.exports = { Household, MATCH_DAYS, MATCH_TEXT, NAMES, ANON, joinNames };
