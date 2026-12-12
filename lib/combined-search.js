'use strict';

/**
 * The search of the AI agents over the chosen source and, as a second step, the other one: when a title search finds
 * nothing in the chosen source, or an id belongs to the other source, the next source is asked. Suggestions and the
 * genre keys come from the chosen source only. Answers from another source carry `source`.
 */
class CombinedSearch {
    /**
     * @param {{ run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<unknown>, stop: () => void }} primary search of the chosen source (MovieSearch or TmdbOnline)
     * @param {{ name: string, search: { run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<unknown>, stop: () => void }, ids: RegExp }[]} fallbacks next sources in order
     * @param {RegExp} primaryIds ids of the chosen source
     */
    constructor(primary, fallbacks, primaryIds) {
        this.primary = primary;
        this.fallbacks = fallbacks.filter(f => f && f.search);
        this.primaryIds = primaryIds;
    }

    /**
     * Like MovieSearch.run
     *
     * @param {string} op operation
     * @param {Record<string, unknown>} [args] arguments
     * @param {string[]} [exclude] ids not to suggest
     * @returns {Promise<unknown>} answer
     */
    async run(op, args = {}, exclude = []) {
        if (op === 'get' || op === 'brief') {
            const id = String(args.id ?? '');
            if (this.primaryIds.test(id)) {
                const own = await this.primary.run(op, args, exclude);
                if (own) {
                    return own;
                }
            }
            for (const f of this.fallbacks) {
                if (f.ids.test(id)) {
                    const other = await this.ask(f, op, args);
                    if (other) {
                        return { ...other, source: f.name };
                    }
                }
            }
            return this.primaryIds.test(id) ? null : this.primary.run(op, args, exclude);
        }
        // details of titles of both sources (a profile of what was watched): each source answers for its own ids
        if (op === 'details') {
            const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
            const out = [];
            const own = ids.filter(id => this.primaryIds.test(id));
            if (own.length) {
                const res = await this.ask({ name: '', search: this.primary }, op, { ...args, ids: own });
                out.push(...(Array.isArray(res) ? res : []));
            }
            for (const f of this.fallbacks) {
                const theirs = ids.filter(id => !this.primaryIds.test(id) && f.ids.test(id));
                if (theirs.length && f.search !== this.primary) {
                    const res = await this.ask(f, op, { ...args, ids: theirs });
                    out.push(...(Array.isArray(res) ? res.map(m => ({ ...m, source: f.name })) : []));
                }
            }
            return out;
        }
        // titles like a title of the other source: that source knows it and its neighbours
        if (op === 'similar' && !this.primaryIds.test(String(args.id ?? ''))) {
            const f = this.fallbacks.find(x => x.ids.test(String(args.id ?? '')));
            if (f) {
                const other = await f.search.run(op, args, exclude);
                return {
                    ...other,
                    source: f.name,
                    movies: ((other && other.movies) || []).map(m => ({ ...m, source: f.name })),
                };
            }
        }
        const own = await this.primary.run(op, args, exclude);
        // a title search that found nothing: the next source
        if (op === 'search' && args.query && !args.ids && own && own.total === 0) {
            for (const f of this.fallbacks) {
                const other = await this.ask(f, op, args);
                if (other && other.total > 0) {
                    return {
                        ...other,
                        source: f.name,
                        movies: other.movies.map(m => ({ ...m, source: f.name })),
                        note: `Not in the database of the chosen source; found in ${f.name}.`,
                    };
                }
            }
        }
        return own;
    }

    /**
     * Asks a second source; its failure is no failure of the search
     *
     * @param {{ name: string, search: { run: (op: string, args?: Record<string, unknown>) => Promise<unknown> } }} f source
     * @param {string} op operation
     * @param {Record<string, unknown>} args arguments
     * @returns {Promise<unknown>} answer or null
     */
    async ask(f, op, args) {
        try {
            return await f.search.run(op, args);
        } catch {
            return null;
        }
    }

    /** stops every source */
    stop() {
        this.primary.stop();
        for (const f of this.fallbacks) {
            if (f.search !== this.primary) {
                f.search.stop();
            }
        }
    }
}

module.exports = { CombinedSearch };
