'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { atomicWrite, atomicCopy, readMoviesFile } = require('./fs-utils');

const DB_NAME = 'movies-poiskkino.json';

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
     * @param dataDir data directory of the instance (working copy, progress, cooldowns)
     * @param seedFile database shipped with the package (used at the first start only)
     * @param legacyBackupFile old backup in iobroker-data (migration from versions <= 1.1.3)
     * @param legacyProgressFile old progress file next to the script
     */
    constructor(adapter, dataDir, seedFile, legacyBackupFile, legacyProgressFile) {
        this.adapter = adapter;
        this.dataDir = dataDir;
        this.dbFile = path.join(dataDir, DB_NAME);
        this.seedFile = seedFile;
        this.legacyBackupFile = legacyBackupFile;
        this.legacyProgressFile = legacyProgressFile;
        this.mount = `${adapter.namespace}.storage`;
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
     * Prepares the working copy: the file storage, an old backup or the seed of the package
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

        if (!this.persistent) {
            this.adapter.log.debug('Database preservation is disabled');
            await this.removeFromStorage();
            this.ensureLocalFromSeed();
            return;
        }

        // the working copy wins when it is valid
        if (readMoviesFile(this.dbFile)) {
            await this.pushToStorage({ onlyIfMissing: true });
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
        if (readMoviesFile(this.legacyBackupFile)) {
            atomicCopy(this.legacyBackupFile, this.dbFile);
            this.adapter.log.info(`Database migrated from ${this.legacyBackupFile}`);
            await this.pushToStorage();
            return;
        }

        // 3) the database of the package
        this.ensureLocalFromSeed();
        await this.pushToStorage();
    }

    /**
     * Copies the seed of the package as working copy when there is none
     */
    ensureLocalFromSeed() {
        if (readMoviesFile(this.dbFile)) {
            return;
        }
        if (readMoviesFile(this.seedFile)) {
            atomicCopy(this.seedFile, this.dbFile);
            this.adapter.log.info('Initial database copied from the adapter package');
        } else {
            this.adapter.log.warn('No database available (seed file missing or invalid)');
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
        try {
            if (opts.onlyIfMissing && (await this.adapter.fileExistsAsync(this.mount, DB_NAME))) {
                return;
            }
            const buffer = await fs.promises.readFile(this.dbFile);
            await this.adapter.writeFileAsync(this.mount, DB_NAME, buffer);
            this.adapter.log.info(
                `Database saved to ioBroker file storage (${Math.round(buffer.length / 1024 / 1024)}MB)`,
            );
        } catch (error) {
            this.adapter.log.error(`Could not save database to ioBroker file storage: ${error.message}`);
        }
    }

    /** Restores the working copy from the storage; true on success */
    async pullFromStorage() {
        try {
            if (!(await this.adapter.fileExistsAsync(this.mount, DB_NAME))) {
                return false;
            }
            const { file } = await this.adapter.readFileAsync(this.mount, DB_NAME);
            const buffer = Buffer.isBuffer(file) ? file : Buffer.from(file);
            const parsed = JSON.parse(buffer.toString('utf8'));
            if (!parsed || !Array.isArray(parsed.movies)) {
                this.adapter.log.error('Database in ioBroker file storage is invalid, ignoring it');
                return false;
            }
            atomicWrite(this.dbFile, buffer);
            return true;
        } catch (error) {
            this.adapter.log.error(`Could not read database from ioBroker file storage: ${error.message}`);
            return false;
        }
    }

    /**
     * Removes the copy from the file storage (when keeping it is switched off)
     */
    async removeFromStorage() {
        try {
            if (await this.adapter.fileExistsAsync(this.mount, DB_NAME)) {
                await this.adapter.delFileAsync(this.mount, DB_NAME);
            }
        } catch (error) {
            this.adapter.log.warn(`Could not remove database from ioBroker file storage: ${error.message}`);
        }
    }
}

module.exports = DbStore;
module.exports.DB_NAME = DB_NAME;
