'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./fs-utils');

/**
 * Film awards from Wikidata: winners and nominees of some awards, with the TMDB and the Kinopoisk id of each title.
 * Both databases use them (tmdb-<id>, tmdb-tv-<id>, kp-<id>); no API key and no request budget is needed.
 * The adapter loads them once a week into awards.json of its data directory.
 */

const ENDPOINT = 'https://query.wikidata.org/sparql';
/** a week between two loads */
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** the first load waits a little after the start, the sync and the web server come first */
const FIRST_DELAY_MS = 2 * 60 * 1000;
/** how often the age of the data is checked */
const CHECK_EVERY_MS = 6 * 3600 * 1000;
/** one query of Wikidata may take a minute */
const QUERY_TIMEOUT_MS = 90 * 1000;
/** languages of the category names */
const LANGUAGES = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh'];

/**
 * The awards: parents are awards whose categories (part of or instance of the award) count, prizes are single prizes
 */
const AWARDS = [
    { key: 'oscar', name: 'Academy Awards (Oscar)', parents: ['Q19020'] },
    { key: 'globe', name: 'Golden Globe Awards', parents: ['Q1011547'] },
    { key: 'bafta', name: 'BAFTA Film Awards', parents: ['Q732997'] },
    { key: 'emmy', name: 'Primetime Emmy Awards', parents: ['Q1044427'] },
    { key: 'cannes', name: "Cannes Film Festival (Palme d'Or, Grand Prix)", prizes: ['Q179808', 'Q844804'] },
    { key: 'berlin', name: 'Berlin International Film Festival (Golden Bear)', prizes: ['Q154590'] },
    { key: 'venice', name: 'Venice Film Festival (Golden Lion)', prizes: ['Q209459'] },
    { key: 'nika', name: 'Nika Award', parents: ['Q431668'] },
    { key: 'eagle', name: 'Golden Eagle Award (Russia)', parents: ['Q580231'] },
];
const KEYS = AWARDS.map(a => a.key);

/**
 * The query of the categories of an award
 *
 * @param {{ parents?: string[], prizes?: string[] }} award award
 * @returns {string} SPARQL
 */
function categoriesQuery(award) {
    const parents = (award.parents || []).map(q => `wd:${q}`).join(' ');
    return `SELECT DISTINCT ?cat WHERE { VALUES ?parent { ${parents} } { ?cat wdt:P361|wdt:P31 ?parent } UNION { BIND(?parent AS ?cat) } }`;
}

/**
 * The query of the titles that won or were nominated in some categories
 *
 * @param {string[]} cats category items (Q…)
 * @returns {string} SPARQL
 */
function titlesQuery(cats) {
    return (
        `SELECT ?tmdb ?tv ?kp ?cat ?win ?t WHERE { VALUES ?cat { ${cats.map(q => `wd:${q}`).join(' ')} } ` +
        '{ ?film p:P166 ?st . ?st ps:P166 ?cat . BIND(1 AS ?win) } UNION { ?film p:P1411 ?st . ?st ps:P1411 ?cat . BIND(0 AS ?win) } ' +
        'OPTIONAL { ?st pq:P585 ?t } OPTIONAL { ?film wdt:P4947 ?tmdb } OPTIONAL { ?film wdt:P4983 ?tv } ' +
        'OPTIONAL { ?film wdt:P2603 ?kp } FILTER(BOUND(?tmdb) || BOUND(?tv) || BOUND(?kp)) }'
    );
}

/**
 * The query of the names of categories
 *
 * @param {string[]} cats category items (Q…)
 * @returns {string} SPARQL
 */
function labelsQuery(cats) {
    return (
        `SELECT ?cat ?label WHERE { VALUES ?cat { ${cats.map(q => `wd:${q}`).join(' ')} } ?cat rdfs:label ?label . ` +
        `FILTER(LANG(?label) IN (${LANGUAGES.map(l => `"${l}"`).join(', ')})) }`
    );
}

/**
 * The item id of a Wikidata URI
 *
 * @param {unknown} uri URI like http://www.wikidata.org/entity/Q102427
 * @returns {string} Q102427, or '' when it is no item
 */
function qid(uri) {
    const m = /\/(Q\d+)$/.exec(String(uri || ''));
    return m ? m[1] : '';
}

/**
 * The value of a binding
 *
 * @param {Record<string, { value: string }>} b binding of a SPARQL result
 * @param {string} name variable
 * @returns {string} value or ''
 */
function val(b, name) {
    return b && b[name] ? String(b[name].value) : '';
}

/**
 * The entries of the answer of titlesQuery: one per title, category and year; a win counts over a nomination
 *
 * @param {Record<string, { value: string }>[]} bindings result rows
 * @returns {Array<[string[], string, number, number]>} [ids, category, year (0 unknown), win (1) or nomination (0)]
 */
function entriesOf(bindings) {
    const out = new Map();
    for (const b of bindings) {
        const ids = [];
        const tmdb = val(b, 'tmdb');
        const tv = val(b, 'tv');
        const kp = val(b, 'kp');
        if (/^\d+$/.test(tmdb)) {
            ids.push(`tmdb-${tmdb}`);
        }
        if (/^\d+$/.test(tv)) {
            ids.push(`tmdb-tv-${tv}`);
        }
        if (/^\d+$/.test(kp)) {
            ids.push(`kp-${kp}`);
        }
        const cat = qid(val(b, 'cat'));
        if (!ids.length || !cat) {
            continue;
        }
        const year = parseInt(val(b, 't').slice(0, 4), 10) || 0;
        const win = val(b, 'win') === '1' ? 1 : 0;
        const key = `${ids.join(',')}|${cat}|${year}`;
        const old = out.get(key);
        if (!old || win > old[3]) {
            out.set(key, [ids, cat, year, win]);
        }
    }
    // a nomination without a year beside a dated one of the same category is the same one
    const dated = new Set([...out.values()].filter(e => e[2]).map(e => `${e[0].join(',')}|${e[1]}`));
    return [...out.values()].filter(e => e[2] || !dated.has(`${e[0].join(',')}|${e[1]}`));
}

/**
 * Award data: loading from Wikidata, the file of the data directory and the index by title id
 */
class Awards {
    /**
     * @param {ioBroker.Adapter} adapter adapter (log, timers)
     * @param {string} dataDir data directory of the instance
     * @param {{ fetch?: typeof fetch, userAgent?: string }} [options] fetch for tests, user agent
     */
    constructor(adapter, dataDir, options = {}) {
        this.adapter = adapter;
        this.file = path.join(dataDir, 'awards.json');
        this.fetch = options.fetch || globalThis.fetch;
        this.userAgent =
            options.userAgent || 'ioBroker.movieswipe (https://github.com/sadam6752-tech/ioBroker.movieswipe)';
        // { updated, awards: { <key>: { updated, count, labels: { <category>: { <language>: name } }, entries } } }
        this.data = { updated: '', awards: {} };
        // title id → [{ award, cat, year, win }]
        this.index = new Map();
        /** category → award */
        this.catAward = new Map();
        /** category → its names in every language, lower case */
        this.catText = new Map();
        this.timer = null;
        this.loading = null;
        this.stopped = false;
    }

    /** Reads the file of the last load */
    async init() {
        try {
            const json = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
            if (json && json.awards && typeof json.awards === 'object') {
                this.data = json;
                this.build();
            }
        } catch (e) {
            if (e.code !== 'ENOENT') {
                this.adapter.log.warn(`Award data not read: ${e.message}`);
            }
        }
    }

    /** Loads the data now when it is older than a week, then checks it every few hours */
    schedule() {
        const check = () => {
            // a week old, or an award did not load last time (Wikidata busy): the next check tries again
            const failed = Array.isArray(this.data.failed) && this.data.failed.length > 0;
            if (!this.stopped && (this.age() > MAX_AGE_MS || failed)) {
                this.load().catch(e => this.adapter.log.warn(`Award data not loaded from Wikidata: ${e.message}`));
            }
        };
        this.timer = this.adapter.setTimeout(() => {
            this.timer = this.adapter.setInterval(check, CHECK_EVERY_MS);
            check();
        }, FIRST_DELAY_MS);
    }

    /** Stops the timers */
    stop() {
        this.stopped = true;
        if (this.timer) {
            this.adapter.clearTimeout(this.timer);
            this.adapter.clearInterval(this.timer);
            this.timer = null;
        }
    }

    /**
     * Milliseconds since the last load (Infinity when there is none)
     *
     * @returns {number} age
     */
    age() {
        const t = Date.parse(this.data.updated || '');
        return Number.isFinite(t) ? Date.now() - t : Infinity;
    }

    /**
     * Asks Wikidata
     *
     * @param {string} query SPARQL
     * @returns {Promise<Record<string, { value: string }>[]>} result rows
     */
    async sparql(query) {
        const res = await this.fetch(ENDPOINT, {
            method: 'POST',
            headers: {
                Accept: 'application/sparql-results+json',
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': this.userAgent,
            },
            body: new URLSearchParams({ query }).toString(),
            signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
        });
        if (!res.ok) {
            throw new Error(`Wikidata answered ${res.status}`);
        }
        const json = await res.json();
        return (json && json.results && json.results.bindings) || [];
    }

    /**
     * Loads every award from Wikidata, one after the other; an award that fails keeps its data of the last load
     *
     * @returns {Promise<{ titles: number, failed: string[] }>} number of titles and the awards not loaded
     */
    load() {
        if (!this.loading) {
            this.loading = this.loadAll().finally(() => {
                this.loading = null;
            });
        }
        return this.loading;
    }

    /**
     * @returns {Promise<{ titles: number, failed: string[] }>} number of titles and the awards not loaded
     */
    async loadAll() {
        const failed = [];
        for (const award of AWARDS) {
            if (this.stopped) {
                break;
            }
            try {
                const cats = award.prizes
                    ? award.prizes
                    : (await this.sparql(categoriesQuery(award))).map(b => qid(val(b, 'cat'))).filter(Boolean);
                if (!cats.length) {
                    throw new Error('no categories');
                }
                const entries = entriesOf(await this.sparql(titlesQuery(cats)));
                const used = [...new Set(entries.map(e => e[1]))];
                const labels = {};
                if (used.length) {
                    for (const b of await this.sparql(labelsQuery(used))) {
                        const cat = qid(val(b, 'cat'));
                        const lang = b.label && b.label['xml:lang'] ? String(b.label['xml:lang']) : '';
                        if (cat && lang) {
                            (labels[cat] = labels[cat] || {})[lang === 'zh' ? 'zh-cn' : lang] = val(b, 'label');
                        }
                    }
                }
                this.data.awards[award.key] = {
                    updated: new Date().toISOString(),
                    count: entries.length,
                    labels,
                    entries,
                };
            } catch (e) {
                failed.push(award.key);
                this.adapter.log.debug(`Award ${award.key} not loaded from Wikidata: ${e.message}`);
            }
        }
        if (failed.length < AWARDS.length) {
            this.data.updated = new Date().toISOString();
            this.data.failed = failed;
            this.build();
            await atomicWrite(this.file, JSON.stringify(this.data));
        }
        const titles = this.index.size;
        this.adapter.log.info(
            `Award data loaded from Wikidata: ${titles} title ids${
                failed.length ? `, not loaded this time: ${failed.join(', ')}` : ''
            }`,
        );
        return { titles, failed };
    }

    /** Builds the index by title id */
    build() {
        const index = new Map();
        const catAward = new Map();
        for (const key of KEYS) {
            const a = this.data.awards[key];
            if (!a || !Array.isArray(a.entries)) {
                continue;
            }
            for (const [ids, cat, year, win] of a.entries) {
                catAward.set(cat, key);
                for (const id of ids) {
                    let list = index.get(id);
                    if (!list) {
                        index.set(id, (list = []));
                    }
                    list.push({ award: key, cat, year, win });
                }
            }
        }
        this.index = index;
        this.catAward = catAward;
        // the names of a category in every language, for a search by words
        const catText = new Map();
        for (const key of KEYS) {
            const labels = (this.data.awards[key] && this.data.awards[key].labels) || {};
            for (const [cat, names] of Object.entries(labels)) {
                catText.set(cat, Object.values(names).join(' | ').toLowerCase().replace(/ё/g, 'е'));
            }
        }
        this.catText = catText;
    }

    /**
     * The categories of some awards that a category filter means: an item id (Q102427) or words of its name in any
     * language ("best picture", or the same in Russian)
     *
     * @param {string[]} awards award keys
     * @param {string} category id or words
     * @returns {string[]} categories
     */
    categoriesFor(awards, category) {
        const text = String(category || '')
            .trim()
            .toLowerCase()
            .replace(/ё/g, 'е');
        if (/^q\d+$/.test(text)) {
            const cat = text.toUpperCase();
            return awards.includes(this.catAward.get(cat) || '') ? [cat] : [];
        }
        const words = text.split(/[\s,;]+/).filter(Boolean);
        return [...this.catAward.entries()]
            .filter(
                ([cat, award]) => awards.includes(award) && words.every(w => (this.catText.get(cat) || '').includes(w)),
            )
            .map(([cat]) => cat);
    }

    /**
     * The categories of an award with their names and the number of titles, most titles first
     *
     * @param {string} award award key
     * @param {string} [language] language of the names
     * @returns {Array<{ id: string, name: string, titles: number }>} categories
     */
    categories(award, language) {
        const counts = new Map();
        for (const list of this.index.values()) {
            for (const cat of new Set(list.filter(e => e.award === award).map(e => e.cat))) {
                counts.set(cat, (counts.get(cat) || 0) + 1);
            }
        }
        return [...counts.entries()]
            .map(([id, titles]) => ({ id, name: this.label(id, language), titles }))
            .sort((a, b) => b.titles - a.titles);
    }

    /**
     * Whether data was loaded at least once
     *
     * @returns {boolean} true with data
     */
    ready() {
        return this.index.size > 0;
    }

    /**
     * The name of a category in a language (English, else any)
     *
     * @param {string} cat category
     * @param {string} [language] language
     * @returns {string} name
     */
    label(cat, language = 'en') {
        const a = this.data.awards[this.catAward.get(cat) || ''];
        const names = (a && a.labels && a.labels[cat]) || {};
        const lang = String(language || 'en').toLowerCase();
        return names[lang] || names[lang.split('-')[0]] || names.en || Object.values(names)[0] || cat;
    }

    /**
     * The awards of a title, wins first, newest first
     *
     * @param {string} id title id
     * @param {string} [language] language of the category names
     * @returns {Array<{ award: string, category: string, year: number | null, won: boolean }>} awards
     */
    of(id, language) {
        return (this.index.get(String(id)) || [])
            .slice()
            .sort((a, b) => b.win - a.win || b.year - a.year)
            .map(e => ({ award: e.award, category: this.label(e.cat, language), year: e.year || null, won: !!e.win }));
    }

    /**
     * Checks the award filter of an agent: award keys (one or a list), awardYear, awardWins
     *
     * @param {Record<string, unknown>} args arguments
     * @returns {{ awards: string[], year?: number, wins: boolean } | null} filter, null without one
     */
    static filterOf(args) {
        const raw = args.award ?? args.awards;
        const list = (Array.isArray(raw) ? raw : raw === undefined || raw === null || raw === '' ? [] : [raw])
            .map(a => String(a).toLowerCase().trim())
            .filter(Boolean);
        const any = list.includes('any') || list.includes('all');
        const unknown = list.filter(a => !KEYS.includes(a) && a !== 'any' && a !== 'all');
        if (unknown.length) {
            throw new Error(`Unknown award "${unknown.join(', ')}", use one of: ${KEYS.join(', ')} or any`);
        }
        const year = args.awardYear === undefined || args.awardYear === '' ? undefined : Number(args.awardYear);
        const wins = args.awardWins === true || args.awardWins === 'true';
        const category = String(args.awardCategory ?? '').trim();
        if (!list.length && year === undefined && !wins && !category) {
            return null;
        }
        return {
            awards: any || !list.length ? KEYS : list,
            year: Number.isFinite(year) ? year : undefined,
            wins,
            ...(category ? { category } : {}),
        };
    }

    /**
     * Title ids that match an award filter
     *
     * @param {{ awards: string[], year?: number, wins: boolean, category?: string }} filter filter
     * @returns {string[]} ids
     */
    ids(filter) {
        const cats = filter.category ? new Set(this.categoriesFor(filter.awards, filter.category)) : null;
        const out = [];
        for (const [id, list] of this.index) {
            if (
                list.some(
                    e =>
                        filter.awards.includes(e.award) &&
                        (!cats || cats.has(e.cat)) &&
                        (filter.year === undefined || e.year === filter.year) &&
                        (!filter.wins || e.win),
                )
            ) {
                out.push(id);
            }
        }
        return out;
    }

    /**
     * The data for the app: awards and categories by title id of one source, category names in one language
     *
     * @param {string} source tmdb or poiskkino (else both)
     * @param {string} language language of the category names
     * @returns {{ updated: string, awards: Array<{ key: string, titles: number }>, categories: Record<string, [string, string]>, titles: Record<string, Array<[string, number, number]>> }} data
     */
    forApp(source, language) {
        const prefix = source === 'tmdb' ? 'tmdb-' : source === 'poiskkino' ? 'kp-' : '';
        const titles = {};
        const categories = {};
        const counts = {};
        for (const [id, list] of this.index) {
            if (prefix && !id.startsWith(prefix)) {
                continue;
            }
            titles[id] = list.map(e => {
                if (!categories[e.cat]) {
                    categories[e.cat] = [e.award, this.label(e.cat, language)];
                }
                return [e.cat, e.year, e.win];
            });
            for (const award of new Set(list.map(e => e.award))) {
                counts[award] = (counts[award] || 0) + 1;
            }
        }
        return {
            updated: this.data.updated,
            awards: KEYS.filter(k => counts[k]).map(key => ({ key, titles: counts[key] })),
            categories,
            titles,
        };
    }

    /**
     * Route of the app: GET /api/awards?source=tmdb|poiskkino&lang=de
     *
     * @param {import('express').Express} app express app
     */
    routes(app) {
        app.get('/api/awards', (req, res) => {
            const q = req.query || {};
            const source = String(q.source || '');
            const lang = String(q.lang || 'en').slice(0, 10);
            res.set('Cache-Control', 'no-store');
            res.json(this.forApp(source, lang));
        });
    }
}

module.exports = { Awards, AWARDS, KEYS, entriesOf, categoriesQuery, titlesQuery, labelsQuery, qid };
