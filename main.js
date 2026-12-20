'use strict';

const utils = require('@iobroker/adapter-core');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const WebServer = require('./lib/web-server');
const SyncManager = require('./lib/sync-manager');
const DbStore = require('./lib/db-store');
const { movieCountState } = DbStore;
const { findLanAddress } = require('./lib/net-utils');
const { MovieSearch } = require('./lib/movie-search');
const { TmdbOnline } = require('./lib/tmdb-online');
const { tmdbLanguage } = require('./scripts/tmdb-sync.cjs');
const ioPackage = require('./io-package.json');
const { LanguageSearch, languageKey } = require('./lib/language-search');
const { TmdbLocalize } = require('./lib/tmdb-localize');
const { PoiskkinoOnline } = require('./lib/poiskkino-online');
const { CombinedSearch } = require('./lib/combined-search');
const { AgentHistory } = require('./lib/agent-history');
const { NAMES: AGENT_COMMANDS, runCommand, tasteIds } = require('./lib/agent-commands');
const { LampaBridge } = require('./lib/lampa-bridge');
const { LampaPlayer, findLocal } = require('./lib/lampa-player');
const { Household } = require('./lib/household');
const { Extras } = require('./lib/extras');
const { Digest } = require('./lib/digest');
const { watchStats } = require('./lib/taste');
const { Messenger } = require('./lib/messenger');
const { decideTls } = require('./lib/tls');
const { migrateSecrets } = require('./lib/secrets');
const { checkTcpPort, registerTcpPort } = require('./lib/used-resources');
const { LampaSync, MOUNT: LAMPA_SYNC_MOUNT, GROUPS: LAMPA_GROUPS, OPT_IN_GROUPS } = require('./lib/lampa-sync');
const {
    backupLabel,
    copyBackupToRemote,
    fetchRemoteBackup,
    listRemoteBackups,
    settingsForConnectionTest,
    testRemoteConnection,
} = require('./lib/remote-backup');
const { connectSsh2 } = require('./lib/sftp-ssh2');
const { autoBackupDelay } = require('./lib/backup-schedule');
const { applyPendingRestore, preparePending, markPending } = require('./lib/pending-restore');
const { Awards } = require('./lib/awards');

/** Lampa lists whose titles the swipe page does not offer again: all but the history of opened cards */
const LAMPA_SEEN_LISTS = ['book', 'like', 'wath', 'look', 'viewed', 'scheduled', 'continued', 'thrown'];

/** Commands of the admin page for the backup on an external server (SFTP) */
const REMOTE_BACKUP_COMMANDS = ['testRemoteBackup', 'remoteBackupNow', 'listRemoteBackups', 'restoreFromRemote'];

/** Commands of the admin page for the Lampa sync */
const LAMPA_SYNC_COMMANDS = [
    'lampaSyncInfo',
    'lampaSyncDevices',
    'lampaSyncReset',
    'lampaSyncPlugins',
    'lampaSyncRemovePlugin',
];
/** Settings that switch the groups of the Lampa sync on */
const LAMPA_GROUP_SETTINGS = {
    timeline: 'lampaSyncTimeline',
    favorite: 'lampaSyncFavorite',
    viewed: 'lampaSyncViewed',
    search: 'lampaSyncSearch',
    plugins: 'lampaSyncPlugins',
};

/**
 * @param {number} bytes bytes
 * @returns {string} megabytes with one decimal
 */
function megabytes(bytes) {
    return (Number(bytes || 0) / 1024 / 1024).toFixed(1);
}

/**
 * @param {unknown} text text
 * @returns {string} text for HTML
 */
function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

class MovieSwipe extends utils.Adapter {
    constructor(options) {
        super({
            ...options,
            name: 'movieswipe',
        });

        this.webServer = null;
        this.unloading = false;
        this.syncManager = null;
        this.dbStore = null;
        // the databases by source (both when bothSources is set)
        this.stores = {};
        this.movieSearch = null;
        this.tmdbOnline = null;
        this.history = null;
        this.lampa = null;
        this.lampaSync = null;
        this.lampaPlayer = null;
        this.household = null;
        this.extras = null;
        this.digest = null;
        this.awards = null;
        this.messenger = new Messenger(this, {
            target: () => this.config.householdNotify,
            language: () => this.config.notifyLanguage || this.systemLanguage,
            lampa: () => this.lampa,
            search: () => this.movieSearch,
        });
        this.lampaStatesTimer = null;
        this.lampaChanged = false;
        // backup on an external server: one copy or restore at a time
        this.remoteQueue = Promise.resolve();
        this.autoBackupTimer = null;
        this.restoring = false;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Resolves the IP address of an interface name, or returns the value when it is an IP already
     *
     * @param {string} bind IP address or interface name
     * @returns {string} IP address
     */
    resolveBindAddress(bind) {
        if (!bind || bind === '0.0.0.0' || bind === '::') {
            // listening on all interfaces: show the first IPv4 address that is not loopback
            return findLanAddress() || '127.0.0.1';
        }
        // an IP address already?
        if (/^\d+\.\d+\.\d+\.\d+$/.test(bind) || bind.includes(':')) {
            return bind;
        }
        // an interface name: find its IP
        const interfaces = os.networkInterfaces();
        const iface = interfaces[bind];
        if (iface) {
            const ipv4 = iface.find(a => a.family === 'IPv4');
            if (ipv4) {
                return ipv4.address;
            }
            const ipv6 = iface.find(a => a.family === 'IPv6' && !a.internal);
            if (ipv6) {
                return ipv6.address;
            }
        }
        this.log.warn(`Could not resolve IP for interface "${bind}", falling back to 0.0.0.0`);
        return '0.0.0.0';
    }

    async onReady() {
        this.log.debug('MovieSwipe adapter starting...');

        // dbToken and lampaSyncKey were plain text up to 1.6.0: encrypt them once (the instance restarts)
        if (await migrateSecrets(this)) {
            return;
        }

        // the language of ioBroker: the TMDB database is loaded in it unless one is chosen
        try {
            const sys = await this.getForeignObjectAsync('system.config');
            this.systemLanguage = (sys && sys.common && sys.common.language) || 'en';
        } catch {
            this.systemLanguage = 'en';
        }
        if (this.config.dataSource === 'tmdb' && !String(this.config.tmdbApiKey || '').trim()) {
            this.log.warn('Data source TMDB needs a TMDB API key (settings, tab General)');
        }

        // not connected until the web server runs
        await this.setStateAsync('info.connection', false, true);

        // a restore from the external server waits for this start: nothing reads or writes the data files yet
        let restored = null;
        try {
            restored = applyPendingRestore(utils.getAbsoluteInstanceDataDir(this));
            if (restored) {
                this.log.info(
                    `Restored from the external server (${restored.name}): ${restored.files.join(', ')}; the replaced files are kept as <name>.before-restore`,
                );
            }
        } catch (error) {
            this.log.error(`Could not finish the restore from the external server: ${error.message}`);
        }

        // Prepare the database: the working copy in the data directory of the instance,
        // the lasting copy in the ioBroker file storage
        try {
            const dataDir = utils.getAbsoluteInstanceDataDir(this);
            const mainSource = this.config.dataSource === 'tmdb' ? 'tmdb' : 'poiskkino';
            const otherSource = mainSource === 'tmdb' ? 'poiskkino' : 'tmdb';
            // TMDB online mode: no own database, every request asks TMDB (slower than the cache of an own database);
            // not with both databases kept
            const online = mainSource === 'tmdb' && this.config.tmdbOnline === true && !this.bothSources();
            // the database of the chosen source and, when both are kept, the one of the other source
            this.stores = {};
            for (const source of this.bothSources() ? [mainSource, otherSource] : [mainSource]) {
                const store = new DbStore(
                    this,
                    dataDir,
                    path.join(utils.getAbsoluteDefaultDataDir(), this.namespace, 'movies-poiskkino.backup.json'),
                    path.join(__dirname, 'scripts/.sync-progress.json'),
                    source,
                    tmdbLanguage(this.config.tmdbLanguage || this.systemLanguage),
                    online ? [] : this.extraLanguages().map(tmdbLanguage),
                );
                await store.init();
                this.stores[source] = store;
            }
            this.dbStore = this.stores[mainSource];
            this.tmdbOnline = online
                ? new TmdbOnline(this, {
                      apiKey: String(this.config.tmdbApiKey || '').trim(),
                      language: this.config.tmdbLanguage || this.systemLanguage,
                      dailyLimit: this.config.tmdbDailyLimit,
                      filters: {
                          minVotes: this.config.tmdbMinVotes,
                          minRating: this.config.tmdbMinRating,
                          yearStart: this.config.tmdbYearStart,
                          yearEnd: this.config.tmdbYearEnd,
                          series: this.config.tmdbSeries,
                      },
                      dataDir,
                  })
                : null;
            if (this.tmdbOnline) {
                this.log.info('TMDB online mode: no own database, every request asks TMDB');
            }
            this.languageSearch = this.searchOf(this.dbStore);
            // the other database, when both are kept: the agents search it before asking a service online
            this.secondSearch = this.stores[otherSource] ? this.searchOf(this.stores[otherSource]) : null;
            this.movieSearch = this.searchWithFallbacks(this.languageSearch, dataDir);
            this.history = new AgentHistory(this, dataDir);
            await this.history.init();
            this.household = new Household(this, dataDir, {
                onMatch: match => this.notifyMatch(match),
                tasteOn: () => this.config.tasteFromHistory === true,
                // the swipe page leaves out what was marked watched or skipped and the Lampa bookmarks
                seenElsewhere: () => [
                    ...(this.history ? this.history.statuses().keys() : []),
                    ...(this.lampaSync && this.lampaSync.bookmarksOn()
                        ? this.lampaSync.marks(LAMPA_SEEN_LISTS).map(m => m.id)
                        : []),
                ],
            });
            await this.household.init();
            this.digest = new Digest(this, dataDir, {
                search: this.movieSearch,
                excluded: () => this.history.excluded(),
                tasteIds: () =>
                    this.config.tasteFromHistory === true
                        ? tasteIds({ history: this.history, household: this.household })
                        : [],
                send: digest => this.messenger.sendDigest(digest, Digest.lineOf),
                language: () => this.config.notifyLanguage || this.systemLanguage,
                days: () => Number(this.config.digestDays) || 7,
                count: () => Number(this.config.digestCount) || 5,
                // sections of the digest; none ticked counts as all
                types: () =>
                    [
                        ['movie', this.config.digestMovies],
                        ['series', this.config.digestSeries],
                        ['cartoon', this.config.digestCartoons],
                        ['anime', this.config.digestAnime],
                    ]
                        .filter(([, on]) => on !== false)
                        .map(([type]) => String(type)),
                genres: () => (Array.isArray(this.config.digestGenres) ? this.config.digestGenres.map(String) : []),
            });
            const digestDay = Number(this.config.digestDay ?? -1);
            this.digest.schedule(digestDay, String(this.config.digestTime || '19:00'));
            if (digestDay >= 0) {
                this.digest.watch();
            }
            // the button "Open in Lampa" under the notes in Telegram
            this.messenger.watch();
            // winners and nominees of film awards from Wikidata, for both databases (lib/awards.js)
            if (this.config.awards !== false) {
                this.awards = new Awards(this, dataDir, {
                    userAgent: `ioBroker.movieswipe/${this.version} (https://github.com/sadam6752-tech/ioBroker.movieswipe)`,
                });
                await this.awards.init();
                this.awards.schedule();
            }
        } catch (error) {
            this.log.error(`Error preparing database: ${error.message}`);
            this.terminate(11);
            return;
        }

        // Start the web server
        try {
            const port = this.config.port || 3000;
            const bind = this.config.bind || '';
            const resolvedIp = this.resolveBindAddress(bind);
            const wwwPath = `${__dirname}/www`;

            // a local copy: onUnload may run while onReady waits and sets this.webServer to null
            const webServer = new WebServer(this);
            this.webServer = webServer;
            this.lampa = new LampaBridge(this);
            if (this.extras) {
                this.extras.lampa = this.lampa;
            }
            await this.startLampaPlayer();
            await this.startLampaSync();
            await checkTcpPort(this, port, undefined, 'Web server');
            if (this.unloading) {
                return;
            }
            await webServer.start(port, wwwPath, bind, this.dbStore, this.lampa);
            if (this.unloading) {
                // the stop came while the server started: close it here, onUnload found nothing to close
                await webServer.stop();
                return;
            }
            await registerTcpPort(this, port, webServer.bind);

            // States of the server
            await this.setStateAsync('server.port', port, true);
            await this.setStateAsync('server.ip', resolvedIp, true);
            await this.setStateAsync('server.url', `http://${resolvedIp}:${port}`, true);
            await this.setStateAsync('server.running', true, true);
            await this.setStateAsync('info.connection', true, true);

            this.log.info(`Web server started at http://${resolvedIp}:${port} (bind: ${bind})`);
            await this.startHttps(resolvedIp, webServer);
        } catch (error) {
            if (this.unloading) {
                return;
            }
            this.log.error(`Failed to start web server: ${error.message}`);
            this.lampa = null;
            await this.setStateAsync('server.running', false, true);
            // the adapter keeps running without the web server
        }

        if (this.unloading) {
            return;
        }

        // Sync manager
        try {
            this.syncManager = new SyncManager(this, this.dbStore, this.stores);
        } catch (error) {
            this.log.error(`Failed to initialize sync manager: ${error.message}`);
        }

        // Commands
        this.subscribeStates('sync.start');
        this.subscribeStates('sync.stop');
        this.subscribeStates('lampa.syncReset');

        // up to 1.9.0 sync.reloadApp was a writable button that nothing handled; it is a read-only indicator now;
        // up to 1.13.2 server.running had the deprecated role indicator.reachable
        // (an update keeps the old object of an existing instance, so it is brought in line here)
        for (const id of ['sync.reloadApp', 'server.running']) {
            try {
                const obj = ioPackage.instanceObjects.find(o => o._id === id);
                if (obj) {
                    await this.extendObjectAsync(id, { common: obj.common });
                }
            } catch (error) {
                this.log.debug(`${id} not updated: ${error.message}`);
            }
        }

        // Automatic sync when it is switched on
        if (this.config.autoSync && this.syncManager && !this.tmdbOnline) {
            try {
                this.log.info('Auto sync is enabled, starting scheduler...');
                this.syncManager.startAutoSync(this.config);
            } catch (error) {
                this.log.error(`Failed to start auto sync: ${error.message}`);
            }
        }

        if (restored) {
            // the restored databases replace the copies in the file storage too (after the start: large databases take a while)
            for (const store of Object.values(this.stores)) {
                if (this.unloading) {
                    return;
                }
                await store.pushToStorage();
            }
        }

        // backup on an external server (SFTP), automatic when an interval is chosen
        await this.prepareBackupObjects();
        if (this.config.remoteEnabled !== true) {
            await this.setStateAsync('backup.remoteError', '', true);
        }
        await this.scheduleAutoBackup();

        this.log.debug('MovieSwipe adapter ready');

        // Number of movies in the database
        this.updateMovieCount();
    }

    /**
     * Opens the HTTPS port of the web app when it is switched on. Without a usable certificate it stays closed (HTTP
     * keeps running: the Lampa plugin on TVs needs it) and the log says why.
     *
     * @param {string} ip address the web server listens on
     * @param {WebServer} webServer the running web server
     */
    async startHttps(ip, webServer) {
        const decision = await decideTls(this.config, (publicName, privateName, chainedName) =>
            this.getCertificatesAsync(publicName, privateName, chainedName),
        );
        let url = '';
        if (decision.mode === 'unavailable') {
            this.log.error(`HTTPS is not available: ${decision.reason}`);
        } else if (decision.mode === 'https' && !this.unloading) {
            try {
                await checkTcpPort(this, decision.port, undefined, 'HTTPS web server');
                await webServer.startHttps(decision);
                if (this.unloading) {
                    await webServer.stop();
                    return;
                }
                await registerTcpPort(this, decision.port, webServer.bind);
                url = `https://${ip}:${decision.port}`;
                this.log.info(`Web app over HTTPS at ${url}`);
            } catch (error) {
                this.log.error(`HTTPS is not available: ${error.message}`);
            }
        }
        await this.setStateAsync('server.httpsUrl', url, true);
    }

    /**
     * Sends a match of the household to the messenger of the settings (telegram.0, pushover.0, whatsapp-cmb.0 …)
     *
     * @param {Record<string, unknown>} match match with text and poster
     */
    async notifyMatch(match) {
        await this.messenger.send({
            text: String(match.text),
            poster: match.poster ? String(match.poster) : '',
            id: match.id ? String(match.id) : '',
        });
    }

    /**
     * States of what the Lampa devices play (lampa.player.*), and movies watched in Lampa marked watched
     */
    async startLampaPlayer() {
        if (this.config.lampaPlayer === false || !this.lampa) {
            return;
        }
        const player = new LampaPlayer(this, {
            autoWatched: this.config.lampaAutoWatched !== false,
            watchedPercent: this.config.lampaWatchedPercent,
            // the own databases only: playing in Lampa must not spend requests of a service
            find: item => findLocal([this.languageSearch, this.secondSearch].filter(Boolean), item),
            markWatched: async movie => {
                if (!this.history) {
                    return false;
                }
                const known = this.history.statuses().get(String(movie.id));
                if (known && known.status === 'watched') {
                    return false;
                }
                await this.history.add([movie], 'watched');
                return true;
            },
        });
        await player.init();
        this.lampaPlayer = player;
        this.lampa.player = player;
    }

    /**
     * Starts the sync of Lampa data between devices (lib/lampa-sync.js) when it is switched on and has a key
     */
    async startLampaSync() {
        if (!this.config.lampaSync) {
            return;
        }
        const key = typeof this.config.lampaSyncKey === 'string' ? this.config.lampaSyncKey.trim() : '';
        if (!key) {
            this.log.warn('Lampa sync is switched on but has no sync key: set "Sync key" in the adapter settings');
            return;
        }
        // the plugins group is only on when switched on explicitly, the others unless switched off
        const groups = Object.keys(LAMPA_GROUPS).filter(g => {
            const value = this.config[LAMPA_GROUP_SETTINGS[g]];
            return OPT_IN_GROUPS.includes(g) ? value === true : value !== false;
        });
        const sync = new LampaSync(this, {
            key,
            groups,
            mount: `${this.namespace}.${LAMPA_SYNC_MOUNT}`,
            ownPort: this.config.port || 3000,
        });
        try {
            await sync.load();
        } catch (error) {
            this.log.warn(`Lampa sync: cannot prepare the file storage: ${error.message}`);
            return;
        }
        sync.onChange = (rev, from) => {
            if (this.lampa) {
                this.lampa.broadcast({ action: 'sync', rev }, from);
            }
            this.scheduleLampaStates(true);
        };
        sync.onDevice = () => this.scheduleLampaStates(false);
        this.lampaSync = sync;
        if (this.lampa) {
            this.lampa.sync = sync;
        }
        this.log.info(`Lampa sync is on: ${groups.join(', ') || 'no groups'}`);
        this.scheduleLampaStates(false);
    }

    /**
     * Publishes the devices and the last change of the Lampa sync, at most every few seconds
     *
     * @param {boolean} changed true when the copy changed
     */
    scheduleLampaStates(changed) {
        if (changed) {
            this.lampaChanged = true;
        }
        if (this.lampaStatesTimer) {
            return;
        }
        this.lampaStatesTimer = this.setTimeout(async () => {
            this.lampaStatesTimer = null;
            if (!this.lampaSync) {
                return;
            }
            try {
                await this.setStateAsync('lampa.syncDevices', JSON.stringify(this.lampaSync.devices()), true);
                if (this.lampaChanged) {
                    this.lampaChanged = false;
                    await this.setStateAsync('lampa.syncLastChange', new Date().toISOString(), true);
                }
            } catch (error) {
                this.log.debug(`Lampa sync states: ${error.message}`);
            }
        }, 5000);
    }

    /**
     * Resets the Lampa sync copy (state lampa.syncReset or the admin button)
     *
     * @param {unknown} target name or id of the device whose data is taken, or empty / "all"
     * @returns {string} what happens now
     */
    resetLampaSync(target) {
        if (!this.lampaSync) {
            throw new Error('Lampa sync is off');
        }
        const { source } = this.lampaSync.reset(target);
        return source
            ? `The data of "${source}" replaces the copy as soon as it syncs; then the other devices take it over.`
            : 'The copy is built again from the data of all devices as they sync.';
    }

    /**
     * Answers the admin page about the Lampa sync
     *
     * @param {ioBroker.Message} obj message
     */
    onLampaSyncCommand(obj) {
        let answer;
        const sync = this.lampaSync;
        try {
            if (obj.command === 'lampaSyncDevices') {
                answer = [{ label: 'All devices (merge)', value: 'all' }].concat(
                    sync ? sync.devices().map(d => ({ label: d.name, value: d.id })) : [],
                );
            } else if (obj.command === 'lampaSyncPlugins') {
                answer = sync
                    ? sync.plugins().map(p => ({ label: p.name ? `${p.name} (${p.url})` : p.url, value: p.url }))
                    : [];
            } else if (obj.command === 'lampaSyncRemovePlugin') {
                const message = obj.message || {};
                if (!sync) {
                    throw new Error('Lampa sync is off');
                }
                answer = sync.removePlugin(message.url)
                    ? {
                          result: 'Removed from the copy: devices that have it keep it, others are not offered it any more.',
                      }
                    : { error: 'This plugin is not in the copy' };
            } else if (obj.command === 'lampaSyncReset') {
                const message = obj.message || {};
                answer = { result: this.resetLampaSync(message.device) };
            } else {
                answer = this.lampaSyncHtml();
            }
        } catch (error) {
            answer = obj.command === 'lampaSyncInfo' ? `<p>${escapeHtml(error.message)}</p>` : { error: error.message };
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, answer, obj.callback);
        }
    }

    /** @returns {string} the devices of the Lampa sync as HTML table for the admin page */
    lampaSyncHtml() {
        const sync = this.lampaSync;
        if (!sync) {
            return '<p>Lampa sync is off: switch it on, set a sync key and save the settings.</p>';
        }
        const counts = sync.counts();
        const rows = sync
            .devices()
            .map(d => {
                const modes = Object.keys(d.modes || {})
                    .map(g => `${g}: ${d.modes[g]}`)
                    .join(', ');
                const cells = [d.name, d.platform || '', new Date(d.lastSync).toLocaleString(), modes];
                return `<tr>${cells.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`;
            })
            .join('');
        const pending = sync.pendingSource();
        const head = ['Device', 'Platform', 'Last sync', 'On the device']
            .map(h => `<th align="left">${h}</th>`)
            .join('');
        const plugins = sync.plugins();
        const pluginRows = plugins
            .map(p => {
                const cells = [p.name || '', p.url, p.from || '', new Date(p.ts).toLocaleString()];
                return `<tr>${cells.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`;
            })
            .join('');
        const pluginHead = ['Plugin', 'Address', 'From device', 'Added']
            .map(h => `<th align="left">${h}</th>`)
            .join('');
        const pluginTable = sync.categories().includes('plugins')
            ? pluginRows
                ? `<p><b>Plugins in the copy</b></p><table style="border-collapse:collapse" cellpadding="4"><tr>${pluginHead}</tr>${pluginRows}</table>`
                : '<p>No plugin in the copy yet.</p>'
            : '';
        return `<p>${Object.keys(counts)
            .map(c => `${escapeHtml(c)}: ${counts[c]}`)
            .join(' · ')}</p>${pending ? `<p>Reset: waiting for "${escapeHtml(pending)}" to sync.</p>` : ''}${
            rows
                ? `<table style="border-collapse:collapse" cellpadding="4"><tr>${head}</tr>${rows}</table>`
                : '<p>No device has synced yet.</p>'
        }${pluginTable}`;
    }

    /**
     * The further languages of the TMDB database (settings), as language keys (de, ru …) without the main one
     *
     * @returns {string[]} language keys
     */
    extraLanguages() {
        if (this.config.dataSource !== 'tmdb' && !this.bothSources()) {
            return [];
        }
        const main = languageKey(this.config.tmdbLanguage || this.systemLanguage);
        const list = Array.isArray(this.config.tmdbExtraLanguages) ? this.config.tmdbExtraLanguages : [];
        return [...new Set(list.map(languageKey).filter(l => l && l !== main))];
    }

    /**
     * Whether the databases of both sources are kept (setting bothSources)
     *
     * @returns {boolean} true when both are kept
     */
    bothSources() {
        return this.config.bothSources === true;
    }

    /**
     * The search of the agents in a database; TMDB with its further languages (agents get titles and descriptions in
     * the language they ask in)
     *
     * @param {DbStore} store database
     * @returns {LanguageSearch} search
     */
    searchOf(store) {
        if (store.source !== 'tmdb') {
            return new LanguageSearch(new MovieSearch(this, store.dbFile), 'ru');
        }
        const extras = new Map(
            store.extraLanguages.map(l => [languageKey(l), new MovieSearch(this, store.fileOf(l) || '')]),
        );
        return new LanguageSearch(
            this.tmdbOnline || new MovieSearch(this, store.dbFile),
            languageKey(store.language),
            extras,
        );
    }

    /**
     * The search of the agents: the chosen source, then the other one for titles it does not have
     *
     * @param {{ run: (op: string, args?: Record<string, unknown>, exclude?: string[]) => Promise<unknown>, stop: () => void }} primary search of the chosen source
     * @param {string} dataDir data directory (budget files)
     * @returns {CombinedSearch} search
     */
    searchWithFallbacks(primary, dataDir) {
        const tmdbSource = this.config.dataSource === 'tmdb';
        const tmdbKey = String(this.config.tmdbApiKey || '').trim();
        const fallbacks = [];
        // one TMDB client for every lookup (one budget file): the online mode, or the lookups of this method
        this.tmdbLookup =
            this.tmdbOnline ||
            (tmdbKey
                ? new TmdbOnline(this, {
                      apiKey: tmdbKey,
                      language: this.config.tmdbLanguage || this.systemLanguage,
                      dailyLimit: this.config.tmdbDailyLimit,
                      filters: {},
                      dataDir,
                  })
                : null);
        // cards of the app in its language, with the key of the adapter (the app needs no key of its own)
        this.localizer = this.tmdbLookup
            ? new TmdbLocalize(this.tmdbLookup, tmdbSource ? this.dbStore.language : 'ru-RU')
            : null;
        // trailers and where to watch (TMDB), trailers on the TV (Lampa, ioBroker.youtube-remote)
        this.extras = new Extras(this, {
            localizer: this.localizer,
            client: this.tmdbLookup,
            language: this.config.tmdbLanguage || this.systemLanguage,
            country: this.config.watchCountry,
            youtubeRemote: this.config.youtubeRemote,
        });
        // the database of the other source, when both are kept
        if (this.secondSearch) {
            fallbacks.push(
                tmdbSource
                    ? { name: 'PoiskKino', ids: /^kp-/, search: this.secondSearch }
                    : { name: 'TMDB', ids: /^tmdb-/, search: this.secondSearch },
            );
        }
        // TMDB online: with the PoiskKino source, and for a TMDB database that is not complete yet
        if (this.tmdbLookup && !this.tmdbOnline) {
            fallbacks.push({ name: 'TMDB', ids: /^tmdb-/, search: this.tmdbLookup });
        }
        // PoiskKino: for the TMDB source, with a small budget of its own (its keys are for the sync)
        const lookups = Number(this.config.poiskkinoLookups ?? 20);
        const kpKey = (this.config.apiKeys || [])
            .map(k => (typeof k === 'string' ? k : k && k.key) || '')
            .map(k => String(k).trim())
            .find(Boolean);
        if (tmdbSource && kpKey && lookups > 0 && !this.secondSearch) {
            fallbacks.push({
                name: 'PoiskKino',
                ids: /^kp-/,
                search: new PoiskkinoOnline(this, {
                    apiKey: kpKey,
                    euServer: this.config.useEuServer === true,
                    dailyLimit: lookups,
                    dataDir,
                }),
            });
        }
        return new CombinedSearch(primary, fallbacks, tmdbSource ? /^tmdb-/ : /^kp-/);
    }

    /**
     * What was watched and liked in a year, for the page "My year in film" of the app
     *
     * @param {{ year?: unknown }} args year (a number or "all"; default this year)
     * @returns {Promise<Record<string, unknown>>} statistic, or { off: true } when the setting is off
     */
    async tasteStats(args) {
        if (this.config.tasteFromHistory !== true) {
            return { off: true };
        }
        if (!this.movieSearch || !this.history) {
            throw new Error('The adapter is not ready yet');
        }
        const year = String(args.year ?? '');
        return watchStats(
            {
                search: this.movieSearch,
                history: this.history,
                household: this.household,
                lampaSync: this.lampaSync,
            },
            { year: /^(\d{4}|all)$/.test(year) ? year : undefined, limit: 500 },
        );
    }

    /**
     * Updates the number of movies: sync.totalMovies counts the chosen source, sync.totalMoviesPoiskkino and
     * sync.totalMoviesTmdb count each database (0 for a database that is not kept)
     */
    async updateMovieCount() {
        for (const source of ['poiskkino', 'tmdb']) {
            const store = this.stores && this.stores[source];
            const isMain = !!store && store === this.dbStore;
            let movieCount = 0;
            // TMDB online mode keeps no own database
            if (store && !(isMain && this.tmdbOnline)) {
                try {
                    if (fs.existsSync(store.dbFile)) {
                        const json = JSON.parse(await fs.promises.readFile(store.dbFile, 'utf8'));
                        movieCount = Array.isArray(json.movies) ? json.movies.length : 0;
                        this.log.debug(`Database ${source} contains ${movieCount} movies`);
                    } else if (isMain) {
                        this.log.warn('Database file not found');
                    }
                } catch (error) {
                    this.log.error(`Error reading database ${source}: ${error.message}`);
                }
            }
            await this.setStateAsync(movieCountState(source), movieCount, true);
            if (isMain) {
                await this.setStateAsync('sync.totalMovies', movieCount, true);
            }
        }
    }

    async onStateChange(id, state) {
        // the button "Open in Lampa" of a Telegram note (written by telegram.N with ack)
        if (!id.startsWith(`${this.namespace}.`)) {
            await this.messenger.onForeignState(id, state).catch(e => this.log.warn(`Telegram button: ${e.message}`));
            return;
        }
        if (!state || state.ack) {
            return;
        }

        const idParts = id.split('.');
        const stateName = idParts[idParts.length - 1];

        try {
            if (stateName === 'syncReset') {
                try {
                    this.log.info(this.resetLampaSync(state.val));
                } catch (error) {
                    this.log.warn(`Lampa sync reset: ${error.message}`);
                }
                await this.setStateAsync('lampa.syncReset', '', true);
            } else if (stateName === 'start' && state.val === true) {
                if (!this.syncManager) {
                    this.log.error('Sync manager not initialized');
                    await this.setStateAsync('sync.status', 'error', true);
                    await this.setStateAsync('sync.error', 'Sync manager not initialized', true);
                    return;
                }

                this.log.info('Starting synchronization...');

                if (this.tmdbOnline) {
                    // nothing to load: the online mode has no own database
                    this.log.info('TMDB online mode: there is no database to sync');
                    await this.setStateAsync('sync.status', 'idle', true);
                    await this.setStateAsync('sync.currentStep', 'Online mode: no database', true);
                    await this.setStateAsync('sync.start', false, true);
                    return;
                }

                // the chosen source and, when both databases are kept, the other one after it
                try {
                    await this.syncManager.syncAll(this.config);
                } catch (error) {
                    this.log.error(error.message);
                    await this.setStateAsync('sync.status', 'error', true);
                    await this.setStateAsync('sync.error', error.message, true);
                }

                // Release the button
                await this.setStateAsync('sync.start', false, true);
            } else if (stateName === 'stop' && state.val === true) {
                if (!this.syncManager) {
                    this.log.error('Sync manager not initialized');
                    return;
                }

                this.log.info('Stopping synchronization...');

                await this.syncManager.stop();

                // Release the button
                await this.setStateAsync('sync.stop', false, true);
            }
        } catch (error) {
            this.log.error(`Error handling state change: ${error.message}`);
        }
    }

    onMessage(obj) {
        if (!obj || !obj.command) {
            return;
        }
        if (obj.command === 'getServerUrl') {
            const port = this.config.port || 3000;
            const bind = this.config.bind || '';
            const ip = this.resolveBindAddress(bind);
            const url = `http://${ip}:${port}`;
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { url, ip, port }, obj.callback);
            }
        } else if (LAMPA_SYNC_COMMANDS.includes(obj.command)) {
            this.onLampaSyncCommand(obj);
        } else if (REMOTE_BACKUP_COMMANDS.includes(obj.command)) {
            void this.onRemoteBackupCommand(obj);
        } else if (AGENT_COMMANDS.includes(obj.command)) {
            this.onAgentCommand(obj);
        }
    }

    /**
     * A command of an AI agent (help, suggest, search, getMovie, markMovie, history, genres, openInLampa, lampaDevices, nowPlaying, addBookmark, removeBookmark, bookmarks, markWatched), see lib/agent-commands.js
     *
     * @param {ioBroker.Message} obj message
     */
    async onAgentCommand(obj) {
        let answer;
        try {
            // help describes the adapter and needs no database: it is answered during the start too
            if (obj.command !== 'help' && (!this.movieSearch || !this.history)) {
                throw new Error('The adapter is not ready yet');
            }
            answer = await runCommand(obj.command, obj.message, {
                search: this.movieSearch,
                history: this.history,
                lampa: this.lampa,
                lampaPlayer: this.lampaPlayer,
                household: this.household,
                extras: this.extras,
                digest: this.digest,
                lampaSync: this.lampaSync,
                tasteOn: this.config.tasteFromHistory === true,
                languages: this.languageSearch ? this.languageSearch.languages : [],
                awards: this.awards,
                awardsOff:
                    this.config.awards === false
                        ? 'Awards are switched off: tell the user to tick "Awards" in the settings of the MovieSwipe adapter'
                        : this.tmdbOnline
                          ? 'Award filters need the own database; the TMDB online mode has none'
                          : '',
            });
            this.log.debug(`Agent command ${obj.command}: ${JSON.stringify(answer).slice(0, 200)}`);
        } catch (error) {
            this.log.debug(`Agent command ${obj.command} failed: ${error.message}`);
            answer = { error: error.message };
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, answer, obj.callback);
        }
    }

    // ── Backup on an external server (SFTP) ─────────────────────────────────

    /**
     * Creates the states of the backup for an instance made before 1.13.0 and the movie counters per database for one
     * made before 1.14.1 (the update keeps its objects)
     */
    async prepareBackupObjects() {
        const added = ['sync.totalMoviesPoiskkino', 'sync.totalMoviesTmdb'];
        for (const obj of ioPackage.instanceObjects.filter(
            o => o._id === 'backup' || o._id.startsWith('backup.') || added.includes(o._id),
        )) {
            try {
                await this.setObjectNotExistsAsync(obj._id, obj);
            } catch (error) {
                this.log.debug(`${obj._id} not created: ${error.message}`);
            }
        }
    }

    /**
     * A command of the admin page: test the connection, copy now, list the backups, restore one
     *
     * @param {ioBroker.Message} obj message
     */
    async onRemoteBackupCommand(obj) {
        const reply = answer => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
        };
        const message = obj.message && typeof obj.message === 'object' ? obj.message : {};
        try {
            if (obj.command === 'testRemoteBackup') {
                // an empty password field means the saved password, but only for the saved server
                const settings = settingsForConnectionTest(message, this.remoteSettings());
                const result = await testRemoteConnection(connectSsh2, settings, this.remoteTimers());
                const hint =
                    result.ok && !String(settings.hostKey || '').trim() && result.fingerprint
                        ? ` Fingerprint of the server (enter it to trust only this server): ${result.fingerprint}`
                        : '';
                reply(result.ok ? { result: `OK: ${result.message}.${hint}` } : { error: result.message });
            } else if (obj.command === 'remoteBackupNow') {
                if (!this.remoteSettings().enabled) {
                    reply({ error: 'Switch the backup to the external server on and save the settings first' });
                    return;
                }
                const result = await this.copyToRemote('manual');
                reply(
                    result.ok
                        ? {
                              result: `Backup ${result.name} saved on the external server (${result.files} file(s), ${megabytes(result.bytes)} MB)`,
                          }
                        : { error: result.message },
                );
            } else if (obj.command === 'listRemoteBackups') {
                // options for the selection "Backup on the server" (saved settings only)
                const settings = this.remoteSettings();
                if (!settings.enabled) {
                    reply([{ value: '', label: 'Switch the backup to the external server on and save first' }]);
                    return;
                }
                const result = await listRemoteBackups(connectSsh2, settings, this.remoteTimers());
                if (!result.ok) {
                    reply([{ value: '', label: `Error: ${result.message}` }]);
                } else if (result.names.length === 0) {
                    reply([{ value: '', label: 'No backup on the server' }]);
                } else {
                    reply(result.names.map(name => ({ value: name, label: backupLabel(name) })));
                }
            } else if (obj.command === 'restoreFromRemote') {
                const file = typeof message.file === 'string' ? message.file : '';
                const result = await this.restoreFromRemote(file);
                reply(result.ok ? { result: result.message } : { error: result.message });
                if (result.ok) {
                    // the files are swapped at the next start, before anything reads them; the answer reaches the admin first
                    this.setTimeout(() => this.restart(), 2000);
                }
            }
        } catch (error) {
            reply({ error: error.message });
        }
    }

    /**
     * The adapter's own timers, handed to the SFTP copy so a pending timeout ends with the adapter
     *
     * @returns {{start: (callback: () => void, ms: number) => unknown, stop: (handle: unknown) => void}} timers
     */
    remoteTimers() {
        return {
            start: (callback, ms) => this.setTimeout(callback, ms),
            stop: handle => {
                if (handle) {
                    this.clearTimeout(handle);
                }
            },
        };
    }

    /**
     * The instance settings of the backup on the external server
     *
     * @returns {object} settings for lib/remote-backup.js
     */
    remoteSettings() {
        return {
            enabled: this.config.remoteEnabled === true,
            host: this.config.remoteHost,
            port: Number(this.config.remotePort) || undefined,
            username: this.config.remoteUser,
            password: this.config.remotePassword,
            directory: this.config.remoteDirectory,
            hostKey: this.config.remoteHostKey,
            keep: Number(this.config.remoteKeep || 0),
        };
    }

    /**
     * Runs one copy or restore after the other
     *
     * @param {() => Promise<T>} run the work
     * @returns {Promise<T>} its result
     * @template T
     */
    inRemoteQueue(run) {
        const next = this.remoteQueue.then(run, run);
        this.remoteQueue = next.catch(() => undefined);
        return next;
    }

    /**
     * Copies the data files to the external server. Never throws.
     *
     * @param {'auto'|'manual'} kind automatic or by hand
     * @returns {Promise<{ok: boolean, message: string, name?: string, files?: number, bytes?: number}>} the result
     */
    copyToRemote(kind) {
        return this.inRemoteQueue(async () => {
            const settings = this.remoteSettings();
            const date = new Date();
            const result = await copyBackupToRemote(
                connectSsh2,
                settings,
                {
                    dataDir: utils.getAbsoluteInstanceDataDir(this),
                    kind,
                    date,
                    version: String(ioPackage.common.version),
                },
                this.log,
                this.remoteTimers(),
            );
            if (result.ok) {
                this.log.info(
                    `Backup copied to the external server: ${result.remoteDirectory} (${result.files} file(s), ${megabytes(result.bytes)} MB)`,
                );
                for (const old of result.deleted) {
                    this.log.info(`Old backup deleted on the external server: ${old}`);
                }
                for (const stale of result.partialsRemoved) {
                    this.log.info(`Interrupted upload removed on the external server: ${stale}`);
                }
                await this.publish('backup.lastRemote', date.getTime());
                await this.publish('backup.lastRemoteName', result.name || '');
                await this.publish('backup.remoteError', '');
            } else {
                this.log.error(`Backup to the external server failed: ${result.message}`);
                await this.publish('backup.remoteError', result.message);
            }
            return result;
        });
    }

    /**
     * Sets a state of the adapter and only logs a failure
     *
     * @param {string} id state
     * @param {ioBroker.StateValue} val value
     */
    async publish(id, val) {
        try {
            await this.setStateAsync(id, val, true);
        } catch (error) {
            this.log.debug(`Cannot set ${id}: ${error.message}`);
        }
    }

    /**
     * Downloads a backup from the external server into the staging directory; the restart swaps the
     * files. Never throws.
     *
     * @param {string} file backup directory on the server
     * @returns {Promise<{ok: boolean, message: string}>} the result
     */
    restoreFromRemote(file) {
        const settings = this.remoteSettings();
        if (!settings.enabled) {
            return Promise.resolve({
                ok: false,
                message: 'Switch the backup to the external server on and save the settings first',
            });
        }
        if (this.syncManager && this.syncManager.busy) {
            return Promise.resolve({ ok: false, message: 'A synchronization is running: stop it or wait for its end' });
        }
        return this.inRemoteQueue(async () => {
            const dataDir = utils.getAbsoluteInstanceDataDir(this);
            let staging;
            try {
                staging = preparePending(dataDir);
            } catch (error) {
                return { ok: false, message: `Cannot prepare the restore: ${error.message}` };
            }
            const fetched = await fetchRemoteBackup(connectSsh2, settings, file, staging, this.remoteTimers());
            if (!fetched.ok || !fetched.files) {
                fs.rmSync(staging, { recursive: true, force: true });
                return { ok: false, message: `Download from the external server failed: ${fetched.message}` };
            }
            markPending(dataDir, { name: file, files: fetched.files, created: fetched.created });
            this.restoring = true;
            this.log.info(`Backup ${file} downloaded from the external server; the adapter restarts to restore it`);
            return {
                ok: true,
                message: `Downloaded ${fetched.files.length} file(s) of ${file}. The adapter restarts now and restores them; the replaced files are kept as <name>.before-restore.`,
            };
        });
    }

    /**
     * Plans the next automatic backup from autoBackupInterval and the time of the last backup
     * (backup.lastRemote, so a restart does not reset the clock). Off when the interval is 0.
     */
    async scheduleAutoBackup() {
        if (this.autoBackupTimer) {
            this.clearTimeout(this.autoBackupTimer);
            this.autoBackupTimer = null;
        }
        if (this.unloading || this.config.remoteEnabled !== true) {
            return;
        }
        const last = await this.getStateAsync('backup.lastRemote');
        const delay = autoBackupDelay(this.config.autoBackupInterval, last ? Number(last.val) : 0);
        if (delay === null) {
            return;
        }
        this.log.debug(`Next automatic backup to the external server in ${Math.round(delay / 60_000)} min`);
        this.autoBackupTimer = this.setTimeout(() => {
            this.autoBackupTimer = null;
            void this.runAutoBackup().catch(error => this.log.warn(`Automatic backup: ${error.message}`));
        }, delay);
    }

    /**
     * Runs one automatic backup. A failure is retried after one hour; a running synchronization
     * postpones the backup by 10 minutes (the database is being written).
     */
    async runAutoBackup() {
        const retry = ms => {
            if (this.unloading) {
                return;
            }
            this.autoBackupTimer = this.setTimeout(() => {
                this.autoBackupTimer = null;
                void this.runAutoBackup().catch(error => this.log.warn(`Automatic backup: ${error.message}`));
            }, ms);
        };
        if (this.unloading || this.restoring) {
            return;
        }
        if (this.syncManager && this.syncManager.busy) {
            this.log.info('Automatic backup postponed by 10 minutes: a synchronization is running');
            retry(10 * 60_000);
            return;
        }
        const result = await this.copyToRemote('auto');
        if (!result.ok) {
            this.log.warn(`Automatic backup: ${result.message} — next attempt in one hour`);
            retry(60 * 60_000);
            return;
        }
        await this.scheduleAutoBackup();
    }

    async onUnload(callback) {
        this.unloading = true;
        try {
            this.log.debug('Cleaning up...');

            if (this.syncManager) {
                this.syncManager.stopAutoSync();
                await this.syncManager.stop();
                this.syncManager = null;
            }

            if (this.movieSearch) {
                this.movieSearch.stop();
                this.movieSearch = null;
            }

            if (this.lampa) {
                this.lampa.stop();
            }

            this.messenger.stop();
            if (this.awards) {
                this.awards.stop();
                this.awards = null;
            }
            if (this.digest) {
                this.digest.stop();
                this.digest = null;
            }

            if (this.lampaPlayer) {
                this.lampaPlayer.stop();
                this.lampaPlayer = null;
            }

            if (this.lampaStatesTimer) {
                this.clearTimeout(this.lampaStatesTimer);
                this.lampaStatesTimer = null;
            }

            if (this.autoBackupTimer) {
                this.clearTimeout(this.autoBackupTimer);
                this.autoBackupTimer = null;
            }

            if (this.lampaSync) {
                await this.lampaSync.flush();
                this.lampaSync = null;
            }

            if (this.webServer) {
                await this.webServer.stop();
                this.webServer = null;
            }

            await this.setStateAsync('info.connection', false, true);
            await this.setStateAsync('server.running', false, true);

            this.log.debug('Cleanup complete');
            callback();
        } catch (error) {
            this.log.error(`Error during cleanup: ${error.message}`);
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = options => new MovieSwipe(options);
} else {
    new MovieSwipe();
}
