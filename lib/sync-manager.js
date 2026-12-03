'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { atomicWrite } = require('./fs-utils');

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
        this.cooldownFile = path.join(dbStore.dataDir, 'key-cooldowns.json');
        this.apiKeyTimestamps = this.loadTimestamps();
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
     * Hours between two automatic syncs of a source: PoiskKino uses syncInterval (also the cooldown of its keys),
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
     * Starts the next source of the queue; one that cannot start (no key, keys on cooldown) is skipped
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
     * Starts the sync of one source; PoiskKino takes the first key that is not on cooldown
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
        const validKeys = (config.apiKeys || []).filter(item => this.getKeyString(item));
        if (validKeys.length === 0) {
            throw new Error('No API keys configured');
        }
        const syncIntervalHours = SyncManager.intervalHours(config.syncInterval);
        const availableKey = this.findAvailableApiKey(validKeys, syncIntervalHours);
        if (!availableKey) {
            throw new Error('All API keys are on cooldown');
        }
        this.adapter.log.info(`Using API key ${availableKey.index + 1}/${validKeys.length}`);
        await this.startPoiskkino({ ...config, apiKeys: validKeys }, availableKey.index);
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
     * Loads the time of the last sync per key
     *
     * @returns {Record<string, number>} times by key hash
     */
    loadTimestamps() {
        try {
            const data = JSON.parse(fs.readFileSync(this.cooldownFile, 'utf8'));
            return data && typeof data === 'object' ? data : {};
        } catch {
            return {};
        }
    }

    /**
     * Saves the time of the last sync per key
     */
    saveTimestamps() {
        try {
            fs.mkdirSync(this.dbStore.dataDir, { recursive: true });
            atomicWrite(this.cooldownFile, JSON.stringify(this.apiKeyTimestamps));
        } catch (error) {
            this.adapter.log.warn(`Could not persist API key cooldowns: ${error.message}`);
        }
    }

    /**
     * The key of a table row (a string or an object)
     *
     * @param {string | { key?: string }} keyItem row of the key table
     * @returns {string} the key
     */
    getKeyString(keyItem) {
        if (typeof keyItem === 'string') {
            return keyItem;
        }
        if (keyItem && typeof keyItem.key === 'string') {
            return keyItem.key.trim();
        }
        return '';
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
     * Whether a key may be used (enough time since its last sync)
     *
     * @param {string} apiKey API key
     * @param {number} syncIntervalHours cooldown in hours
     * @returns {boolean} true when it may be used
     */
    canUseApiKey(apiKey, syncIntervalHours) {
        const keyHash = this.hashApiKey(apiKey);
        const lastTimestamp = this.apiKeyTimestamps[keyHash];

        if (!lastTimestamp) {
            return true; // never used
        }

        const now = Date.now();
        const elapsedHours = (now - lastTimestamp) / (1000 * 60 * 60);

        return elapsedHours >= syncIntervalHours;
    }

    /**
     * Stores the time of the last sync of a key
     *
     * @param {string} apiKey API key
     */
    updateApiKeyTimestamp(apiKey) {
        const keyHash = this.hashApiKey(apiKey);
        this.apiKeyTimestamps[keyHash] = Date.now();
        this.saveTimestamps();
    }

    /**
     * Finds a key that may be used
     *
     * @param {Array<string | { key?: string }>} apiKeys rows of the key table
     * @param {number} syncIntervalHours cooldown in hours
     * @returns {{ key: string, index: number } | null} the first usable key
     */
    findAvailableApiKey(apiKeys, syncIntervalHours) {
        for (let i = 0; i < apiKeys.length; i++) {
            if (this.canUseApiKey(apiKeys[i], syncIntervalHours)) {
                return { key: this.getKeyString(apiKeys[i]), index: i };
            }
        }
        return null; // all keys on cooldown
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

        this.adapter.log.info(
            `Key ${apiKeyIndex + 1} year range: ${keyYearStart}-${keyYearEnd}, minVotes: ${keyMinVotes}, minRating: ${keyMinRating}`,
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

        this.adapter.log.info(`Starting sync with API key ${this.currentApiKeyIndex + 1}/${config.apiKeys.length}`);
        this.adapter.log.info(`Max requests per run: ${maxRequestsPerRun}, Daily limit: ${dailyRequestLimit}`);

        // States
        await this.adapter.setStateAsync('sync.status', 'running', true);
        await this.adapter.setStateAsync('sync.progress', 0, true);
        await this.adapter.setStateAsync('sync.currentStep', 'Initializing...', true);
        await this.adapter.setStateAsync('sync.error', '', true);
        await this.adapter.setStateAsync('sync.foundMovies', 0, true);
        await this.adapter.setStateAsync('sync.newMovies', 0, true);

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
        // the same titles in further languages (they share the budgets of the run and of the day)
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
            this.onClose(code, config, apiKey).catch(error => {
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
     * @param {string} apiKey key of this run
     */
    async onClose(code, config, apiKey) {
        try {
            await this.finishRun(code, config, apiKey);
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
     * @param {string} apiKey key of this run
     */
    async finishRun(code, config, apiKey) {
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
            this.adapter.log.info(`${name} synchronization completed successfully`);
            // time of the last sync of this key
            this.updateApiKeyTimestamp(apiKey);
            // copied into the file storage after the last key of this run
            this.poiskkinoUnsaved = true;

            // another key to go on with?
            const remainingKeys = config.apiKeys.slice(this.currentApiKeyIndex + 1);
            const nextKey = this.findAvailableApiKey(remainingKeys, 0); // cooldown 0: the next key at once

            if (this.stopRequested) {
                await this.savePoiskkino();
                await this.adapter.setStateAsync('sync.status', 'idle', true);
                await this.adapter.setStateAsync('sync.currentStep', 'Stopped by user', true);
            } else if (nextKey && remainingKeys.length > 0) {
                const nextIndex = this.currentApiKeyIndex + 1 + nextKey.index;
                this.adapter.log.info(
                    `Daily limit reached for key ${this.currentApiKeyIndex + 1}. Switching to key ${nextIndex + 1}/${config.apiKeys.length}`,
                );
                await this.adapter.setStateAsync('sync.status', 'running', true);
                await this.adapter.setStateAsync('sync.currentStep', `Switching to API key ${nextIndex + 1}...`, true);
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
                    this.adapter.log.error(`Could not switch to API key ${nextIndex + 1}: ${error.message}`);
                    await this.adapter.setStateAsync('sync.status', 'error', true);
                    await this.adapter.setStateAsync('sync.error', error.message, true);
                }
            } else {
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
     * Reads the progress from the output of the script into the states
     *
     * @param {string} output output chunk
     */
    async parseOutput(output) {
        try {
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
            }

            // "New movies: X"
            const newMoviesMatch = output.match(/New movies: (\d+)/);
            if (newMoviesMatch) {
                await this.adapter.setStateAsync('sync.newMovies', parseInt(newMoviesMatch[1]), true);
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

            // TMDB: a budget ended the run early
            const dayLimit = output.match(/Daily request limit reached \((\d+)\/(\d+)\)/);
            if (dayLimit) {
                this.limitNote = `daily request limit reached (${dayLimit[1]}/${dayLimit[2]}), the sync goes on tomorrow`;
            } else if (output.includes('Request budget of this run used up')) {
                this.limitNote = 'request budget of this run used up, the next run goes on';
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
