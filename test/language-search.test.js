'use strict';

const assert = require('node:assert');
const { LanguageSearch, languageKey } = require('../lib/language-search');
const { CombinedSearch } = require('../lib/combined-search');

/** a search over a few titles of one language */
function db(movies, { broken = false } = {}) {
    const calls = [];
    return {
        calls,
        stopped: false,
        stop() {
            this.stopped = true;
        },
        async run(op, args = {}) {
            calls.push([op, args]);
            if (broken) {
                throw new Error('no file yet');
            }
            if (op === 'search') {
                const hits = movies
                    .filter(m => !args.query || m.title.toLowerCase().includes(String(args.query).toLowerCase()))
                    .map(m => ({ id: m.id, title: m.title, year: m.year }));
                return { total: hits.length, offset: 0, movies: hits };
            }
            if (op === 'get' || op === 'brief') {
                return movies.find(m => m.id === args.id) || null;
            }
            if (op === 'suggest') {
                return { movies: movies.map(m => ({ id: m.id, title: m.title })) };
            }
            return { keys: true };
        },
    };
}

const DE = [
    { id: 'tmdb-7', title: 'Der Grinch', year: 2018, description: 'Ein grüner Griesgram' },
    { id: 'tmdb-8', title: 'Die Unglaublichen', year: 2004, description: 'Superhelden' },
];
const RU = [{ id: 'tmdb-7', title: 'Гринч', year: 2018, description: 'Зелёный ворчун' }];

describe('search in the language of the agent', () => {
    it('normalizes language names', () => {
        assert.deepStrictEqual(['de', 'de-DE', 'RU', 'zh-CN', 'zh_cn', '', undefined].map(languageKey), [
            'de',
            'de',
            'ru',
            'zh-cn',
            'zh-cn',
            '',
            '',
        ]);
    });

    it('answers from the database of the asked language, else from the main one', async () => {
        const s = new LanguageSearch(db(DE), 'de-DE', new Map([['ru', db(RU)]]));
        assert.deepStrictEqual(s.languages, ['de', 'ru']);
        assert.strictEqual((await s.run('get', { id: 'tmdb-7', language: 'ru' })).title, 'Гринч');
        assert.strictEqual((await s.run('get', { id: 'tmdb-7' })).title, 'Der Grinch');
        assert.strictEqual((await s.run('get', { id: 'tmdb-7', language: 'fr' })).title, 'Der Grinch');
        // a title the further language does not have yet comes from the main one
        assert.strictEqual((await s.run('get', { id: 'tmdb-8', language: 'ru' })).title, 'Die Unglaublichen');
        assert.deepStrictEqual(
            (await s.run('suggest', { type: 'movie', language: 'ru' })).movies.map(m => m.title),
            ['Гринч'],
        );
    });

    it('finds a title written in another language and shows it in the asked one', async () => {
        const s = new LanguageSearch(db(DE), 'de', new Map([['ru', db(RU)]]));
        // Russian words, asked in German
        const de = await s.run('search', { query: 'Гринч', language: 'de' });
        assert.deepStrictEqual(de.movies, [{ id: 'tmdb-7', title: 'Der Grinch', year: 2018 }]);
        // German words, asked in Russian
        const ru = await s.run('search', { query: 'Grinch', language: 'ru' });
        assert.deepStrictEqual(ru.movies, [{ id: 'tmdb-7', title: 'Гринч', year: 2018 }]);
        // the language argument does not reach the search of one database
        assert.ok(!JSON.stringify(s.main.calls).includes('"language"'));
    });

    it('a further language without a file yet does not break anything', async () => {
        const s = new LanguageSearch(db(DE), 'de', new Map([['ru', db([], { broken: true })]]));
        assert.strictEqual((await s.run('get', { id: 'tmdb-7', language: 'ru' })).title, 'Der Grinch');
        assert.strictEqual((await s.run('search', { query: 'Grinch', language: 'ru' })).total, 1);
        assert.strictEqual((await s.run('suggest', { type: 'movie', language: 'ru' })).movies.length, 2);
        s.stop();
        assert.ok(s.main.stopped);
    });

    it('works under the search over two sources', async () => {
        const s = new CombinedSearch(new LanguageSearch(db(DE), 'de', new Map([['ru', db(RU)]])), [], /^tmdb-/);
        assert.strictEqual((await s.run('get', { id: 'tmdb-7', language: 'ru' })).title, 'Гринч');
    });
});
