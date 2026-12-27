'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { movieCountState } = require('./db-store');

/**
 * Runs the sync script of PoiskKino, with several API keys, daily limits and the automatic sync
 */
class SyncManager {
    /**
     * Creates the sync manager
     *
     * @param {ioBroker.Adapter} adapter adapter instance
     * @param {import('./db-store')} dbStore the movie database of the chosen source
     * @param {Record<string, import('./db-store')>} [stores] the databases by source (poiskkino, tmdb) when both are kept
     */
    constructor(adapter, dbStore, stores) {
        this.adapter = adapter;
        this.process = null;
        this.isRunning = false;
        this.currentApiKeyIndex = 0;
        this.autoSyncTimer = null;
        // interval mode: one timer per source (each source has its own interval)
        this.intervalTimers = [];
        // a run of one or more sources is under way, also in the pauses between keys and sources
        this.chain = false;
        // the daily sync at a fixed time starts up to 15 minutes later, chosen once per start, so that not every
        // installation asks TMDB or PoiskKino in the same minute
        this.scheduleOffsetMs = Math.floor(Math.random() * 15 * 60 * 1000);
        this.stopRequested = false;
        // Time of the last sync per key (survives a restart of the adapter)
        this.dbStore = dbStore;
        this.stores = stores || { [dbStore.source || 'poiskkino']: dbStore };
        // the source of the running script, and the sources still to sync in this run (both databases kept)
        this.source = dbStore.source || 'poiskkino';
        this.queue = [];
        this.mainSource = this.source;
        this.started = 0;
        // pause between two sources of one run
        this.pause = 2000;
        // the PoiskKino database changed since it was last copied into the file storage (the copy of about 130 MB
        // is made once after the last key of a run, not after every key)
        this.poiskkinoUnsaved = false;
    }

    /**
     * The sources a sync loads, the chosen one first
     *
     * @param {Record<string, unknown>} config instance settings
     * @returns {string[]} sources (poiskkino, tmdb)
     */
    sourcesOf(config) {
        const main = config.dataSource === 'tmdb' ? 'tmdb' : 'poiskkino';
        const list = [main];
        if (config.bothSources === true) {
            list.push(main === 'tmdb' ? 'poiskkino' : 'tmdb');
        }
        return list.filter(source => this.stores[source]);
    }

    /**
     * The database of a source
     *
     * @param {string} source poiskkino or tmdb
     * @returns {import('./db-store')} database
     */
    storeOf(source) {
        return this.stores[source] || this.dbStore;
    }

    /**
     * Syncs the database of the chosen source and, when both are kept, the other one after it
     *
     * @param {Record<string, unknown>} config instance settings
     * @param {{ auto?: boolean }} [opts] auto: started by the timer (a source that cannot start only logs a warning)
     * @returns {Promise<boolean>} true when a sync script started
     */
    async syncAll(config, opts = {}) {
        if (this.busy) {
            this.adapter.log.warn('Synchronization is already running');
            return false;
        }
        this.stopRequested = false;
        this.auto = opts.auto === true;
        const all = this.sourcesOf(config);
        this.mainSource = all[0] || this.mainSource;
        this.queue = Array.isArray(opts.sources) ? all.filter(source => opts.sources.includes(source)) : all;
        this.started = 0;
        this.chain = true;
        const started = await this.startNext(config);
        if (!started && !this.isRunning) {
            this.chain = false;
        }
        return started;
    }

    /** @returns {boolean} a sync runs or goes on with the next key or source */
    get busy() {
        return this.isRunning || this.chain;
    }

    /**
     * Hours between two automatic syncs of a source: PoiskKino uses syncInterval,
     * TMDB its own tmdbSyncInterval, or syncInterval when that is not set
     *
     * @param {Record<string, unknown>} config instance settings
     * @param {string} source poiskkino or tmdb
     * @returns {number} hours, 1-168
     */
    static intervalOf(config, source) {
        if (source === 'tmdb' && Number(config.tmdbSyncInterval) >= 1) {
            return SyncManager.intervalHours(config.tmdbSyncInterval);
        }
        return SyncManager.intervalHours(config.syncInterval);
    }

    /**
     * Starts the next source of the queue; one that cannot start (no key, every key used up today) is skipped
     *
     * @param {Record<string, unknown>} config instance settings
     * @returns {Promise<boolean>} true when a sync script started
     */
    async startNext(config) {
        const errors = [];
        while (this.queue.length && !this.stopRequested) {
            const source = this.queue.shift();
            try {
                await this.startSource(config, source);
                this.started++;
                return true;
            } catch (error) {
                errors.push(`${SyncManager.label(source)}: ${error.message}`);
            }
        }
        if (errors.length) {
            const text = errors.join('; ');
            if (this.started > 0 || this.auto) {
                // an earlier source ran, or the timer will try again: no error state
                this.adapter.log.warn(`Sync skipped: ${text}`);
            } else {
                this.adapter.log.error(`Sync not started: ${text}`);
                await this.adapter.setStateAsync('sync.status', 'error', true);
                await this.adapter.setStateAsync('sync.error', text, true);
            }
        }
        return false;
    }

    /**
     * Starts the sync of one source; PoiskKino takes the first row whose key has requests left today
     *
     * @param {Record<string, unknown>} config instance settings
     * @param {string} source poiskkino or tmdb
     */
    async startSource(config, source) {
        this.source = source;
        if (source === 'tmdb') {
            await this.startTmdb(config);
            return;
        }
        const rows = SyncManager.poiskkinoRows(config);
        if (rows.length === 0) {
            throw new Error('No API keys configured');
        }
        const availableKey = this.findAvailableApiKey(rows, SyncManager.dailyLimitOf(config));
        if (!availableKey) {
            throw new Error(
                `All API keys have used their requests today (new requests from ${SyncManager.nextDay().toLocaleString()})`,
            );
        }
        // counts of this run for the log; rows before the first usable one are skipped
        this.run = { rows: 0, newMovies: 0, total: null, requests: 0, skipped: availableKey.index };
        await this.startPoiskkino({ ...config, apiKeys: rows }, availableKey.index);
    }

    /**
     * The key of a table row (a string or an object)
     *
     * @param {unknown} item row of the key table
     * @returns {string} the key
     */
    static keyOf(item) {
        if (typeof item === 'string') {
            return item.trim();
        }
        return item && typeof item === 'object' && typeof item.key === 'string' ? item.key.trim() : '';
    }

    /**
     * The rows a PoiskKino run goes through: the key table as it is, or with "Year ranges automatically" one row per
     * year range from the newest years back, the keys of the table taking turns (min votes and rating of the first
     * row of a key)
     *
     * @param {Record<string, unknown>} config instance settings
     * @param {number} [thisYear] current year
     * @returns {Array<Record<string, unknown>>} rows with key, yearStart, yearEnd, minVotes, minRating
     */
    static poiskkinoRows(config, thisYear = new Date().getFullYear()) {
        const rows = (Array.isArray(config.apiKeys) ? config.apiKeys : [])
            .filter(item => SyncManager.keyOf(item))
            .map(item => (typeof item === 'string' ? { key: item.trim() } : { ...item, key: SyncManager.keyOf(item) }));
        if (config.poiskkinoAutoYears !== true || rows.length === 0) {
            return rows;
        }
        const keys = [];
        for (const row of rows) {
            if (!keys.some(k => k.key === row.key)) {
                keys.push(row);
            }
        }
        const int = (value, fallback, min, max) => {
            const n = Math.round(Number(value));
            return Number.isFinite(n) && n >= min ? Math.min(max, n) : fallback;
        };
        const to = int(config.poiskkinoYearTo, thisYear, 1900, thisYear);
        const from = Math.min(int(config.poiskkinoYearFrom, 1990, 1900, thisYear), to);
        const step = int(config.poiskkinoYearStep, 2, 1, 50);
        const out = [];
        for (let end = to, i = 0; end >= from; end -= step, i++) {
            const key = keys[i % keys.length];
            out.push({ ...key, yearStart: Math.max(from, end - step + 1), yearEnd: end });
        }
        return out;
    }

    /**
     * Number of a key among the different keys of the rows, for log lines
     *
     * @param {Array<Record<string, unknown>>} rows rows of the run
     * @param {number} index row
     * @returns {string} "key 2/4"
     */
    static keyLabel(rows, index) {
        const keys = [...new Set(rows.map(row => SyncManager.keyOf(row)))];
        return `key ${keys.indexOf(SyncManager.keyOf(rows[index])) + 1}/${keys.length}`;
    }

    /**
     * Requests a PoiskKino key may make per day (setting dailyRequestLimit)
     *
     * @param {Record<string, unknown>} config instance settings
     * @returns {number} requests
     */
    static dailyLimitOf(config) {
        const n = Number(config.dailyRequestLimit ?? 200);
        return Number.isFinite(n) && n > 0 ? n : 200;
    }

    /**
     * Start of the next day of the request count: the sync script counts by the UTC date
     *
     * @returns {Date} next UTC midnight
     */
    static nextDay() {
        const d = new Date();
        return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
    }

    /**
     * Name of a source for log lines
     *
     * @param {string} source poiskkino or tmdb
     * @returns {string} name
     */
    static label(source) {
        return source === 'tmdb' ? 'TMDB' : 'PoiskKino';
    }

    /**
     * The key of a table row (a string or an object)
     *
     * @param {string | { key?: string }} keyItem row of the key table
     * @returns {string} the key
     */
    getKeyString(keyItem) {
        return SyncManager.keyOf(keyItem);
    }

    /**
     * Hash of an API key, to track it without storing it
     *
     * @param {string} apiKey API key
     * @returns {string} short hash
     */
    hashApiKey(apiKey) {
        const crypto = require('node:crypto');
        const keyString = this.getKeyString(apiKey);
        return crypto.createHash('md5').update(keyString).digest('hex').substring(0, 8);
    }

    /**
     * Requests a key made today, from the progress file the sync script keeps (it counts per key and UTC date)
     *
     * @param {string | { key?: string }} apiKey API key or row
     * @returns {number} requests today
     */
    requestsToday(apiKey) {
        try {
            const file = path.join(this.storeOf('poiskkino').dataDir, '.sync-progress.json');
            const progress = JSON.parse(fs.readFileSync(file, 'utf8'));
            const stats = progress && progress.keyStats && progress.keyStats[this.hashApiKey(apiKey)];
            const today = new Date().toISOString().split('T')[0];
            return stats && stats.lastRequestDate === today ? Number(stats.requestsToday) || 0 : 0;
        } catch {
            return 0;
        }
    }

    /**
     * Whether a key still has requests today
     *
     * @param {string | { key?: string }} apiKey API key or row
     * @param {number} dailyLimit requests per key and day
     * @returns {boolean} true when it may be used
     */
    canUseApiKey(apiKey, dailyLimit) {
        return this.requestsToday(apiKey) < dailyLimit;
    }

    /**
     * Finds the first row whose key still has requests today
     *
     * @param {Array<string | { key?: string }>} apiKeys rows of the key table
     * @param {number} dailyLimit requests per key and day
     * @returns {{ key: string, index: number } | null} the first usable row
     */
    findAvailableApiKey(apiKeys, dailyLimit) {
        for (let i = 0; i < apiKeys.length; i++) {
            if (this.canUseApiKey(apiKeys[i], dailyLimit)) {
                return { key: this.getKeyString(apiKeys[i]), index: i };
            }
        }
        return null; // every key used up today
    }

    /**
     * Hours between two automatic syncs: the admin allows 1-168, the code keeps it there too (a larger value would
     * overflow the timer)
     *
     * @param {unknown} value setting syncInterval
     * @returns {number} hours, 24 for an invalid value
     */
    static intervalHours(value) {
        const n = Number(value);
        return Number.isFinite(n) && n >= 1 ? Math.min(168, Math.round(n)) : 24;
    }

    /**
     * Milliseconds until the next HH:MM
     *
     * @param {string} timeStr time HH:MM
     * @returns {number} milliseconds
     */
    msUntilTime(timeStr) {
        const [hours, minutes] = timeStr.split(':').map(Number);
        const now = new Date();
        const next = new Date(now);
        next.setHours(hours, minutes, 0, 0);
        if (next <= now) {
            // already past today: tomorrow
            next.setDate(next.getDate() + 1);
        }
        return next - now;
    }

    /**
     * Starts the automatic sync
     * Mode 1 (syncScheduled=false): every N hours, the first run at once
     * Mode 2 (syncScheduled=true): daily at syncScheduledTime
     *
     * @param {Record<string, unknown>} config instance settings
     */
    startAutoSync(config) {
        if (this.autoSyncTimer || this.intervalTimers.length) {
            this.adapter.log.warn('Auto sync is already scheduled');
            return;
        }

        if (config.syncScheduled && config.syncScheduledTime) {
            // ── Daily at a fixed time ──────────────────────────────────────
            let timeStr = String(config.syncScheduledTime).trim();
            if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(timeStr)) {
                this.adapter.log.error(
                    `Invalid scheduled sync time "${config.syncScheduledTime}" (expected HH:MM), using 03:00`,
                );
                timeStr = '03:00';
            }

            const scheduleNext = () => {
                let nextDelay = this.msUntilTime(timeStr) + this.scheduleOffsetMs;
                // a timer may fire a little early: never run twice in the same minute
                if (nextDelay < 60 * 1000) {
                    nextDelay += 24 * 60 * 60 * 1000;
                }
                this.adapter.log.info(
                    `Next auto sync scheduled daily at ${timeStr} + ${Math.round(this.scheduleOffsetMs / 60000)} min (in ${Math.round(nextDelay / 60000)} min)`,
                );
                this.autoSyncTimer = this.adapter.setTimeout(() => {
                    this.runAutoSync(config);
                    scheduleNext();
                }, nextDelay);
            };

            scheduleNext();
        } else {
            // ── Every N hours, each source with its own interval ────────────────
            const sources = this.sourcesOf(config);
            for (const source of sources) {
                const hours = SyncManager.intervalOf(config, source);
                this.adapter.log.info(
                    sources.length > 1
                        ? `Auto sync of ${SyncManager.label(source)} scheduled every ${hours} hours`
                        : `Auto sync scheduled every ${hours} hours`,
                );
                this.intervalTimers.push(
                    this.adapter.setInterval(() => this.runAutoSync(config, [source]), hours * 60 * 60 * 1000),
                );
            }

            // the first run at once, every source
            this.runAutoSync(config);
        }
    }

    /**
     * Starts an automatic sync from a timer: errors end in the log, never as an unhandled rejection
     *
     * @param {Record<string, unknown>} config instance settings
     * @param {string[]} [sources] only these sources (their timer fired); every source by default
     */
    runAutoSync(config, sources) {
        this.performAutoSync(config, sources).catch(error =>
            this.adapter.log.error(`Auto sync failed: ${error.message}`),
        );
    }

    /**
     * Runs an automatic sync; while another source runs, the asked one waits in the queue behind it
     *
     * @param {Record<string, unknown>} config instance settings
     * @param {string[]} [sources] only these sources; every source by default
     */
    async performAutoSync(config, sources) {
        if (this.busy) {
            const waiting = (sources || this.sourcesOf(config)).filter(
                source => source !== this.source && !this.queue.includes(source) && this.stores[source],
            );
            if (waiting.length && !this.stopRequested) {
                this.queue.push(...waiting);
                this.adapter.log.info(
                    `Auto sync of ${waiting.map(SyncManager.label).join(', ')} queued after the running sync`,
                );
            } else {
                this.adapter.log.debug('Sync already running, skipping auto sync');
            }
            return;
        }
        try {
            await this.syncAll(config, { auto: true, sources });
        } catch (error) {
            this.adapter.log.error(`Auto sync failed: ${error.message}`);
        }
    }

    /**
     * Stops the automatic sync
     */
    stopAutoSync() {
        if (this.autoSyncTimer || this.intervalTimers.length) {
            if (this.autoSyncTimer) {
                this.adapter.clearTimeout(this.autoSyncTimer);
            }
            for (const timer of this.intervalTimers) {
                this.adapter.clearInterval(timer);
            }
            this.autoSyncTimer = null;
            this.intervalTimers = [];
            this.adapter.log.info('Auto sync stopped');
        }
    }

    /**
     * Starts the sync script of PoiskKino with one API key
     *
     * @param {Record<string, unknown>} config instance settings
     * @param {number} apiKeyIndex row of the key table
     */
    async startPoiskkino(config, apiKeyIndex = 0) {
        this.source = 'poiskkino';
        // API keys configured?
        if (!config.apiKeys || config.apiKeys.length === 0) {
            throw new Error('No API keys configured');
        }

        // the sync script must exist
        const scriptPath = path.join(__dirname, '../scripts/poiskkino-sync.cjs');
        if (!fs.existsSync(scriptPath)) {
            throw new Error('Sync script not found');
        }

        // the key of this run
        this.currentApiKeyIndex = apiKeyIndex;
        const keyConfig = config.apiKeys[this.currentApiKeyIndex];
        const apiKey = this.getKeyString(keyConfig);

        // Settings of this key, from the table of API keys; the defaults below are the
        // defaults of its columns and only matter for rows
        // where a field was left empty.
        const keyYearStart = typeof keyConfig === 'object' && keyConfig.yearStart ? keyConfig.yearStart : 2020;
        const keyYearEnd =
            typeof keyConfig === 'object' && keyConfig.yearEnd ? keyConfig.yearEnd : new Date().getFullYear();
        const keyMinVotes = typeof keyConfig === 'object' && keyConfig.minVotes != null ? keyConfig.minVotes : 1000;
        const keyMinRating = typeof keyConfig === 'object' && keyConfig.minRating != null ? keyConfig.minRating : 5;

        // The API key goes to the script through stdin: arguments show up in the process list
        const args = [scriptPath, '--key-stdin', '--data-dir', this.storeOf('poiskkino').dataDir];

        // Request settings, with the defaults of jsonConfig;
        // ?? instead of || keeps a value that was set on purpose.
        const maxRequestsPerRun = config.maxRequestsPerRun ?? 250;
        const dailyRequestLimit = config.dailyRequestLimit ?? 200;

        args.push('--max-requests', maxRequestsPerRun.toString());
        args.push('--daily-limit', dailyRequestLimit.toString());

        // content filters of this key
        args.push('--min-rating', keyMinRating.toString());
        args.push('--min-votes', keyMinVotes.toString());
        args.push('--year-start', keyYearStart.toString());
        args.push('--year-end', keyYearEnd.toString());

        // results of this row, from the output of the script
        this.row = {
            years: `${keyYearStart}-${keyYearEnd}`,
            saved: 0,
            newMovies: null,
            total: null,
            requests: 0,
            today: '',
        };
        this.adapter.log.info(
            `PoiskKino row ${apiKeyIndex + 1}/${config.apiKeys.length} (${SyncManager.keyLabel(config.apiKeys, apiKeyIndex)}): years ${keyYearStart}-${keyYearEnd}, minVotes: ${keyMinVotes}, minRating: ${keyMinRating}`,
        );

        // EU mirror
        if (config.useEuServer === true) {
            args.push('--eu-server');
            this.adapter.log.info('Using EU mirror: https://eu-api.poiskkino.dev');
        }

        // preserveSyncProgress
        if (config.preserveSyncProgress === false) {
            // without kept progress the run starts from the beginning (--reset)
            args.push('--reset');
            this.adapter.log.info('Sync will start from the beginning (preserveSyncProgress is disabled)');
        } else {
            this.adapter.log.info('Sync will continue from last position (preserveSyncProgress is enabled)');
        }

        this.adapter.log.info(`Max requests per run: ${maxRequestsPerRun}, Daily limit: ${dailyRequestLimit}`);

        // States
        await this.adapter.setStateAsync('sync.status', 'running', true);
        await this.adapter.setStateAsync('sync.progress', 0, true);
        await this.adapter.setStateAsync('sync.currentStep', 'Initializing...', true);
        await this.adapter.setStateAsync('sync.error', '', true);
        await this.adapter.setStateAsync('sync.foundMovies', 0, true);
        await this.adapter.setStateAsync('sync.newMovies', this.run ? this.run.newMovies : 0, true);

        this.launch(args, apiKey, config);
    }

    /**
     * Starts the TMDB sync script; the script keeps the rate and the budgets itself (scripts/tmdb-sync.cjs)
     *
     * @param {Record<string, unknown>} config instance settings
     */
    async startTmdb(config) {
        const apiKey = String(config.tmdbApiKey || '').trim();
        if (!apiKey) {
            throw new Error('No TMDB API key configured');
        }
        const scriptPath = path.join(__dirname, '../scripts/tmdb-sync.cjs');
        this.source = 'tmdb';
        const store = this.storeOf('tmdb');
        const language = String(config.tmdbLanguage || this.adapter.systemLanguage || 'en');
        const args = [scriptPath, '--key-stdin', '--data-dir', store.dataDir, '--language', language];
        const numbers = {
            '--year-start': config.tmdbYearStart,
            '--year-end': config.tmdbYearEnd,
            '--min-votes': config.tmdbMinVotes,
            '--min-rating': config.tmdbMinRating,
            '--max-requests': config.tmdbRequestsPerRun,
            '--daily-limit': config.tmdbDailyLimit,
        };
        for (const [flag, value] of Object.entries(numbers)) {
            if (value !== undefined && value !== null && value !== '' && Number(value) > 0) {
                args.push(flag, String(value));
            }
        }
        if (config.tmdbSeries === false) {
            args.push('--no-series');
        }
        // the same titles in further languages (each with the budget of a run, all together with the daily one)
        const extras = store.extraLanguages || [];
        if (extras.length) {
            args.push('--extra-languages', extras.join(','));
        }
        this.adapter.log.info(
            `Starting TMDB sync (language ${language}${extras.length ? `, also ${extras.join(', ')}` : ''})`,
        );
        await this.adapter.setStateAsync('sync.status', 'running', true);
        await this.adapter.setStateAsync('sync.progress', 0, true);
        await this.adapter.setStateAsync('sync.currentStep', 'Initializing...', true);
        await this.adapter.setStateAsync('sync.error', '', true);
        await this.adapter.setStateAsync('sync.newMovies', 0, true);
        this.launch(args, apiKey, config);
    }

    /**
     * Runs a sync script and follows its output
     *
     * @param {string[]} args script and its arguments
     * @param {string} apiKey key, written to stdin
     * @param {Record<string, unknown>} config instance settings
     */
    launch(args, apiKey, config) {
        // process.execPath: the Node.js of ioBroker, "node" may not be on the PATH of the service
        this.process = spawn(process.execPath, args, { cwd: path.join(__dirname, '../scripts') });
        this.process.stdin.end(apiKey);

        this.isRunning = true;
        // why a TMDB run ended early (a budget), shown instead of "Completed"
        this.limitNote = '';

        // Output
        this.process.stdout.on('data', data => {
            const output = data.toString();
            this.adapter.log.debug(`Sync output: ${output}`);
            void this.parseOutput(output); // catches its errors itself
        });

        // Errors
        this.process.stderr.on('data', data => {
            const error = data.toString();
            this.adapter.log.error(`Sync error: ${error}`);
        });

        // End
        this.process.on('close', code => {
            this.isRunning = false;
            this.process = null;
            this.onClose(code, config).catch(error => {
                this.adapter.log.error(`Sync: could not finish the run: ${error.message}`);
            });
        });

        this.process.on('error', error => {
            this.adapter.log.error(`Failed to start sync process: ${error.message}`);
            this.isRunning = false;
            this.process = null;
            Promise.all([
                this.adapter.setStateAsync('sync.status', 'error', true),
                this.adapter.setStateAsync('sync.error', error.message, true),
            ]).catch(e => this.adapter.log.debug(`Sync states: ${e.message}`));
        });
    }

    /**
     * What happens after the sync script ended: the next key, the states
     *
     * @param {number | null} code exit code
     * @param {Record<string, unknown>} config instance settings
     */
    async onClose(code, config) {
        try {
            await this.finishRun(code, config);
        } finally {
            if (!this.isRunning) {
                this.chain = false;
            }
        }
    }

    /**
     * The end of a script run (see onClose)
     *
     * @param {number | null} code exit code
     * @param {Record<string, unknown>} config instance settings
     */
    async finishRun(code, config) {
        const name = SyncManager.label(this.source);
        if (code === 0 && this.source === 'tmdb') {
            // one source, one key: the script keeps its own budgets
            const note = this.limitNote;
            this.adapter.log.info(
                note ? `${name} synchronization ended: ${note}` : `${name} synchronization completed successfully`,
            );
            await this.storeOf('tmdb').pushToStorage();
            await this.adapter.setStateAsync('sync.reloadApp', true, true);
            await this.adapter.setStateAsync('sync.status', this.stopRequested ? 'idle' : 'completed', true);
            await this.adapter.setStateAsync('sync.lastSync', new Date().toISOString(), true);
            await this.adapter.setStateAsync(
                'sync.currentStep',
                this.stopRequested ? 'Stopped by user' : this.step(note || 'Completed'),
                true,
            );
            await this.continueQueue(config);
            return;
        }
        if (code === 0) {
            this.adapter.log.info(this.rowResult(config));
            // copied into the file storage after the last key of this run
            this.poiskkinoUnsaved = true;

            // another key to go on with?
            const remainingKeys = config.apiKeys.slice(this.currentApiKeyIndex + 1);
            // the next row whose key still has requests today
            const nextKey = this.findAvailableApiKey(remainingKeys, SyncManager.dailyLimitOf(config));

            if (this.stopRequested) {
                this.adapter.log.info(this.runSummary('stopped'));
                await this.savePoiskkino();
                await this.adapter.setStateAsync('sync.status', 'idle', true);
                await this.adapter.setStateAsync('sync.currentStep', 'Stopped by user', true);
            } else if (nextKey && remainingKeys.length > 0) {
                const nextIndex = this.currentApiKeyIndex + 1 + nextKey.index;
                if (this.run) {
                    this.run.skipped += nextKey.index;
                }
                await this.adapter.setStateAsync('sync.status', 'running', true);
                await this.adapter.setStateAsync(
                    'sync.currentStep',
                    `Next row ${nextIndex + 1}/${config.apiKeys.length}...`,
                    true,
                );
                // a short pause before the next key
                await delay(2000);
                if (this.stopRequested) {
                    await this.savePoiskkino();
                    await this.adapter.setStateAsync('sync.status', 'idle', true);
                    await this.adapter.setStateAsync('sync.currentStep', 'Stopped by user', true);
                    return;
                }
                try {
                    await this.startPoiskkino(config, nextIndex);
                } catch (error) {
                    await this.savePoiskkino();
                    this.adapter.log.error(`Could not start row ${nextIndex + 1}: ${error.message}`);
                    await this.adapter.setStateAsync('sync.status', 'error', true);
                    await this.adapter.setStateAsync('sync.error', error.message, true);
                }
            } else {
                if (this.run) {
                    this.run.skipped += remainingKeys.length;
                }
                this.adapter.log.info(this.runSummary('finished'));
                await this.savePoiskkino();
                await this.adapter.setStateAsync('sync.status', 'completed', true);
                await this.adapter.setStateAsync('sync.progress', 100, true);
                await this.adapter.setStateAsync('sync.lastSync', new Date().toISOString(), true);
                await this.adapter.setStateAsync('sync.currentStep', this.step('Completed'), true);
                await this.continueQueue(config);
            }
        } else if (code === null || code === 143 || code === 15 || this.stopRequested) {
            // stopped by the user (SIGTERM = 143, SIGKILL = 9)
            this.adapter.log.info('Synchronization stopped by user');
            await this.savePoiskkino();
            await this.adapter.setStateAsync('sync.status', 'idle', true);
            await this.adapter.setStateAsync('sync.currentStep', 'Stopped by user', true);
        } else {
            // any other code is an error
            this.adapter.log.error(`Synchronization failed with code ${code}`);
            await this.savePoiskkino();
            await this.adapter.setStateAsync('sync.status', 'error', true);
            await this.adapter.setStateAsync('sync.error', `Process exited with code ${code}`, true);
            await this.continueQueue(config);
        }
    }

    /**
     * Copies the PoiskKino database into the file storage when a key of this run changed it, and tells the app
     */
    async savePoiskkino() {
        if (!this.poiskkinoUnsaved) {
            return;
        }
        this.poiskkinoUnsaved = false;
        await this.storeOf('poiskkino').pushToStorage();
        await this.adapter.setStateAsync('sync.reloadApp', true, true);
    }

    /**
     * A text of sync.currentStep, named after its source when both databases are synced
     *
     * @param {string} text text
     * @returns {string} text
     */
    step(text) {
        return this.started > 1 || this.queue.length ? `${SyncManager.label(this.source)}: ${text}` : text;
    }

    /**
     * After a source: the next one of this run (both databases kept), unless the user stopped
     *
     * @param {Record<string, unknown>} config instance settings
     */
    async continueQueue(config) {
        if (this.stopRequested || !this.queue.length) {
            return;
        }
        this.adapter.log.info(`Next: ${SyncManager.label(this.queue[0])} database`);
        await delay(this.pause);
        if (!this.stopRequested) {
            await this.startNext(config);
        }
    }

    /**
     * Stops the sync script (SIGTERM, SIGKILL after 5 s)
     */
    async stop() {
        this.stopRequested = true;

        if (!this.isRunning || !this.process) {
            this.adapter.log.debug('No synchronization is running');
            return;
        }

        this.adapter.log.info('Stopping synchronization...');

        const proc = this.process;
        const exited = new Promise(resolve => proc.once('exit', resolve));

        proc.kill('SIGTERM');

        // Wait until it really ended; kill it when it does not react.
        // (proc.killed is true as soon as the signal was sent, so it proves nothing)
        const result = await Promise.race([exited.then(() => 'exited'), delay(5000, 'timeout')]);
        if (result === 'timeout' && proc.exitCode === null && proc.signalCode === null) {
            proc.kill('SIGKILL');
            await exited;
        }
        // the 'close' handler sets the states
    }

    /**
     * New movies of the current row: the summary of the script, or the sum of its saves
     *
     * @returns {number} new movies
     */
    rowNew() {
        const row = this.row;
        return row ? (row.newMovies ?? row.saved) : 0;
    }

    /**
     * Log line at the end of a PoiskKino row; adds the row to the counts of the run
     *
     * @param {Record<string, unknown>} config settings of the run (rows in apiKeys)
     * @returns {string} log line
     */
    rowResult(config) {
        const rows = Array.isArray(config.apiKeys) ? config.apiKeys : [];
        const index = this.currentApiKeyIndex;
        const row = this.row || { years: '?', total: null, requests: 0, today: '' };
        const added = this.rowNew();
        if (this.run) {
            this.run.rows++;
            this.run.newMovies += added;
            this.run.requests += row.requests;
            if (row.total != null) {
                this.run.total = row.total;
            }
        }
        this.row = null;
        const parts = [`+${added} new movies`];
        if (row.total != null) {
            parts.push(`total ${row.total}`);
        }
        parts.push(`${row.requests} requests`);
        const key = rows[index] ? SyncManager.keyLabel(rows, index) : 'key ?';
        return `PoiskKino row ${index + 1}/${rows.length} done (${key}, years ${row.years}): ${parts.join(', ')}${
            row.today ? ` (key today: ${row.today})` : ''
        }`;
    }

    /**
     * Log line at the end of a PoiskKino run
     *
     * @param {string} how finished or stopped
     * @returns {string} log line
     */
    runSummary(how) {
        const run = this.run || { rows: 0, newMovies: 0, total: null, requests: 0, skipped: 0 };
        let text = `PoiskKino run ${how}: ${run.rows} rows, +${run.newMovies} new movies`;
        if (run.total != null) {
            text += `, total ${run.total}`;
        }
        text += `, ${run.requests} requests`;
        if (run.skipped) {
            text += `; ${run.skipped} rows skipped (key used up today)`;
        }
        return text;
    }

    /**
     * Reads the progress from the output of the script into the states
     *
     * @param {string} output output chunk
     */
    async parseOutput(output) {
        try {
            // TMDB: a budget ended the run early; before any await, the end of the script may come right after
            const dayLimit = output.match(/Daily request limit reached \((\d+)\/(\d+)\)/);
            const lost = output.match(/Connection to TMDB lost \((.*)\): the next run goes on/);
            const runBudget = output.match(/Request budget of this run used up: the next run goes on(?: \(([^)]*)\))?/);
            if (dayLimit) {
                this.limitNote = `daily request limit reached (${dayLimit[1]}/${dayLimit[2]}), the sync goes on tomorrow`;
            } else if (runBudget) {
                this.limitNote = `request budget of this run used up, the next run goes on${runBudget[1] ? ` (${runBudget[1]})` : ''}`;
            }
            if (lost) {
                this.limitNote = `connection to TMDB lost (${lost[1]}), the next run goes on`;
                this.adapter.log.warn(`TMDB: connection lost after several attempts: ${lost[1]}`);
            }
            // PoiskKino: results of the row first, before any await: the end of the script may come right after
            const row = this.source === 'poiskkino' ? this.row : null;
            if (row) {
                for (const saved of output.matchAll(/Saved (\d+) new movies \(total: (\d+)\)/g)) {
                    row.saved += parseInt(saved[1]);
                    row.total = parseInt(saved[2]);
                }
                const rowNew = output.match(/New movies: (\d+)/);
                if (rowNew) {
                    row.newMovies = parseInt(rowNew[1]);
                }
                const rowUsed = output.match(/Requests used: (\d+)/);
                if (rowUsed) {
                    row.requests = parseInt(rowUsed[1]);
                }
                for (const today of output.matchAll(/Requests today(?: \[key [^\]]*\])?: (\d+)\/(\d+)/g)) {
                    row.today = `${today[1]}/${today[2]}`;
                }
                // the demo plan serves 10 pages per query: the script goes on with fewer votes
                for (const split of output.matchAll(
                    /Page limit of the demo plan, going on with votes (\d+)-(\d+) for years (\S+)/g,
                )) {
                    this.adapter.log.info(
                        `PoiskKino: years ${split[3]} have more than 2500 movies, going on with votes ${split[1]}-${split[2]}`,
                    );
                }
                // the API refused the key although our count had requests left
                const refused = output.match(/Daily API limit reached\s+API answer: (.*)/);
                if (refused) {
                    this.adapter.log.warn(`PoiskKino: the API refused the key, daily limit: ${refused[1].trim()}`);
                }
                // the connection failed at every attempt: the next row is tried, this one goes on at the next run
                const network = output.match(/Network error after all attempts: (.+)/);
                if (network) {
                    this.adapter.log.warn(
                        `PoiskKino: connection lost after several attempts (${network[1].trim()}), years ${row.years} go on at the next run`,
                    );
                }
                // the votes cannot be split further: the rest of these years is not loaded
                const pageLimit = output.match(/Page limit of the demo plan reached: (.+)/);
                if (pageLimit) {
                    this.adapter.log.warn(
                        `PoiskKino: page limit of the demo plan reached, ${pageLimit[1].trim()}. Raise minVotes for these years to load the rest`,
                    );
                }
            }
            const runNew = row ? (this.run ? this.run.newMovies : 0) + this.rowNew() : null;

            // messages of the script

            // "Received X movies"
            const moviesMatch = output.match(/Received (\d+) movies/);
            if (moviesMatch) {
                await this.adapter.setStateAsync('sync.currentStep', `Received ${moviesMatch[1]} movies`, true);
            }

            // "Found in this session: X"
            const totalFoundMatch = output.match(/Found in this session: (\d+)/);
            if (totalFoundMatch) {
                const totalFound = parseInt(totalFoundMatch[1]);
                await this.adapter.setStateAsync('sync.foundMovies', totalFound, true);
            }

            // "Progress: X/Y requests, total: Z movies"
            const progressMatch = output.match(/Progress: (\d+)\/(\d+) requests, total: (\d+) movies/);
            if (progressMatch) {
                const current = parseInt(progressMatch[1]);
                const total = parseInt(progressMatch[2]);
                const totalMovies = parseInt(progressMatch[3]);
                const progress = Math.round((current / total) * 100);
                await this.adapter.setStateAsync('sync.progress', progress, true);
                if (this.source === this.mainSource) {
                    await this.adapter.setStateAsync('sync.totalMovies', totalMovies, true);
                }
                await this.adapter.setStateAsync(movieCountState(this.source), totalMovies, true);
                await this.adapter.setStateAsync('sync.currentStep', `Request ${current}/${total}`, true);
            }

            // "Language ru-RU: X/Y titles" — a further language of TMDB catches up with the main database
            const languageMatch = output.match(/Language (\S+): (\d+)\/(\d+) titles/);
            if (languageMatch) {
                await this.adapter.setStateAsync(
                    'sync.currentStep',
                    `${languageMatch[1]}: ${languageMatch[2]}/${languageMatch[3]} titles`,
                    true,
                );
            }

            // "✓ Saved X new movies (total: Y)"
            const savedMatch = output.match(/Saved (\d+) new movies \(total: (\d+)\)/);
            if (savedMatch) {
                await this.adapter.setStateAsync('sync.newMovies', parseInt(savedMatch[1]), true);
                // total: Y is the real number in the database file (sync.totalMovies counts the chosen source)
                if (this.source === this.mainSource) {
                    await this.adapter.setStateAsync('sync.totalMovies', parseInt(savedMatch[2]), true);
                }
                await this.adapter.setStateAsync(movieCountState(this.source), parseInt(savedMatch[2]), true);
            }

            // "New movies: X"
            const newMoviesMatch = output.match(/New movies: (\d+)/);
            if (newMoviesMatch) {
                await this.adapter.setStateAsync('sync.newMovies', parseInt(newMoviesMatch[1]), true);
            }

            if (runNew !== null && /Saved \d+ new movies|New movies: \d+/.test(output)) {
                await this.adapter.setStateAsync('sync.newMovies', runNew, true);
            }

            // "Total movies: X" — only in the final summary
            const totalMoviesMatch = output.match(/Total movies: (\d+)/);
            if (totalMoviesMatch) {
                // read the real number from the database file, not the counter of the script
                await this.adapter.updateMovieCount();
            }

            // "Requests used: X" — requests of this run
            const usedRequestsMatch = output.match(/Requests used: (\d+)/);
            if (usedRequestsMatch) {
                await this.adapter.setStateAsync('sync.requestsUsed', parseInt(usedRequestsMatch[1]), true);
            }

            // "Requests left today: X"
            const remainingRequestsMatch = output.match(/Requests left today: (\d+)/);
            if (remainingRequestsMatch) {
                await this.adapter.setStateAsync('sync.requestsRemaining', parseInt(remainingRequestsMatch[1]), true);
            }

            // "Requests today [key …]: X/Y" — from the progress at the start of the script
            const todayMatch = output.match(/Requests today(?: \[key [^\]]*\])?: (\d+)\/(\d+)/);
            if (todayMatch) {
                const used = parseInt(todayMatch[1]);
                const limit = parseInt(todayMatch[2]);
                await this.adapter.setStateAsync('sync.requestsUsed', used, true);
                await this.adapter.setStateAsync('sync.requestsRemaining', limit - used, true);
            }

            // "✓ Sync completed"
            if (output.includes('Sync completed')) {
                await this.adapter.setStateAsync('sync.currentStep', this.limitNote || 'Completed', true);
                await this.adapter.setStateAsync('sync.progress', 100, true);
            }

            // "Extending the years: X-Y"
            const periodMatch = output.match(/Extending the years: (\d+)-(\d+)/);
            if (periodMatch) {
                await this.adapter.setStateAsync(
                    'sync.currentStep',
                    `Extending the years: ${periodMatch[1]}-${periodMatch[2]}`,
                    true,
                );
            }

            // Errors
            if (output.includes('❌')) {
                const errorMatch = output.match(/❌\s*(.+)/);
                if (errorMatch) {
                    await this.adapter.setStateAsync('sync.error', errorMatch[1].trim(), true);
                }
            }
        } catch (error) {
            this.adapter.log.error(`Error parsing output: ${error.message}`);
        }
    }
}

module.exports = SyncManager;
