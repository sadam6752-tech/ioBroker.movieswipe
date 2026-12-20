'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { atomicWrite, atomicCopy, readMoviesFile } = require('./fs-utils');
const { tmdbFiles, migrateLegacy, removeOtherLanguages } = require('../scripts/tmdb-sync.cjs');

const DB_NAME = 'movies-poiskkino.json';
/** the single TMDB database of the 1.9.0 betas; now each language has its own (movies-tmdb-<language>.json) */
const LEGACY_TMDB_NAME = 'movies-tmdb.json';

/**
 * Storage of the movie database.
 *
 * - The working copy lives in the data directory of the instance (iobroker-data/movieswipe.N/):
 *   the web server reads it, the sync script writes it. An adapter update does not touch it.
 * - The lasting copy lives in the ioBroker file storage below the mount point
 *   `<namespace>.storage` (type "meta"): the ioBroker backup takes it along and it survives a new installation.
 */
class DbStore {
    /**
     * @param adapter adapter instance
     * @param dataDir data directory of the instance (working copy, progress)
     * @param legacyBackupFile old backup in iobroker-data (migration from versions <= 1.1.3)
     * @param legacyProgressFile old progress file next to the script
     * @param [source] data source: poiskkino (default) or tmdb
     * @param [language] TMDB language of the TMDB database (de-DE …); each language has a database of its own
     * @param [extraLanguages] further TMDB languages: the same titles in more languages (scripts/tmdb-sync.cjs)
     */
    constructor(
        adapter,
        dataDir,
        legacyBackupFile,
        legacyProgressFile,
        source = 'poiskkino',
        language = 'en-US',
        extraLanguages = [],
    ) {
        this.adapter = adapter;
        this.dataDir = dataDir;
        this.source = source === 'tmdb' ? 'tmdb' : 'poiskkino';
        this.language = language;
        this.extraLanguages = this.source === 'tmdb' ? extraLanguages.filter(l => l && l !== language) : [];
        this.dbName = this.source === 'tmdb' ? tmdbFiles(language).db : DB_NAME;
        this.dbFile = path.join(dataDir, this.dbName);
        this.legacyBackupFile = legacyBackupFile;
        this.legacyProgressFile = legacyProgressFile;
        this.mount = `${adapter.namespace}.storage`;
    }

    /**
     * The database file of a TMDB language: the main one or a further one; null for a language without a database
     *
     * @param {string} language TMDB language (de-DE …)
     * @returns {string | null} path of the file
     */
    fileOf(language) {
        if (this.source !== 'tmdb') {
            return null;
        }
        if (language === this.language) {
            return this.dbFile;
        }
        return this.extraLanguages.includes(language) ? path.join(this.dataDir, tmdbFiles(language).db) : null;
    }

    /** @returns {string[]} names of the files of the further languages */
    get extraNames() {
        return this.extraLanguages.map(l => tmdbFiles(l).db);
    }

    /**
     * Whether the database is kept in the ioBroker file storage
     *
     * @returns {boolean} true unless switched off
     */
    get persistent() {
        return this.adapter.config.preserveDatabase !== false;
    }

    /**
     * Prepares the working copy: the file storage, an old backup or an empty database
     */
    async init() {
        fs.mkdirSync(this.dataDir, { recursive: true });

        await this.adapter.setObjectNotExistsAsync(this.mount, {
            type: 'meta',
            common: {
                name: {
                    en: 'File storage',
                    de: 'Dateiablage',
                    ru: 'Файловое хранилище',
                    pt: 'Armazenamento de ficheiros',
                    nl: 'Bestandsopslag',
                    fr: 'Stockage de fichiers',
                    it: 'Archivio file',
                    es: 'Almacenamiento de archivos',
                    pl: 'Magazyn plików',
                    uk: 'Файлове сховище',
                    'zh-cn': '文件存储',
                },
                type: 'meta.user',
            },
            native: {},
        });

        this.migrateProgress();
        if (this.source === 'tmdb') {
            await this.prepareTmdbLanguages();
            // the further languages come back from the storage too (an ioBroker backup takes them along)
            if (this.persistent) {
                for (const name of this.extraNames) {
                    if (!readMoviesFile(path.join(this.dataDir, name))) {
                        await this.pullFromStorage(name);
                    }
                }
            }
        }

        if (!this.persistent) {
            this.adapter.log.debug('Database preservation is disabled');
            await this.removeFromStorage();
            this.ensureEmpty();
            return;
        }

        // the working copy wins when it is valid
        if (readMoviesFile(this.dbFile)) {
            await this.pushToStorage({ onlyIfMissing: true });
            await this.removeLegacyBackup();
            return;
        }

        if (fs.existsSync(this.dbFile)) {
            this.adapter.log.warn('Working database is corrupt, trying to restore it');
        }

        // 1) the ioBroker storage (e.g. after a restore of an ioBroker backup)
        if (await this.pullFromStorage()) {
            this.adapter.log.info('Database restored from ioBroker file storage');
            return;
        }

        // 2) the old backup (migration)
        if (this.source !== 'tmdb' && readMoviesFile(this.legacyBackupFile)) {
            atomicCopy(this.legacyBackupFile, this.dbFile);
            this.adapter.log.info(`Database migrated from ${this.legacyBackupFile}`);
            await this.pushToStorage();
            await this.removeLegacyBackup();
            return;
        }

        // 3) an empty database until the first sync (the package carries no database)
        this.ensureEmpty();
        await this.pushToStorage();
    }

    /**
     * Removes the old database copy of versions up to 1.1.3 (movies-poiskkino.backup.json) once it is not needed:
     * only when the working copy is valid and the database is in the ioBroker file storage too
     */
    async removeLegacyBackup() {
        if (this.source === 'tmdb' || !this.legacyBackupFile || !fs.existsSync(this.legacyBackupFile)) {
            return;
        }
        try {
            if (!readMoviesFile(this.dbFile) || !(await this.adapter.fileExistsAsync(this.mount, this.dbName))) {
                return;
            }
            fs.rmSync(this.legacyBackupFile, { force: true });
            this.adapter.log.info(
                `Old database copy ${path.basename(this.legacyBackupFile)} removed (no longer needed)`,
            );
        } catch (error) {
            this.adapter.log.warn(`Could not remove the old database copy: ${error.message}`);
        }
    }

    /**
     * Creates an empty working copy when there is none: the first sync fills it
     */
    ensureEmpty() {
        if (readMoviesFile(this.dbFile)) {
            return;
        }
        if (this.source === 'tmdb') {
            atomicWrite(this.dbFile, JSON.stringify({ source: 'tmdb', language: this.language, movies: [] }));
            this.adapter.log.info(`TMDB database in ${this.language} created; start a sync to fill it`);
        } else {
            atomicWrite(this.dbFile, JSON.stringify({ movies: [] }));
            this.adapter.log.info('PoiskKino database created; enter an API key and start a sync to fill it');
        }
    }

    /**
     * TMDB: one database per language. The single database of the betas becomes the one of its language; with
     * "delete the database when the language changes" the databases of the other languages are removed, otherwise
     * they stay and come back when their language is chosen again.
     */
    async prepareTmdbLanguages() {
        const log = line => this.adapter.log.info(line);
        try {
            migrateLegacy(this.dataDir, log);
        } catch (error) {
            this.adapter.log.warn(`Could not migrate the TMDB database: ${error.message}`);
        }
        const storage = await this.storageNames();
        if (storage.includes(LEGACY_TMDB_NAME)) {
            try {
                const { file } = await this.adapter.readFileAsync(this.mount, LEGACY_TMDB_NAME);
                const buffer = Buffer.isBuffer(file) ? file : Buffer.from(file);
                const db = JSON.parse(buffer.toString('utf8'));
                const name = db && db.language && Array.isArray(db.movies) ? tmdbFiles(db.language).db : '';
                if (name && !storage.includes(name)) {
                    await this.adapter.writeFileAsync(this.mount, name, buffer);
                    storage.push(name);
                }
                await this.adapter.delFileAsync(this.mount, LEGACY_TMDB_NAME);
            } catch (error) {
                this.adapter.log.warn(`Could not migrate the TMDB database in the file storage: ${error.message}`);
            }
        }
        if (this.adapter.config.tmdbDeleteOnLanguageChange !== true) {
            return;
        }
        const removed = removeOtherLanguages(this.dataDir, [this.language, ...this.extraLanguages]);
        const keep = [this.dbName, ...this.extraNames];
        for (const name of storage) {
            if (/^movies-tmdb-.+\.json$/.test(name) && !keep.includes(name)) {
                try {
                    await this.adapter.delFileAsync(this.mount, name);
                    if (!removed.includes(name)) {
                        removed.push(name);
                    }
                } catch (error) {
                    this.adapter.log.warn(`Could not remove ${name} from the file storage: ${error.message}`);
                }
            }
        }
        if (removed.length) {
            this.adapter.log.info(`TMDB databases of other languages removed: ${removed.join(', ')}`);
        }
    }

    /** @returns {Promise<string[]>} names of the files in the file storage of the instance */
    async storageNames() {
        try {
            const entries = await this.adapter.readDirAsync(this.mount, '');
            return (entries || []).filter(e => e && !e.isDir).map(e => e.file);
        } catch {
            return [];
        }
    }

    /** Moves the sync progress out of the adapter directory (an update lost it there) */
    migrateProgress() {
        const target = path.join(this.dataDir, '.sync-progress.json');
        try {
            if (!fs.existsSync(target) && fs.existsSync(this.legacyProgressFile)) {
                atomicCopy(this.legacyProgressFile, target);
                this.adapter.log.info('Sync progress migrated to the instance data directory');
            }
        } catch (error) {
            this.adapter.log.warn(`Could not migrate sync progress: ${error.message}`);
        }
    }

    /**
     * Copies the working database into the ioBroker file storage
     *
     * @param {{ onlyIfMissing?: boolean }} [opts] options
     * @param {boolean} [opts.onlyIfMissing] do not overwrite a file that is already in the storage
     */
    async pushToStorage(opts = {}) {
        if (!this.persistent) {
            return;
        }
        for (const name of [this.dbName, ...this.extraNames]) {
            try {
                const local = path.join(this.dataDir, name);
                if (name !== this.dbName && !fs.existsSync(local)) {
                    continue; // a further language not loaded yet
                }
                if (opts.onlyIfMissing && (await this.adapter.fileExistsAsync(this.mount, name))) {
                    continue;
                }
                const buffer = await fs.promises.readFile(local);
                await this.adapter.writeFileAsync(this.mount, name, buffer);
                this.adapter.log.info(
                    `Database${name === this.dbName ? '' : ` ${name}`} saved to ioBroker file storage (${Math.round(buffer.length / 1024 / 1024)}MB)`,
                );
            } catch (error) {
                this.adapter.log.error(`Could not save database to ioBroker file storage: ${error.message}`);
            }
        }
    }

    /**
     * Restores a working copy from the storage
     *
     * @param {string} [name] file name, the database of the source by default
     * @returns {Promise<boolean>} true on success
     */
    async pullFromStorage(name = this.dbName) {
        try {
            if (!(await this.adapter.fileExistsAsync(this.mount, name))) {
                return false;
            }
            const { file } = await this.adapter.readFileAsync(this.mount, name);
            const buffer = Buffer.isBuffer(file) ? file : Buffer.from(file);
            const parsed = JSON.parse(buffer.toString('utf8'));
            if (!parsed || !Array.isArray(parsed.movies)) {
                this.adapter.log.error('Database in ioBroker file storage is invalid, ignoring it');
                return false;
            }
            atomicWrite(path.join(this.dataDir, name), buffer);
            return true;
        } catch (error) {
            this.adapter.log.error(`Could not read database from ioBroker file storage: ${error.message}`);
            return false;
        }
    }

    /**
     * Removes the copies from the file storage (when keeping it is switched off)
     */
    async removeFromStorage() {
        for (const name of [this.dbName, ...this.extraNames]) {
            try {
                if (await this.adapter.fileExistsAsync(this.mount, name)) {
                    await this.adapter.delFileAsync(this.mount, name);
                }
            } catch (error) {
                this.adapter.log.warn(`Could not remove database from ioBroker file storage: ${error.message}`);
            }
        }
    }
}

/**
 * The state that counts the movies of one database
 *
 * @param {string} source poiskkino or tmdb
 * @returns {string} state id, e.g. sync.totalMoviesTmdb
 */
function movieCountState(source) {
    return source === 'tmdb' ? 'sync.totalMoviesTmdb' : 'sync.totalMoviesPoiskkino';
}

module.exports = DbStore;
module.exports.movieCountState = movieCountState;
module.exports.DB_NAME = DB_NAME;
module.exports.LEGACY_TMDB_NAME = LEGACY_TMDB_NAME;
