'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { AGENT_LISTS } = require('./lampa-sync');

/** How long a poll of a Lampa device is held open when there is nothing to do */
const POLL_HOLD_MS = 25 * 1000;
/** A device that has not polled for this long is offline (the app is closed or the TV sleeps) */
const ONLINE_MS = 60 * 1000;
/** A queued command that no device fetched in this time is dropped */
const COMMAND_TTL_MS = 60 * 1000;
/** How long open() waits for the device to report what it did */
const RESULT_WAIT_MS = 15 * 1000;
const PLUGIN_FILE = path.join(__dirname, '..', 'www', 'lampa-plugin', 'movieswipe-lampa.js');
const SERIES_TYPES = ['tv-series', 'animated-series'];
/** Largest sync request (the first sync of a device sends all its time codes and bookmarks) */
const SYNC_BODY_LIMIT = '16mb';
/** Largest request of the MovieSwipe web app (one title) */
const PWA_BODY_LIMIT = '16kb';

/**
 * Cleans a value sent by a device (id, name)
 *
 * @param {unknown} value value
 * @param {number} max maximal length
 * @returns {string} cleaned value
 */
function clean(value, max) {
    return (
        String(value ?? '')
            // eslint-disable-next-line no-control-regex -- control characters are removed on purpose
            .replace(/[\u0000-\u001f<>]/g, '')
            .trim()
            .slice(0, max)
    );
}

/**
 * Connects the Lampa app on TVs and players with the adapter: the plugin www/lampa-plugin/movieswipe-lampa.js polls
 * /lampa/poll, gets commands (open the card of a title) and reports with /lampa/result what it did.
 * Works with any Lampa, no Lampac server is needed.
 */
class LampaBridge {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance (setTimeout, clearTimeout, log)
     * @param {{ holdMs?: number, onlineMs?: number, ttlMs?: number, resultMs?: number }} [times] times, for tests
     */
    constructor(adapter, times = {}) {
        this.adapter = adapter;
        this.holdMs = times.holdMs ?? POLL_HOLD_MS;
        this.onlineMs = times.onlineMs ?? ONLINE_MS;
        this.ttlMs = times.ttlMs ?? COMMAND_TTL_MS;
        this.resultMs = times.resultMs ?? RESULT_WAIT_MS;
        this.devices = new Map();
        this.pending = new Map();
        this.stopped = false;
        this.sync = null;
        /** What the devices play (lib/lampa-player.js, states lampa.player.*), null when switched off */
        this.player = null;
        /** Devices that sent player events of an older plugin (warned once) */
        this.oldPlugin = new Set();
    }

    /**
     * Adds the routes to the express app of the web server
     *
     * @param {unknown} app express app
     */
    routes(app) {
        app.use('/lampa', (req, res, next) => {
            // Lampa runs on its own origin (lampa.mx, a file of the app): allow it to read the answers
            res.set('Access-Control-Allow-Origin', '*');
            res.set('Cache-Control', 'no-store');
            next();
        });
        app.get('/lampa.js', (req, res) => this.sendPlugin(req, res));
        app.get('/lampa/poll', (req, res) => this.poll(req.query, res));
        app.get('/lampa/player', (req, res) => {
            this.playerEvent(req.query);
            res.json({ ok: true });
        });
        app.get('/lampa/result', (req, res) => {
            this.result(req.query);
            res.json({ ok: true });
        });
        // The MovieSwipe web app of this server: open a title in Lampa, bookmark it
        const json = express.json({ limit: PWA_BODY_LIMIT });
        const pwa = handler => async (req, res) => {
            // only pages of this server: the answers allow every origin (for Lampa), and these requests change things
            const origin = req.get('origin');
            if (origin && origin !== `${req.protocol}://${req.get('host')}`) {
                res.status(403).json({ error: 'Only the MovieSwipe web app of this server may do this' });
                return;
            }
            try {
                const answer = await handler(req.body || {});
                res.status(answer.code).json(answer.body);
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        };
        app.post(
            '/lampa/info',
            json,
            pwa(body => this.pwaInfo(body)),
        );
        app.post(
            '/lampa/open',
            json,
            pwa(body => this.pwaOpen(body)),
        );
        app.post(
            '/lampa/bookmark',
            json,
            pwa(body => this.pwaBookmark(body)),
        );
        // The key travels in the body (text/plain: no CORS preflight, and not in URLs or logs)
        app.post('/lampa/sync', express.text({ type: () => true, limit: SYNC_BODY_LIMIT }), (req, res) => {
            if (!this.sync || this.stopped) {
                res.status(503).json({ error: 'Lampa sync is not running' });
                return;
            }
            let body = null;
            try {
                body = JSON.parse(typeof req.body === 'string' ? req.body : '');
            } catch {
                body = null;
            }
            const answer = this.sync.handle(body);
            if (answer.code === 401) {
                this.adapter.log.warn(`Lampa sync: wrong key from device "${clean(body && body.name, 60) || '?'}"`);
            }
            res.status(answer.code).json(answer.body);
        });
    }

    /**
     * Sends the plugin with the address of this server filled in
     *
     * @param {import('express').Request} req request
     * @param {import('express').Response} res response
     */
    sendPlugin(req, res) {
        fs.readFile(PLUGIN_FILE, 'utf8', (err, text) => {
            if (err) {
                res.status(500).send('// plugin missing');
                return;
            }
            const base = `${req.protocol}://${req.get('host')}`;
            // /lampa.js?key=<sync key> hands the key to the device; a wrong key is not filled in
            const key = this.sync && req.query && this.sync.authorized(req.query.key) ? this.sync.key : '';
            res.set('Access-Control-Allow-Origin', '*');
            res.set('Cache-Control', 'no-store');
            res.type('application/javascript').send(
                text
                    .replace('__MOVIESWIPE_BASE__', JSON.stringify(base).slice(1, -1))
                    .replace('__MOVIESWIPE_KEY__', JSON.stringify(key).slice(1, -1)),
            );
        });
    }

    /**
     * A device asks for commands: answers at once when some are queued, otherwise holds the request
     *
     * @param {Record<string, unknown>} query id, name, platform
     * @param {import('express').Response} res response
     * @param {number} [now] timestamp, for tests
     */
    poll(query, res, now = Date.now()) {
        const id = clean(query.id, 64);
        if (!id || this.stopped) {
            res.status(this.stopped ? 503 : 400).json({ error: this.stopped ? 'stopping' : 'id is missing' });
            return;
        }
        let device = this.devices.get(id);
        if (!device) {
            device = { id, name: '', platform: '', lastSeen: now, queue: [], waiting: null };
            this.devices.set(id, device);
        }
        const name = clean(query.name, 60) || `Lampa ${id.slice(0, 4)}`;
        if (device.name !== name) {
            this.adapter.log.info(`Lampa device "${name}" connected`);
        }
        device.name = name;
        device.platform = clean(query.platform, 30);
        device.lastSeen = now;
        // A device has one poll open: an older one (lost connection) is answered empty
        this.release(device, { commands: [] });
        device.queue = device.queue.filter(c => now - c.ts < this.ttlMs);
        if (device.queue.length) {
            const commands = device.queue.splice(0);
            res.json({ commands: commands.map(({ ts, ...c }) => c) });
            return;
        }
        const timer = this.adapter.setTimeout(() => {
            if (device.waiting && device.waiting.res === res) {
                device.waiting = null;
                device.lastSeen = Date.now();
                res.json({ commands: [] });
            }
        }, this.holdMs);
        device.waiting = { res, timer };
        res.on?.('close', () => {
            if (device.waiting && device.waiting.res === res) {
                this.adapter.clearTimeout(device.waiting.timer);
                device.waiting = null;
            }
        });
    }

    /**
     * Answers the open poll of a device
     *
     * @param {{ waiting: { res: unknown, timer: unknown } | null }} device device
     * @param {Record<string, unknown>} body answer
     * @returns {boolean} true when a poll was open
     */
    release(device, body) {
        if (!device.waiting) {
            return false;
        }
        const { res, timer } = device.waiting;
        device.waiting = null;
        this.adapter.clearTimeout(timer);
        if (!res.headersSent) {
            res.json(body);
        }
        return true;
    }

    /**
     * A device reports what it did with a command
     *
     * @param {Record<string, unknown>} query cmd (command id), status (opened | search | error), title, message
     */
    result(query) {
        const cmd = clean(query.cmd, 64);
        const pending = this.pending.get(cmd);
        if (!pending) {
            return;
        }
        this.pending.delete(cmd);
        this.adapter.clearTimeout(pending.timer);
        pending.resolve({
            status: clean(query.status, 20) || 'unknown',
            title: clean(query.title, 200) || undefined,
            message: clean(query.message, 300) || undefined,
        });
    }

    /**
     * A device reports what its player does (play, pause, stop, progress)
     *
     * @param {Record<string, unknown>} query id, name, state, title, original, year, type, season, episode, tmdb, poster, time, duration
     * @param {number} [now] timestamp, for tests
     */
    playerEvent(query, now = Date.now()) {
        const id = clean(query.id, 64);
        if (!id || !this.player || this.stopped) {
            return;
        }
        const known = this.devices.get(id);
        const name = clean(query.name, 60) || (known && known.name) || `Lampa ${id.slice(0, 4)}`;
        if (known) {
            known.lastSeen = now;
        }
        if (!query.pv && !this.oldPlugin.has(id)) {
            this.oldPlugin.add(id);
            this.adapter.log.warn(
                `Lampa "${name}" runs an older MovieSwipe plugin, its titles may be wrong: close Lampa on the device and start it again`,
            );
        }
        this.player.update(
            { id, name },
            {
                state: clean(query.state, 10),
                title: clean(query.title, 200),
                original: clean(query.original, 200),
                year: clean(query.year, 4),
                type: clean(query.type, 10),
                season: clean(query.season, 4),
                episode: clean(query.episode, 5),
                tmdb: clean(query.tmdb, 12),
                poster: clean(query.poster, 300),
                time: clean(query.time, 12),
                duration: clean(query.duration, 12),
            },
            now,
        );
    }

    /**
     * Devices that polled recently
     *
     * @param {number} [now] timestamp, for tests
     * @returns {{ id: string, name: string, platform: string }[]} devices
     */
    online(now = Date.now()) {
        return [...this.devices.values()]
            .filter(d => d.waiting || now - d.lastSeen < this.onlineMs)
            .map(d => ({ id: d.id, name: d.name, platform: d.platform }));
    }

    /**
     * Picks the device for a command
     *
     * @param {unknown} wanted name (or part of it) the user said; may be empty when one device is online
     * @param {number} [now] timestamp, for tests
     * @returns {{ id: string, name: string }} device
     */
    pick(wanted, now = Date.now()) {
        const list = this.online(now);
        if (!list.length) {
            throw new Error(
                'No Lampa device is online: Lampa must be open on the TV with the MovieSwipe plugin (a TV in standby or ' +
                    'Lampa in the background does not answer)',
            );
        }
        const want = clean(wanted, 60).toLowerCase();
        if (!want) {
            if (list.length > 1) {
                throw new Error(
                    `Several Lampa devices are online, ask the user which one: ${list.map(d => d.name).join(', ')}`,
                );
            }
            return list[0];
        }
        const exact = list.filter(d => d.name.toLowerCase() === want);
        const hits = exact.length ? exact : list.filter(d => d.name.toLowerCase().includes(want));
        if (hits.length !== 1) {
            throw new Error(
                `${hits.length ? 'Several' : 'No'} Lampa devices match "${wanted}"; online: ${list.map(d => d.name).join(', ')}`,
            );
        }
        return hits[0];
    }

    /**
     * Opens the card of a title in Lampa on a device and waits for the device to report what it did
     *
     * @param {{ id: string, title?: string, originalTitle?: string, year?: number | null, type?: string, tmdbId?: number | null }} movie movie
     * @param {unknown} [device] name of the device
     * @param {number} [now] timestamp, for tests
     * @returns {Promise<Record<string, unknown>>} answer
     */
    async open(movie, device, now = Date.now()) {
        const target = this.pick(device, now);
        const cmd = crypto.randomUUID();
        const command = {
            cmd,
            action: 'open',
            title: movie.title || '',
            originalTitle: movie.originalTitle || '',
            year: movie.year ?? null,
            series: SERIES_TYPES.includes(movie.type || ''),
            kinopoiskId: movie.id,
        };
        // titles of the TMDB source carry their id: tmdb-<id> (movie), tmdb-tv-<id> (series)
        const own = /^tmdb-(tv-)?(\d+)$/.exec(String(movie.id || ''));
        if (!movie.tmdbId && own) {
            command.tmdbId = Number(own[2]);
            command.series = !!own[1] || command.series;
        }
        if (movie.tmdbId) {
            // the device opens exactly this TMDB title
            command.tmdbId = movie.tmdbId;
        }
        const d = this.devices.get(target.id);
        const done = new Promise(resolve => {
            const timer = this.adapter.setTimeout(() => {
                this.pending.delete(cmd);
                resolve({ status: 'sent' });
            }, this.resultMs);
            this.pending.set(cmd, { resolve, timer });
        });
        if (!this.release(d, { commands: [command] })) {
            d.queue.push({ ...command, ts: now });
        }
        const { title: lampaTitle, ...r } = await done;
        const answer = { device: target.name, title: movie.title, year: movie.year ?? null, ...r };
        if (lampaTitle && lampaTitle !== movie.title) {
            answer.lampaTitle = lampaTitle;
        }
        if (r.status === 'sent') {
            answer.note = 'Sent to Lampa, but the device did not confirm; it may be busy or in the background.';
        } else if (r.status === 'search') {
            answer.note = 'Lampa found no exact match and shows its search for the title.';
        }
        return answer;
    }

    /**
     * Plays a YouTube trailer in Lampa on a device (as the trailer button of a card does) and waits for the report
     *
     * @param {string} key YouTube video id
     * @param {string} title title of the movie
     * @param {unknown} [device] name of the device
     * @param {number} [now] timestamp, for tests
     * @returns {Promise<Record<string, unknown>>} answer
     */
    async trailer(key, title, device, now = Date.now()) {
        const target = this.pick(device, now);
        const cmd = crypto.randomUUID();
        const command = { cmd, action: 'trailer', key, title: String(title || '') };
        const d = this.devices.get(target.id);
        const done = new Promise(resolve => {
            const timer = this.adapter.setTimeout(() => {
                this.pending.delete(cmd);
                resolve({ status: 'sent' });
            }, this.resultMs);
            this.pending.set(cmd, { resolve, timer });
        });
        if (!this.release(d, { commands: [command] })) {
            d.queue.push({ ...command, ts: now });
        }
        const r = await done;
        return {
            on: 'lampa',
            device: target.name,
            title,
            status: r.status,
            ...(r.message ? { message: r.message } : {}),
        };
    }

    /**
     * Tells the online devices that the sync copy changed, so they fetch the change at once
     *
     * @param {Record<string, unknown>} command command, e.g. {action: 'sync', rev}
     * @param {string | null} [except] id of the device that made the change
     * @param {number} [now] timestamp, for tests
     */
    broadcast(command, except = null, now = Date.now()) {
        for (const d of this.devices.values()) {
            if (d.id === except || !(d.waiting || now - d.lastSeen < this.onlineMs)) {
                continue;
            }
            if (!this.release(d, { commands: [command] })) {
                d.queue = d.queue.filter(c => c.action !== command.action);
                d.queue.push({ ...command, ts: now });
            }
        }
    }

    /**
     * The title a request of the web app is about
     *
     * @param {Record<string, unknown>} body request
     * @returns {{ id: string, title: string, originalTitle: string, year: number | null, type: string, tmdbId: number | null } | null} title, null without one
     */
    pwaMovie(body) {
        const m = body && typeof body.movie === 'object' && body.movie ? body.movie : {};
        const title = clean(m.title, 200);
        const originalTitle = clean(m.originalTitle, 200);
        if (!title && !originalTitle) {
            return null;
        }
        const year = Number(m.year);
        const tmdbId = Number(m.tmdbId);
        return {
            id: clean(m.id, 64),
            title: title || originalTitle,
            originalTitle,
            year: Number.isInteger(year) && year > 1800 && year < 3000 ? year : null,
            type: clean(m.type, 30),
            tmdbId: Number.isInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
        };
    }

    /**
     * What the web app can do with a title: the online devices and the bookmarks of the title
     *
     * @param {Record<string, unknown>} body {movie}
     * @returns {Promise<{ code: number, body: unknown }>} answer
     */
    async pwaInfo(body) {
        const movie = this.pwaMovie(body);
        const sync = this.sync && this.sync.bookmarksOn() ? this.sync : null;
        let lists = [];
        let pending = false;
        if (movie && sync) {
            const card = sync.findCard(movie);
            lists = card ? sync.listsOf(card.id).filter(l => l !== 'history') : [];
            pending =
                !card &&
                (sync.state.requests || []).some(
                    /** @param {Record<string, unknown>} r result */ r =>
                        r.title === movie.title && r.year === movie.year,
                );
        }
        return {
            code: 200,
            body: {
                devices: this.online().map(d => ({ name: d.name, platform: d.platform })),
                bookmarks: !!sync,
                lists,
                pending,
            },
        };
    }

    /**
     * Opens a title of the web app in Lampa
     *
     * @param {Record<string, unknown>} body {movie, device?}
     * @returns {Promise<{ code: number, body: unknown }>} answer
     */
    async pwaOpen(body) {
        const movie = this.pwaMovie(body);
        if (!movie) {
            return { code: 400, body: { error: 'The title is missing' } };
        }
        try {
            this.pick(body.device);
        } catch (e) {
            return {
                code: 409,
                body: { error: e.message, devices: this.online().map(d => d.name) },
            };
        }
        return { code: 200, body: await this.open(movie, body.device) };
    }

    /**
     * Adds a title of the web app to the Lampa bookmarks of all devices, or removes it
     *
     * @param {Record<string, unknown>} body {movie, list? (book), remove?}
     * @returns {Promise<{ code: number, body: unknown }>} answer
     */
    async pwaBookmark(body) {
        const movie = this.pwaMovie(body);
        if (!movie) {
            return { code: 400, body: { error: 'The title is missing' } };
        }
        if (!this.sync || !this.sync.bookmarksOn()) {
            return { code: 409, body: { error: 'Lampa sync of bookmarks is off in the adapter' } };
        }
        const list = body.list === undefined ? 'book' : String(body.list);
        if (!AGENT_LISTS.includes(list)) {
            return { code: 400, body: { error: `list must be one of ${AGENT_LISTS.join(', ')}` } };
        }
        if (body.remove === true) {
            return { code: 200, body: this.sync.removeBookmark(movie, list) };
        }
        const answer = await this.sync.addBookmark(movie, list, {
            online: this.online().length > 0,
            series: SERIES_TYPES.includes(movie.type),
        });
        return { code: 200, body: answer };
    }

    /** Answers the open polls and the pending commands: the adapter stops */
    stop() {
        this.stopped = true;
        for (const d of this.devices.values()) {
            this.release(d, { commands: [] });
        }
        for (const [cmd, p] of this.pending) {
            this.adapter.clearTimeout(p.timer);
            p.resolve({ status: 'sent' });
            this.pending.delete(cmd);
        }
    }
}

module.exports = { LampaBridge, SERIES_TYPES };
