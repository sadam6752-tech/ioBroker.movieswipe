'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TmdbLocalize } = require('../lib/tmdb-localize');
const WebServerModule = require('../lib/web-server');

const WebServer = WebServerModule.WebServer || WebServerModule;

/** a TMDB client that knows one movie, in German and English */
function client() {
    const calls = [];
    return {
        calls,
        async get(apiPath, params) {
            calls.push([apiPath, params]);
            if (apiPath === '/search/movie') {
                return params.query === 'The Grinch'
                    ? { results: [{ id: 360920, original_title: 'The Grinch', release_date: '2018-11-08' }] }
                    : { results: [] };
            }
            if (apiPath === '/movie/360920') {
                if (params.language === 'de-DE') {
                    return {
                        title: 'Der Grinch',
                        overview: '',
                        credits: {
                            crew: [{ job: 'Director', name: 'Yarrow Cheney' }],
                            cast: [{ name: 'Otto Waalkes' }],
                        },
                    };
                }
                return { title: 'The Grinch', overview: 'A grumpy green creature' };
            }
            return null;
        },
    };
}

describe('cards in the language of the app, with the key of the adapter', () => {
    it('finds the title by its original name and answers in the asked language', async () => {
        const c = client();
        const l = new TmdbLocalize(c, 'ru-RU');
        const card = await l.localize({
            id: 'kp-1',
            language: 'de',
            title: 'Гринч',
            originalTitle: 'The Grinch',
            year: 2018,
            type: 'cartoon',
        });
        assert.deepStrictEqual(card, {
            tmdbId: 360920,
            title: 'Der Grinch',
            // no German description: the English one, marked
            description: 'A grumpy green creature',
            descriptionLanguage: 'en',
            director: 'Yarrow Cheney',
            cast: ['Otto Waalkes'],
        });
        assert.strictEqual(c.calls[0][1].language, 'en-US');
    });

    it('takes the id of a TMDB card and says when TMDB does not know a title', async () => {
        const c = client();
        const l = new TmdbLocalize(c);
        assert.strictEqual((await l.localize({ id: 'tmdb-360920', language: 'de' })).title, 'Der Grinch');
        assert.ok(!c.calls.some(([p]) => p.startsWith('/search')));
        assert.strictEqual((await l.localize({ id: 'kp-2', language: 'de', title: 'Нечто', year: 1982 })).tmdbId, null);
    });

    it('is served by the web server, and without a key the app is told so', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-loc-'));
        const adapter = { config: { dbToken: 'x' }, log: { debug() {}, info() {}, warn() {}, error() {} } };
        const server = new WebServer(adapter);
        await server.start(0, dir, '127.0.0.1', { dbFile: path.join(dir, 'db.json') }, null);
        try {
            const base = `http://127.0.0.1:${server.server.address().port}/api/localize`;
            assert.strictEqual((await fetch(`${base}?id=kp-1&lang=de`)).status, 503);
            adapter.localizer = new TmdbLocalize(client());
            const q = new URLSearchParams({
                id: 'kp-1',
                lang: 'de',
                title: 'Гринч',
                originalTitle: 'The Grinch',
                year: '2018',
            });
            const card = await (await fetch(`${base}?${q}`)).json();
            assert.strictEqual(card.title, 'Der Grinch');
            assert.strictEqual((await fetch(`${base}?lang=de`)).status, 400);
        } finally {
            await server.stop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
