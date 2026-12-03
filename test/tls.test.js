'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { decideTls, HTTPS_PORT } = require('../lib/tls');
const WebServerModule = require('../lib/web-server');

const WebServer = WebServerModule.WebServer || WebServerModule;
const PEM = { key: 'KEY', cert: 'CERT' };

describe('HTTPS of the web app', () => {
    it('is off unless switched on', async () => {
        assert.deepStrictEqual(await decideTls({}, async () => [PEM]), { mode: 'off' });
        assert.deepStrictEqual(
            await decideTls({ https: false, certPublic: 'a', certPrivate: 'b' }, async () => [PEM]),
            {
                mode: 'off',
            },
        );
    });

    it('loads the chosen certificate of ioBroker, on its own port', async () => {
        const asked = [];
        const load = async (...names) => {
            asked.push(names);
            return [{ key: 'KEY', cert: 'CERT', ca: 'CA' }, false];
        };
        const d = await decideTls(
            { https: true, certPublic: ' pub ', certPrivate: 'priv', certChained: 'chain' },
            load,
        );
        assert.deepStrictEqual(d, { mode: 'https', port: HTTPS_PORT, key: 'KEY', cert: 'CERT', ca: 'CA' });
        assert.deepStrictEqual(asked, [['pub', 'priv', 'chain']]);
        const other = await decideTls({ https: true, httpsPort: 8443, certPublic: 'p', certPrivate: 'k' }, async () => [
            PEM,
        ]);
        assert.strictEqual(other.port, 8443);
        assert.strictEqual(other.ca, undefined);
    });

    it('explains why it is unavailable', async () => {
        const reason = async (config, load = async () => [PEM]) =>
            (await decideTls({ https: true, ...config }, load)).reason;
        assert.match(await reason({}), /no public certificate and private key/);
        assert.match(await reason({ port: 3443, certPublic: 'p', certPrivate: 'k' }), /is the HTTP port/);
        assert.match(
            await reason({ certPublic: 'p', certPrivate: 'k' }, async () => [undefined]),
            /not in the certificate collection/,
        );
        assert.match(
            await reason({ certPublic: 'p', certPrivate: 'k' }, async () => {
                throw new Error('boom');
            }),
            /could not be loaded: boom/,
        );
    });

    it('tells the web app which database it serves', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-src-'));
        const adapter = { config: { dbToken: 'x' }, log: { debug() {}, info() {}, warn() {}, error() {} } };
        const server = new WebServer(adapter);
        await server.start(0, dir, '127.0.0.1', { dbFile: path.join(dir, 'db.json') }, null);
        try {
            const ask = async () => (await fetch(`http://127.0.0.1:${server.server.address().port}/api/source`)).json();
            const catalogs = (source, online, languages) => [{ source, online, languages }];
            assert.deepStrictEqual(await ask(), {
                source: 'poiskkino',
                online: false,
                language: 'ru',
                languages: ['ru'],
                catalogs: catalogs('poiskkino', false, ['ru']),
            });
            adapter.config.dataSource = 'tmdb';
            adapter.systemLanguage = 'de';
            assert.deepStrictEqual(await ask(), {
                source: 'tmdb',
                online: false,
                language: 'de',
                languages: ['de'],
                catalogs: catalogs('tmdb', false, ['de']),
            });
            adapter.tmdbOnline = {};
            adapter.config.tmdbLanguage = 'fr';
            assert.deepStrictEqual(await ask(), {
                source: 'tmdb',
                online: true,
                language: 'fr',
                languages: ['fr'],
                catalogs: catalogs('tmdb', true, ['fr']),
            });
        } finally {
            await server.stop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('serves the database of the language the web app asks for', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-lang-'));
        const write = (name, language) =>
            fs.writeFileSync(path.join(dir, name), JSON.stringify({ language, movies: [{ id: 'tmdb-1' }] }));
        write('movies-tmdb-de-DE.json', 'de-DE');
        write('movies-tmdb-ru-RU.json', 'ru-RU');
        const adapter = {
            config: { dbToken: 'x', dataSource: 'tmdb', tmdbLanguage: 'de' },
            log: { debug() {}, info() {}, warn() {}, error() {} },
        };
        const store = {
            dbFile: path.join(dir, 'movies-tmdb-de-DE.json'),
            extraLanguages: ['ru-RU', 'fr-FR'],
            fileOf: l =>
                l === 'de-DE'
                    ? path.join(dir, 'movies-tmdb-de-DE.json')
                    : ['ru-RU', 'fr-FR'].includes(l)
                      ? path.join(dir, `movies-tmdb-${l}.json`)
                      : null,
        };
        const server = new WebServer(adapter);
        await server.start(0, dir, '127.0.0.1', store, null);
        try {
            const base = `http://127.0.0.1:${server.server.address().port}`;
            const lang = async q => (await (await fetch(`${base}/data/movies-poiskkino.json${q}`)).json()).language;
            assert.strictEqual(await lang(''), 'de-DE');
            assert.strictEqual(await lang('?lang=ru'), 'ru-RU');
            // French is chosen but not loaded yet, Spanish not chosen: the main database
            assert.strictEqual(await lang('?lang=fr'), 'de-DE');
            assert.strictEqual(await lang('?lang=es'), 'de-DE');
            const source = await (await fetch(`${base}/api/source`)).json();
            assert.deepStrictEqual(source.languages, ['de', 'ru']);
        } finally {
            await server.stop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('serves the database of the source the web app asks for when both are kept', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-both-'));
        const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
        write('movies-tmdb-de-DE.json', { language: 'de-DE', movies: [{ id: 'tmdb-1' }] });
        write('movies-tmdb-ru-RU.json', { language: 'ru-RU', movies: [{ id: 'tmdb-1' }] });
        write('movies-poiskkino.json', { movies: [{ id: 'kp-1' }] });
        const tmdb = {
            source: 'tmdb',
            language: 'de-DE',
            dbFile: path.join(dir, 'movies-tmdb-de-DE.json'),
            extraLanguages: ['ru-RU'],
            fileOf: l => (['de-DE', 'ru-RU'].includes(l) ? path.join(dir, `movies-tmdb-${l}.json`) : null),
        };
        const poiskkino = { source: 'poiskkino', dbFile: path.join(dir, 'movies-poiskkino.json'), fileOf: () => null };
        const adapter = {
            config: { dbToken: 'x', dataSource: 'tmdb', tmdbLanguage: 'de', bothSources: true },
            stores: { tmdb, poiskkino },
            log: { debug() {}, info() {}, warn() {}, error() {} },
        };
        const server = new WebServer(adapter);
        await server.start(0, dir, '127.0.0.1', tmdb, null);
        try {
            const base = `http://127.0.0.1:${server.server.address().port}`;
            const first = async q =>
                (await (await fetch(`${base}/data/movies-poiskkino.json${q}`)).json()).movies[0].id;
            const lang = async q => (await (await fetch(`${base}/data/movies-poiskkino.json${q}`)).json()).language;
            assert.strictEqual(await first(''), 'tmdb-1');
            assert.strictEqual(await first('?source=poiskkino&lang=de'), 'kp-1');
            assert.strictEqual(await lang('?source=tmdb&lang=ru'), 'ru-RU');
            // an unknown source: the chosen one
            assert.strictEqual(await lang('?source=imdb&lang=ru'), 'ru-RU');
            const source = await (await fetch(`${base}/api/source`)).json();
            assert.deepStrictEqual(source.catalogs, [
                { source: 'tmdb', online: false, languages: ['de', 'ru'] },
                { source: 'poiskkino', online: false, languages: ['ru'] },
            ]);
            // the online mode answers only for its own source
            let asked = 0;
            adapter.tmdbOnline = { appList: async () => (asked++, { movies: [{ id: 'tmdb-online' }] }) };
            assert.strictEqual(await first('?source=poiskkino'), 'kp-1');
            assert.strictEqual(await first(''), 'tmdb-online');
            assert.strictEqual(asked, 1);
        } finally {
            await server.stop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('serves the web app over HTTPS next to HTTP', async function () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-tls-'));
        try {
            execFileSync(
                'openssl',
                [
                    'req',
                    '-x509',
                    '-newkey',
                    'rsa:2048',
                    '-nodes',
                    '-days',
                    '1',
                    '-subj',
                    '/CN=localhost',
                    '-keyout',
                    path.join(dir, 'key.pem'),
                    '-out',
                    path.join(dir, 'cert.pem'),
                ],
                { stdio: 'ignore' },
            );
        } catch {
            this.skip(); // no openssl on this machine
        }
        fs.writeFileSync(path.join(dir, 'index.html'), '<title>MovieSwipe</title>');
        const adapter = { config: { dbToken: 'x' }, log: { debug() {}, info() {}, warn() {}, error() {} } };
        const server = new WebServer(adapter);
        await server.start(0, dir, '127.0.0.1', { dbFile: path.join(dir, 'db.json') }, null);
        try {
            await server.startHttps({
                port: 0,
                key: fs.readFileSync(path.join(dir, 'key.pem'), 'utf8'),
                cert: fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8'),
            });
            const port = server.secureServer.address().port;
            const body = await new Promise((resolve, reject) => {
                https
                    .get({ host: '127.0.0.1', port, path: '/', rejectUnauthorized: false }, res => {
                        let text = '';
                        res.on('data', c => (text += c));
                        res.on('end', () => resolve(text));
                    })
                    .on('error', reject);
            });
            assert.match(body, /MovieSwipe/);
        } finally {
            await server.stop();
            assert.strictEqual(server.secureServer, null);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
