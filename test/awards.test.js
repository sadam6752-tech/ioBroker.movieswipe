'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Awards, KEYS, entriesOf, qid } = require('../lib/awards');
const { runCommand } = require('../lib/agent-commands');

const uri = q => ({ type: 'uri', value: `http://www.wikidata.org/entity/${q}` });
const lit = v => ({ type: 'literal', value: String(v) });

/**
 * A row of the titles query
 *
 * @param {Record<string, unknown>} r tmdb, tv, kp, cat, win, t
 * @returns {Record<string, { value: string }>} binding
 */
function row(r) {
    const b = { cat: uri(r.cat), win: lit(r.win) };
    for (const k of ['tmdb', 'tv', 'kp', 't']) {
        if (r[k] !== undefined) {
            b[k] = lit(r[k]);
        }
    }
    return b;
}

function adapterMock() {
    const logs = [];
    return {
        logs,
        log: { info: m => logs.push(m), warn: m => logs.push(m), debug: () => {} },
        setTimeout: () => 1,
        setInterval: () => 2,
        clearTimeout: () => {},
        clearInterval: () => {},
    };
}

/**
 * A fetch that answers the three queries of each award
 *
 * @param {(query: string) => Record<string, unknown>[] | null} answer rows for a query, null for an error
 * @returns {typeof fetch} fetch
 */
function fetchMock(answer) {
    return async (url, opts) => {
        const query = new URLSearchParams(opts.body).get('query');
        const rows = answer(query);
        if (!rows) {
            return { ok: false, status: 503, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => ({ results: { bindings: rows } }) };
    };
}

describe('awards (Wikidata)', () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-awards-'));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('qid takes the item of a URI', () => {
        assert.strictEqual(qid('http://www.wikidata.org/entity/Q102427'), 'Q102427');
        assert.strictEqual(qid('nonsense'), '');
    });

    it('entriesOf builds ids of both sources, a win counts over a nomination, an undated duplicate goes', () => {
        const entries = entriesOf([
            row({ tmdb: 496243, kp: 1043758, cat: 'Q102427', win: 0, t: '2020-02-09T00:00:00Z' }),
            row({ tmdb: 496243, kp: 1043758, cat: 'Q102427', win: 1, t: '2020-02-09T00:00:00Z' }),
            row({ tmdb: 496243, kp: 1043758, cat: 'Q102427', win: 0 }),
            row({ tv: 1399, cat: 'Q1', win: 0 }),
        ]);
        assert.deepStrictEqual(entries, [
            [['tmdb-496243', 'kp-1043758'], 'Q102427', 2020, 1],
            [['tmdb-tv-1399'], 'Q1', 0, 0],
        ]);
    });

    it('loads from Wikidata, saves the file, answers by id, filter and for the app', async () => {
        const fetch = fetchMock(query => {
            if (query.includes('rdfs:label')) {
                return [
                    { cat: uri('Q102427'), label: { 'xml:lang': 'en', value: 'Academy Award for Best Picture' } },
                    { cat: uri('Q102427'), label: { 'xml:lang': 'ru', value: 'Премия «Оскар» за лучший фильм' } },
                ];
            }
            if (query.includes('wdt:P361|wdt:P31')) {
                return query.includes('wd:Q19020') ? [{ cat: uri('Q102427') }] : [];
            }
            if (query.includes('wd:Q102427')) {
                return [
                    row({ tmdb: 496243, kp: 1043758, cat: 'Q102427', win: 1, t: '2020-02-09T00:00:00Z' }),
                    row({ tmdb: 530915, kp: 1229975, cat: 'Q102427', win: 0, t: '2020-02-09T00:00:00Z' }),
                ];
            }
            return [];
        });
        const adapter = adapterMock();
        const awards = new Awards(adapter, dir, { fetch });
        const res = await awards.load();
        // every award but the Oscars has no category here: they count as failed, the Oscars are kept
        assert.deepStrictEqual(res.failed, KEYS.filter(k => !['oscar', 'cannes', 'berlin', 'venice'].includes(k)));
        assert.ok(awards.ready());
        assert.deepStrictEqual(awards.of('kp-1043758', 'ru'), [
            { award: 'oscar', category: 'Премия «Оскар» за лучший фильм', year: 2020, won: true },
        ]);
        assert.deepStrictEqual(awards.ids({ awards: ['oscar'], year: 2020, wins: true }).sort(), [
            'kp-1043758',
            'tmdb-496243',
        ]);
        assert.strictEqual(awards.ids({ awards: ['oscar'], year: 2020, wins: false }).length, 4);
        const app = awards.forApp('tmdb', 'en');
        assert.deepStrictEqual(app.awards, [{ key: 'oscar', titles: 2 }]);
        assert.deepStrictEqual(app.categories, { Q102427: ['oscar', 'Academy Award for Best Picture'] });
        assert.deepStrictEqual(app.titles['tmdb-496243'], [['Q102427', 2020, 1]]);
        assert.strictEqual(app.titles['kp-1043758'], undefined);

        // categories: by id, by English or Russian words, none for another award
        assert.deepStrictEqual(awards.categoriesFor(['oscar'], 'Q102427'), ['Q102427']);
        assert.deepStrictEqual(awards.categoriesFor(['oscar'], 'Best Picture'), ['Q102427']);
        assert.deepStrictEqual(awards.categoriesFor(['oscar'], 'лучший фильм'), ['Q102427']);
        assert.deepStrictEqual(awards.categoriesFor(['globe'], 'best picture'), []);
        assert.deepStrictEqual(awards.categoriesFor(['oscar'], 'best director'), []);
        assert.strictEqual(awards.ids({ awards: ['oscar'], wins: true, category: 'best picture' }).length, 2);
        assert.strictEqual(awards.ids({ awards: ['oscar'], wins: false, category: 'best director' }).length, 0);
        assert.deepStrictEqual(awards.categories('oscar', 'ru'), [
            { id: 'Q102427', name: 'Премия «Оскар» за лучший фильм', titles: 4 },
        ]);
        assert.deepStrictEqual(Awards.filterOf({ award: 'oscar', awardCategory: ' best picture ' }).category, 'best picture');

        // the file brings it back after a restart
        const again = new Awards(adapterMock(), dir, { fetch: () => Promise.reject(new Error('no net')) });
        await again.init();
        assert.deepStrictEqual(again.of('tmdb-496243').length, 1);
        assert.ok(again.age() < 60000);
    });

    it('an award that fails keeps its data of the last load', async () => {
        let fail = false;
        const fetch = fetchMock(query => {
            if (fail && query.includes('wd:Q179808')) {
                return null;
            }
            if (query.includes('rdfs:label')) {
                return [];
            }
            return query.includes('wd:Q179808') ? [row({ kp: 1, cat: 'Q179808', win: 1, t: '1999-05-23' })] : [];
        });
        const awards = new Awards(adapterMock(), dir, { fetch });
        await awards.load();
        assert.strictEqual(awards.of('kp-1')[0].award, 'cannes');
        fail = true;
        const res = await awards.load();
        assert.ok(res.failed.includes('cannes'));
        assert.strictEqual(awards.of('kp-1')[0].year, 1999);
        // the next check loads again although the data is fresh
        assert.ok(awards.data.failed.includes('cannes'));
    });

    it('filterOf checks the award keys', () => {
        assert.strictEqual(Awards.filterOf({}), null);
        assert.deepStrictEqual(Awards.filterOf({ award: 'Oscar', awardYear: '2020', awardWins: 'true' }), {
            awards: ['oscar'],
            year: 2020,
            wins: true,
        });
        assert.deepStrictEqual(Awards.filterOf({ award: 'any' }).awards, KEYS);
        assert.throws(() => Awards.filterOf({ award: 'razzie' }), /Unknown award "razzie"/);
    });

    it('agents: search with an award passes the ids, getMovie shows the awards', async () => {
        const calls = [];
        const ctx = {
            search: {
                run: async (op, args) => {
                    calls.push([op, args]);
                    if (op === 'get') {
                        return { id: 'tmdb-496243', title: 'Parasite' };
                    }
                    return { total: 0, offset: 0, movies: [] };
                },
            },
            history: { statuses: () => new Map(), excluded: () => [] },
            awards: {
                ready: () => true,
                ids: f => (f.wins ? ['tmdb-496243'] : ['tmdb-496243', 'tmdb-530915']),
                of: () => [{ award: 'oscar', category: 'Best Picture', year: 2020, won: true }],
            },
        };
        await runCommand('search', { award: 'oscar', awardYear: 2020, awardWins: true, sort: 'rating' }, ctx);
        assert.deepStrictEqual(calls[0], ['search', { sort: 'rating', ids: ['tmdb-496243'] }]);
        const card = await runCommand('getMovie', { id: 'tmdb-496243' }, ctx);
        assert.strictEqual(card.awards[0].award, 'oscar');
        const off = await runCommand('search', { award: 'oscar' }, { ...ctx, awardsOff: 'switched off' }).catch(
            e => e.message,
        );
        assert.strictEqual(off, 'switched off');
        const plain = await runCommand('search', { query: 'x' }, ctx);
        assert.ok(plain);
        assert.deepStrictEqual(calls[calls.length - 1], ['search', { query: 'x' }]);
    });
});
