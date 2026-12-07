'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite, atomicCopy, readMoviesFile } = require('../lib/fs-utils');
const SyncManager = require('../lib/sync-manager');
const DbStore = require('../lib/db-store');

const log = { debug() {}, info() {}, warn() {}, error() {} };

describe('fs-utils', () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-'));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('atomicWrite writes the file and leaves no temp file behind', () => {
        const file = path.join(dir, 'db.json');
        atomicWrite(file, '{"movies":[]}');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"movies":[]}');
        assert.deepStrictEqual(fs.readdirSync(dir), ['db.json']);
    });

    it('atomicCopy copies the file', () => {
        const src = path.join(dir, 'a.json');
        const dst = path.join(dir, 'b.json');
        fs.writeFileSync(src, 'x');
        atomicCopy(src, dst);
        assert.strictEqual(fs.readFileSync(dst, 'utf8'), 'x');
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['a.json', 'b.json']);
    });

    it('readMoviesFile rejects missing, broken and malformed files', () => {
        const file = path.join(dir, 'db.json');
        assert.strictEqual(readMoviesFile(file), null);
        fs.writeFileSync(file, '{"movies":[');
        assert.strictEqual(readMoviesFile(file), null);
        fs.writeFileSync(file, '{"foo":1}');
        assert.strictEqual(readMoviesFile(file), null);
        fs.writeFileSync(file, '{"movies":[{"id":1}]}');
        assert.strictEqual(readMoviesFile(file).movies.length, 1);
    });
});

describe('SyncManager', () => {
    let dir;
    let manager;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-'));
        manager = new SyncManager({ log }, { dataDir: dir });
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('msUntilTime is always within the next 24 hours', () => {
        const ms = manager.msUntilTime('03:00');
        assert.ok(ms > 0 && ms <= 24 * 60 * 60 * 1000);
    });

    it('getKeyString handles strings and objects', () => {
        assert.strictEqual(manager.getKeyString(' abc '.trim()), 'abc');
        assert.strictEqual(manager.getKeyString({ key: ' abc ' }), 'abc');
        assert.strictEqual(manager.getKeyString(null), '');
    });

    it('findAvailableApiKey takes the first row whose key has requests left today', () => {
        const keys = [{ key: 'one' }, { key: 'two' }, { key: 'one' }];
        // nothing counted yet: the first row
        assert.strictEqual(manager.findAvailableApiKey(keys, 200).index, 0);
        const today = new Date().toISOString().split('T')[0];
        const write = stats =>
            fs.writeFileSync(path.join(dir, '.sync-progress.json'), JSON.stringify({ keyStats: stats }));
        // key one used up today: its rows are skipped
        write({ [manager.hashApiKey('one')]: { requestsToday: 200, lastRequestDate: today } });
        assert.strictEqual(manager.findAvailableApiKey(keys, 200).index, 1);
        assert.strictEqual(manager.findAvailableApiKey(keys, 250).index, 0);
        // both used up: none
        write({
            [manager.hashApiKey('one')]: { requestsToday: 200, lastRequestDate: today },
            [manager.hashApiKey('two')]: { requestsToday: 230, lastRequestDate: today },
        });
        assert.strictEqual(manager.findAvailableApiKey(keys, 200), null);
        // a count of yesterday does not count
        write({ [manager.hashApiKey('one')]: { requestsToday: 200, lastRequestDate: '2000-01-01' } });
        assert.strictEqual(manager.requestsToday('one'), 0);
        assert.strictEqual(manager.findAvailableApiKey(keys, 200).index, 0);
        // the hash is the one of the sync script
        const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'poiskkino-sync.cjs'), 'utf8');
        assert.ok(script.includes("createHash('md5').update(apiKey).digest('hex').substring(0, 8)"));
        assert.ok(script.includes("new Date().toISOString().split('T')[0]"));
        assert.ok(SyncManager.nextDay() > new Date());
    });
});

describe('DbStore', () => {
    let dir;
    let files;
    let adapter;
    let legacy;

    const movies = n => JSON.stringify({ movies: Array.from({ length: n }, (_, i) => ({ id: i + 1 })) });

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-'));
        files = {};
        legacy = path.join(dir, 'legacy.backup.json');
        adapter = {
            namespace: 'movieswipe.0',
            config: {},
            log,
            async setObjectNotExistsAsync() {},
            async fileExistsAsync(mount, name) {
                return `${mount}/${name}` in files;
            },
            async writeFileAsync(mount, name, data) {
                files[`${mount}/${name}`] = Buffer.from(data);
            },
            async readFileAsync(mount, name) {
                return { file: files[`${mount}/${name}`] };
            },
            async delFileAsync(mount, name) {
                delete files[`${mount}/${name}`];
            },
            async readDirAsync(mount) {
                return Object.keys(files)
                    .filter(k => k.startsWith(`${mount}/`))
                    .map(k => ({ file: k.slice(mount.length + 1), isDir: false }));
            },
        };
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const make = () => new DbStore(adapter, path.join(dir, 'data'), legacy, path.join(dir, 'progress.json'));

    it('first start: an empty database, stored in the ioBroker file storage (the package carries none)', async () => {
        const store = make();
        await store.init();
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(store.dbFile, 'utf8')).movies, []);
        assert.ok('movieswipe.0.storage/movies-poiskkino.json' in files);
    });

    it('migrates the legacy backup instead of starting empty', async () => {
        fs.writeFileSync(legacy, movies(5));
        const store = make();
        await store.init();
        assert.strictEqual(JSON.parse(fs.readFileSync(store.dbFile, 'utf8')).movies.length, 5);
        assert.ok(!fs.existsSync(legacy), 'the old copy is removed once the database is stored');
    });

    it('removes the old copy only when the database is also in the file storage', async () => {
        const store = make();
        fs.mkdirSync(store.dataDir, { recursive: true });
        fs.writeFileSync(store.dbFile, movies(3));
        fs.writeFileSync(legacy, movies(5));
        adapter.config.preserveDatabase = false;
        await store.init();
        assert.ok(fs.existsSync(legacy), 'kept without a stored copy');
        adapter.config.preserveDatabase = true;
        await make().init();
        assert.ok(!fs.existsSync(legacy));
    });

    it('restores from the file storage when the working copy is missing or corrupt', async () => {
        files['movieswipe.0.storage/movies-poiskkino.json'] = Buffer.from(movies(7));
        const store = make();
        fs.mkdirSync(store.dataDir, { recursive: true });
        fs.writeFileSync(store.dbFile, '{"movies":[');
        await store.init();
        assert.strictEqual(JSON.parse(fs.readFileSync(store.dbFile, 'utf8')).movies.length, 7);
    });

    it('keeps a valid working copy (e.g. a deliberately smaller upload) over the storage', async () => {
        files['movieswipe.0.storage/movies-poiskkino.json'] = Buffer.from(movies(9));
        const store = make();
        fs.mkdirSync(store.dataDir, { recursive: true });
        fs.writeFileSync(store.dbFile, movies(3));
        await store.init();
        assert.strictEqual(JSON.parse(fs.readFileSync(store.dbFile, 'utf8')).movies.length, 3);
    });

    it('removes the stored copy when preservation is disabled', async () => {
        adapter.config.preserveDatabase = false;
        files['movieswipe.0.storage/movies-poiskkino.json'] = Buffer.from(movies(9));
        const store = make();
        await store.init();
        assert.deepStrictEqual(Object.keys(files), []);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(store.dbFile, 'utf8')).movies, []);
    });

    it('TMDB: a database per language, the beta file migrated, others kept unless deletion is chosen', async () => {
        const tmdb = lang =>
            new DbStore(adapter, path.join(dir, 'data'), legacy, path.join(dir, 'progress.json'), 'tmdb', lang);
        // the single file of the betas, German, in the file storage only
        files['movieswipe.0.storage/movies-tmdb.json'] = Buffer.from(
            JSON.stringify({ source: 'tmdb', language: 'de-DE', movies: [{ id: 'tmdb-1' }] }),
        );
        const ru = tmdb('ru-RU');
        await ru.init();
        assert.strictEqual(path.basename(ru.dbFile), 'movies-tmdb-ru-RU.json');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(ru.dbFile, 'utf8')).movies, []);
        assert.deepStrictEqual(Object.keys(files).sort(), [
            'movieswipe.0.storage/movies-tmdb-de-DE.json',
            'movieswipe.0.storage/movies-tmdb-ru-RU.json',
        ]);
        // German again: its database comes back from the storage
        const de = tmdb('de-DE');
        await de.init();
        assert.strictEqual(JSON.parse(fs.readFileSync(de.dbFile, 'utf8')).movies.length, 1);
        assert.ok(fs.existsSync(ru.dbFile));
        // with deletion chosen, the Russian one goes, here and in the storage
        adapter.config.tmdbDeleteOnLanguageChange = true;
        await tmdb('de-DE').init();
        assert.ok(!fs.existsSync(ru.dbFile));
        assert.deepStrictEqual(Object.keys(files), ['movieswipe.0.storage/movies-tmdb-de-DE.json']);
    });

    it('TMDB: further languages are kept, stored and restored with the main one', async () => {
        adapter.config.tmdbDeleteOnLanguageChange = true;
        const make2 = () =>
            new DbStore(adapter, path.join(dir, 'data'), legacy, path.join(dir, 'p.json'), 'tmdb', 'de-DE', [
                'ru-RU',
                'de-DE',
            ]);
        const store = make2();
        assert.deepStrictEqual(store.extraLanguages, ['ru-RU']);
        await store.init();
        const ru = store.fileOf('ru-RU');
        assert.strictEqual(path.basename(ru), 'movies-tmdb-ru-RU.json');
        assert.strictEqual(store.fileOf('fr-FR'), null);
        fs.writeFileSync(ru, JSON.stringify({ language: 'ru-RU', movies: [{ id: 'tmdb-1' }] }));
        await store.pushToStorage();
        assert.ok('movieswipe.0.storage/movies-tmdb-ru-RU.json' in files);
        // deleting other languages keeps the further ones; a lost working copy comes back from the storage
        fs.rmSync(ru);
        await make2().init();
        assert.strictEqual(JSON.parse(fs.readFileSync(ru, 'utf8')).movies.length, 1);
        assert.ok('movieswipe.0.storage/movies-tmdb-ru-RU.json' in files);
    });
});
