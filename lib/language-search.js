'use strict';

/**
 * The search of the AI agents over the databases of several languages (TMDB source with further languages). The
 * ids are the same in every language, so an answer can be given in the language the agent asks in (`language`):
 * from the database of that language when there is one, otherwise from the main one. A title search that finds
 * nothing in the asked language looks in the other languages too (a Russian title asked in German) and shows the hits in
 * the asked language.
 */

/**
 * The language key of a language name or code: de, ru, zh-cn
 *
 * @param {unknown} language de, de-DE, DE, zh-CN …
 * @returns {string} key, empty when none was given
 */
function languageKey(language) {
    const s = String(language ?? '')
        .trim()
        .toLowerCase()
        .replace('_', '-');
    if (!s) {
        return '';
    }
    return s.startsWith('zh') ? 'zh-cn' : s.split('-')[0];
}

/** Search over the databases of several languages */
class LanguageSearch {
    /**
     * @param {{ run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<Record<string, unknown> | null>, stop: () => void }} main search of the main language
     * @param {string} mainLanguage key of the main language (de …)
     * @param {Map<string, { run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<Record<string, unknown> | null>, stop: () => void }>} [extras] searches of the further languages by key
     */
    constructor(main, mainLanguage, extras = new Map()) {
        this.main = main;
        this.mainLanguage = languageKey(mainLanguage);
        this.extras = extras;
    }

    /** @returns {string[]} keys of the languages with a database, the main one first */
    get languages() {
        return [this.mainLanguage, ...this.extras.keys()];
    }

    /**
     * The search of a language
     *
     * @param {string} key language key
     * @returns {{ run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<Record<string, unknown> | null>, stop: () => void }} search, the main one for a language without a database
     */
    of(key) {
        return (key && this.extras.get(key)) || this.main;
    }

    /**
     * Like MovieSearch.run, with the optional argument language
     *
     * @param {string} op operation
     * @param {Record<string, unknown>} [args] arguments
     * @param {string[]} [exclude] ids not to suggest
     * @returns {Promise<Record<string, unknown> | null>} answer
     */
    async run(op, args = {}, exclude = []) {
        const { language, ...rest } = args;
        const key = languageKey(language);
        const own = this.of(key);
        if (own === this.main && !this.extras.size) {
            return this.main.run(op, rest, exclude);
        }
        if (op === 'get' || op === 'brief') {
            return (
                (await this.ask(own, op, rest, exclude)) ||
                (own !== this.main ? this.main.run(op, rest, exclude) : null)
            );
        }
        if (op !== 'search') {
            if (op !== 'suggest' || own === this.main) {
                return this.main.run(op, rest, exclude); // genre keys are the same in every language
            }
            // suggestions from the asked language; while its database is still empty, from the main one
            const res = await this.ask(own, op, rest, exclude);
            return res && res.movies && res.movies.length ? res : this.main.run(op, rest, exclude);
        }
        const found =
            own === this.main ? await own.run('search', rest, exclude) : await this.ask(own, 'search', rest, exclude);
        if (found && (!rest.query || found.total > 0)) {
            return found;
        }
        // a title written in another language: the other databases, the hits shown in the asked language
        const others = [this.main, ...this.extras.values()].filter(s => s !== own);
        for (const other of others) {
            const hit =
                other === this.main
                    ? await other.run('search', rest, exclude)
                    : await this.ask(other, 'search', rest, exclude);
            if (hit && hit.total > 0) {
                const movies = await Promise.all(hit.movies.map(m => this.translate(own, m)));
                return { ...hit, movies };
            }
        }
        return found || { total: 0, offset: 0, movies: [] };
    }

    /**
     * Asks the database of a further language; one that is not loaded yet (no file before its first sync) answers
     * nothing instead of failing
     *
     * @param {{ run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<Record<string, unknown> | null>, stop: () => void }} search search
     * @param {string} op operation
     * @param {Record<string, unknown>} args arguments
     * @param {string[]} exclude ids not to suggest
     * @returns {Promise<Record<string, unknown> | null>} answer or null
     */
    async ask(search, op, args, exclude) {
        try {
            return await search.run(op, args, exclude);
        } catch {
            return null;
        }
    }

    /**
     * A hit of another language in the asked one, with the same fields
     *
     * @param {{ run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<Record<string, unknown> | null>, stop: () => void }} search search of the asked language
     * @param {Record<string, unknown>} movie hit
     * @returns {Promise<Record<string, unknown>>} hit in the asked language when its database has the title
     */
    async translate(search, movie) {
        if (movie.source) {
            return movie; // from another source (TMDB online, PoiskKino): as it is
        }
        const card = await this.ask(search, 'get', { id: movie.id }, []);
        if (!card) {
            return movie;
        }
        return Object.fromEntries(Object.keys(movie).map(k => [k, card[k] ?? movie[k]]));
    }

    /** stops every search */
    stop() {
        this.main.stop();
        for (const s of this.extras.values()) {
            s.stop();
        }
    }
}

module.exports = { LanguageSearch, languageKey };
