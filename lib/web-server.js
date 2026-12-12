'use strict';

const express = require('express');
const multer = require('multer');
const https = require('node:https');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { atomicWrite, atomicCopy } = require('./fs-utils');
const { findLanAddress } = require('./net-utils');
const { languageKey } = require('./language-search');
const { tmdbLanguage } = require('../scripts/tmdb-sync.cjs');

/**
 * The web server of the app: static files, the database API and the Lampa plugin
 */
class WebServer {
    /**
     * Creates the web server
     *
     * @param {ioBroker.Adapter} adapter adapter instance
     */
    constructor(adapter) {
        this.adapter = adapter;
        this.app = null;
        this.server = null;
        this.secureServer = null;
        this.port = null;
    }

    /**
     * Resolves the name of a network interface to its IP address.
     * The jsonConfig type `interface` stores the interface name (ovs_eth0), not the IP.
     *
     * @param {string} bind IP address or interface name
     * @returns {string} IP address
     */
    _resolveBindAddress(bind) {
        const os = require('node:os');
        // Empty is the safe default: the LAN interface only (or loopback without LAN).
        // All interfaces only when chosen explicitly (0.0.0.0).
        if (!bind) {
            const lan = findLanAddress();
            if (!lan) {
                this.adapter.log.warn('No LAN address found, web server will only listen on 127.0.0.1');
            }
            return lan || '127.0.0.1';
        }
        if (bind === '0.0.0.0' || bind === '::') {
            return '0.0.0.0';
        }
        // an IP address already?
        if (/^\d+\.\d+\.\d+\.\d+$/.test(bind) || bind.includes(':')) {
            return bind;
        }
        // an interface name: find its IP
        const ifaces = os.networkInterfaces();
        const iface = ifaces[bind];
        if (iface) {
            const ipv4 = iface.find(a => a.family === 'IPv4');
            if (ipv4) {
                return ipv4.address;
            }
        }
        const lan = findLanAddress() || '127.0.0.1';
        this.adapter.log.warn(`Cannot resolve interface "${bind}" to IP, falling back to ${lan}`);
        return lan;
    }

    /**
     * Starts the HTTP server
     *
     * @param {number} port port
     * @param {string} wwwPath directory of the app
     * @param {string} bind address or interface
     * @param {import('./db-store')} dbStore the movie database
     * @param {import('./lampa-bridge').LampaBridge | null} lampa the Lampa bridge
     */
    async start(port, wwwPath, bind, dbStore, lampa) {
        return new Promise((resolve, reject) => {
            try {
                this.port = port;
                this.dbStore = dbStore;
                this.bind = this._resolveBindAddress(bind);
                this.app = express();

                // request log
                this.app.use((req, res, next) => {
                    this.adapter.log.debug(`${req.method} ${req.url}`);
                    next();
                });

                // API of the database backup
                this._setupDatabaseApi(this.app);

                // the movie database lives in the data directory of the instance, not in the package
                this.app.get('/data/movies-poiskkino.json', (req, res) => {
                    // ?source=poiskkino|tmdb: the database of that source when both are kept, else the chosen one
                    const store = this.storeOf(req.query.source);
                    if (this.adapter.tmdbOnline && store === this.dbStore) {
                        // online mode: a list of popular titles, asked from TMDB and cached for a day
                        this.adapter.tmdbOnline
                            .appList()
                            .then(list => res.json(list))
                            .catch(err => res.status(503).json({ error: err.message }));
                        return;
                    }
                    // ?lang=ru: the database of that language when the adapter keeps one (TMDB, further languages)
                    const asked =
                        typeof req.query.lang === 'string' && store.fileOf
                            ? store.fileOf(tmdbLanguage(req.query.lang))
                            : null;
                    const file = asked && fs.existsSync(asked) ? asked : store.dbFile;
                    res.sendFile(file, { dotfiles: 'allow' }, err => {
                        if (err && !res.headersSent) {
                            res.status(404).json({ error: 'Database file not found' });
                        }
                    });
                });

                // which database the adapter serves: the web app shows it in its settings
                this.app.get('/api/source', (req, res) => {
                    const config = this.adapter.config || {};
                    const tmdb = config.dataSource === 'tmdb';
                    const language = tmdb
                        ? languageKey(config.tmdbLanguage || this.adapter.systemLanguage || 'en')
                        : 'ru';
                    // languages with a database to load: the main one and the further ones that have a file already
                    const extras = ((this.dbStore && this.dbStore.extraLanguages) || []).filter(l => {
                        const f = this.dbStore.fileOf && this.dbStore.fileOf(l);
                        return f && fs.existsSync(f);
                    });
                    const languages = [language, ...extras.map(languageKey)];
                    const main = tmdb ? 'tmdb' : 'poiskkino';
                    // every database the app can load, the chosen source first (both when bothSources is set)
                    const catalogs = [{ source: main, online: Boolean(this.adapter.tmdbOnline), languages }];
                    const other = main === 'tmdb' ? 'poiskkino' : 'tmdb';
                    const otherStore = this.adapter.stores && this.adapter.stores[other];
                    if (otherStore && fs.existsSync(otherStore.dbFile)) {
                        catalogs.push({ source: other, online: false, languages: this.languagesOf(otherStore) });
                    }
                    res.json({
                        source: main,
                        online: Boolean(this.adapter.tmdbOnline),
                        language,
                        languages,
                        catalogs,
                    });
                });

                // a card in the language of the app, from TMDB with the key of the adapter (lib/tmdb-localize.js)
                this.app.get('/api/localize', (req, res) => {
                    const localizer = this.adapter.localizer;
                    if (!localizer) {
                        res.status(503).json({ error: 'No TMDB API key in the adapter settings' });
                        return;
                    }
                    const q = req.query;
                    const text = v => (typeof v === 'string' ? v.slice(0, 300) : '');
                    const id = text(q.id);
                    if (!id) {
                        res.status(400).json({ error: 'id is missing' });
                        return;
                    }
                    localizer
                        .localize({
                            id,
                            language: text(q.lang),
                            title: text(q.title),
                            originalTitle: text(q.originalTitle),
                            year: parseInt(text(q.year), 10) || 0,
                            type: text(q.type),
                        })
                        .then(answer => res.json(answer))
                        .catch(err => res.status(502).json({ error: err.message }));
                });

                // the Lampa plugin and its command channel (lib/lampa-bridge.js)
                if (lampa) {
                    lampa.routes(this.app);
                }

                // swipes of everyone in the household and their matches (lib/household.js)
                if (this.adapter.household) {
                    this.adapter.household.routes(this.app);
                }

                // trailers, where to watch, trailers on the TV (lib/extras.js)
                if (this.adapter.extras) {
                    this.adapter.extras.routes(this.app);
                }

                // winners and nominees of film awards by title id (lib/awards.js)
                if (this.adapter.awards) {
                    this.adapter.awards.routes(this.app);
                }

                // what was watched and liked in a year, for the page "My year in film" (lib/taste.js)
                if (typeof this.adapter.tasteStats === 'function') {
                    this.app.get('/api/taste/stats', async (req, res) => {
                        res.set('Cache-Control', 'no-store');
                        try {
                            res.json(await this.adapter.tasteStats({ year: req.query && req.query.year }));
                        } catch (e) {
                            res.status(503).json({ error: e.message });
                        }
                    });
                }

                // static files
                this.app.use(express.static(wwwPath));

                // SPA fallback (every route answers with index.html).
                // Express 5 uses path-to-regexp v8: a bare '*' is invalid,
                // a named wildcard is needed. The braces make it optional,
                // so the root '/' matches too.
                this.app.get('/{*splat}', (req, res) => {
                    const indexPath = path.join(wwwPath, 'index.html');
                    res.sendFile(indexPath, err => {
                        if (err) {
                            this.adapter.log.debug(`Could not send index.html: ${err.message}`);
                            res.status(404).send('Not Found');
                        }
                    });
                });

                // errors
                this.app.use((err, req, res, _next) => {
                    this.adapter.log.error(`Server error: ${err.message}`);
                    res.status(500).send('Internal Server Error');
                });

                // listen
                this.server = this.app.listen(port, this.bind, () => {
                    this.adapter.log.info(`Web server listening on ${this.bind}:${port}`);
                    resolve();
                });

                this.server.on('error', error => {
                    if (error.code === 'EADDRINUSE') {
                        reject(new Error(`Port ${port} is already in use`));
                    } else {
                        reject(error);
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    /**
     * The database of a source: the asked one when the adapter keeps it, else the chosen one
     *
     * @param {unknown} source poiskkino or tmdb (query parameter)
     * @returns {import('./db-store')} database
     */
    storeOf(source) {
        const stores = this.adapter.stores || {};
        return (typeof source === 'string' && stores[source]) || this.dbStore;
    }

    /**
     * Language keys of the databases of a store that exist on disk, the main one first
     *
     * @param {import('./db-store')} store database
     * @returns {string[]} language keys (ru for PoiskKino)
     */
    languagesOf(store) {
        if (store.source !== 'tmdb') {
            return ['ru'];
        }
        const extras = (store.extraLanguages || []).filter(l => {
            const file = store.fileOf(l);
            return file && fs.existsSync(file);
        });
        return [store.language, ...extras].map(languageKey);
    }

    /**
     * Adds the routes of the database backup (/api/db/*)
     *
     * @param {import('express').Express} app express app
     */
    _setupDatabaseApi(app) {
        const dbPath = this.dbStore.dbFile;

        // protection of /api/db/*: with a token set, it must come in the header X-Db-Token
        const token = typeof this.adapter.config.dbToken === 'string' ? this.adapter.config.dbToken.trim() : '';
        if (!token) {
            this.adapter.log.warn(
                'No database API token configured: /api/db/* (download/upload) is open to everyone who can reach the web server. Set "Backup access token" in the adapter settings.',
            );
        }
        const expected = crypto.createHash('sha256').update(token).digest();
        app.use('/api/db', (req, res, next) => {
            if (!token) {
                return next();
            }
            const given = crypto
                .createHash('sha256')
                .update(String(req.get('x-db-token') || ''))
                .digest();
            if (crypto.timingSafeEqual(given, expected)) {
                return next();
            }
            res.status(401).json({ error: 'Invalid or missing token' });
        });

        // GET /api/db/download: the current database
        app.get('/api/db/download', (req, res) => {
            try {
                if (!fs.existsSync(dbPath)) {
                    return res.status(404).json({ error: 'Database file not found' });
                }
                this.adapter.log.info('Database download requested');
                res.setHeader('Content-Type', 'application/json');
                res.setHeader(
                    'Content-Disposition',
                    `attachment; filename="movies-${this.dbStore.source}-backup-${new Date().toISOString().slice(0, 10)}.json"`,
                );
                res.sendFile(dbPath, { dotfiles: 'allow' });
            } catch (error) {
                this.adapter.log.error(`Error downloading database: ${error.message}`);
                res.status(500).json({ error: error.message });
            }
        });

        // POST /api/db/upload: replace the database with an uploaded file
        const multerUpload = multer({
            storage: multer.memoryStorage(),
            limits: { fileSize: 200 * 1024 * 1024 }, // 200 MB max
        });

        if (multerUpload) {
            app.post('/api/db/upload', multerUpload.single('database'), async (req, res) => {
                try {
                    if (!req.file) {
                        return res.status(400).json({ error: 'No file provided' });
                    }

                    // validate the JSON
                    let parsed;
                    try {
                        parsed = JSON.parse(req.file.buffer.toString('utf8'));
                    } catch {
                        return res.status(400).json({ error: 'Invalid JSON file' });
                    }

                    if (!parsed || !Array.isArray(parsed.movies)) {
                        return res.status(400).json({ error: 'Invalid database format: missing movies array' });
                    }
                    if (parsed.movies.some(m => !m || typeof m !== 'object' || m.id == null)) {
                        return res.status(400).json({ error: 'Invalid database format: every movie needs an id' });
                    }

                    // back up the current database first
                    if (fs.existsSync(dbPath)) {
                        const backupBeforeUpload = dbPath.replace('.json', '.before-upload.json');
                        atomicCopy(dbPath, backupBeforeUpload);
                        this.adapter.log.info(`Created pre-upload backup at ${backupBeforeUpload}`);
                    }

                    // write the new database
                    atomicWrite(dbPath, req.file.buffer);

                    // the copy in the ioBroker file storage follows at once
                    await this.dbStore.pushToStorage();
                    this.adapter.log.info(
                        `Database uploaded: ${parsed.movies.length} movies (${Math.round(req.file.size / 1024 / 1024)}MB)`,
                    );

                    // number of movies
                    await this.adapter.setStateAsync('sync.totalMovies', parsed.movies.length, true);

                    res.json({ success: true, movies: parsed.movies.length });
                } catch (error) {
                    this.adapter.log.error(`Error uploading database: ${error.message}`);
                    res.status(500).json({ error: error.message });
                }
            });
        }

        // GET /api/db/info: information about the database (the count is cached by mtime)
        let infoCache = null;
        app.get('/api/db/info', async (req, res) => {
            try {
                if (!fs.existsSync(dbPath)) {
                    return res.json({ exists: false });
                }
                const stat = fs.statSync(dbPath);
                if (!infoCache || infoCache.mtimeMs !== stat.mtimeMs || infoCache.size !== stat.size) {
                    const data = JSON.parse(await fs.promises.readFile(dbPath, 'utf8'));
                    infoCache = {
                        mtimeMs: stat.mtimeMs,
                        size: stat.size,
                        movies: Array.isArray(data.movies) ? data.movies.length : 0,
                    };
                }
                res.json({
                    exists: true,
                    movies: infoCache.movies,
                    size: stat.size,
                    sizeMB: Math.round((stat.size / 1024 / 1024) * 10) / 10,
                    modified: stat.mtime,
                });
            } catch (error) {
                res.status(500).json({ error: error.message });
            }
        });
    }

    /**
     * Opens the HTTPS port next to the HTTP one: the same app, with a certificate of ioBroker
     *
     * @param {{ port: number, key: string, cert: string, ca?: string }} tls port and certificate (lib/tls.js)
     * @returns {Promise<void>}
     */
    async startHttps(tls) {
        if (!this.app) {
            throw new Error('The web server is not running');
        }
        return new Promise((resolve, reject) => {
            const server = https.createServer({ key: tls.key, cert: tls.cert, ca: tls.ca }, this.app);
            server.once('error', error => {
                reject(error.code === 'EADDRINUSE' ? new Error(`Port ${tls.port} is already in use`) : error);
            });
            server.listen(tls.port, this.bind, () => {
                this.secureServer = server;
                this.adapter.log.info(`HTTPS web server listening on ${this.bind}:${tls.port}`);
                resolve();
            });
        });
    }

    /**
     * Stops the HTTP and the HTTPS server
     */
    async stop() {
        if (this.secureServer) {
            const secure = this.secureServer;
            this.secureServer = null;
            if (typeof secure.closeIdleConnections === 'function') {
                secure.closeIdleConnections();
            }
            await new Promise(resolve => secure.close(() => resolve()));
        }
        return new Promise(resolve => {
            if (this.server) {
                // the long polls of Lampa must not delay the stop
                if (typeof this.server.closeIdleConnections === 'function') {
                    this.server.closeIdleConnections();
                }
                this.server.close(() => {
                    this.adapter.log.info('Web server stopped');
                    this.server = null;
                    this.app = null;
                    resolve();
                });
            } else {
                resolve();
            }
        });
    }
}

module.exports = WebServer;
