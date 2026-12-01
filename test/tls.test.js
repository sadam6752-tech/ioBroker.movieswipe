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
            assert.deepStrictEqual(await ask(), {
                source: 'poiskkino',
                online: false,
                language: 'ru',
                languages: ['ru'],
            });
            adapter.config.dataSource = 'tmdb';
            adapter.systemLanguage = 'de';
            assert.deepStrictEqual(await ask(), { source: 'tmdb', online: false, language: 'de', languages: ['de'] });
            adapter.tmdbOnline = {};
            adapter.config.tmdbLanguage = 'fr';
            assert.deepStrictEqual(await ask(), { source: 'tmdb', online: true, language: 'fr', languages: ['fr'] });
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
