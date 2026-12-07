'use strict';

/**
 * Backup of the data files on an external server over SFTP: the pure helpers, the copy, listing,
 * pruning and restore against a small SFTP server inside the test (ssh2 server side, in memory),
 * and the swap of a downloaded backup at the start.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {
    AUTO_PREFIX,
    remoteBackupName,
    isRemoteBackupName,
    isDataFile,
    localDataFiles,
    normalizeRemoteDirectory,
    remoteSettingsProblems,
    hostKeyMatches,
    selectRemoteCopiesToPrune,
    selectStalePartials,
    settingsForConnectionTest,
    backupLabel,
    copyBackupToRemote,
    listRemoteBackups,
    fetchRemoteBackup,
    testRemoteConnection,
} = require('../lib/remote-backup');
const { connectSsh2 } = require('../lib/sftp-ssh2');
const { autoBackupDelay, MIN_DELAY_MS } = require('../lib/backup-schedule');
const { preparePending, markPending, applyPendingRestore, pendingDir } = require('../lib/pending-restore');
const { startServer } = require('./helpers/sftp-server');

// the tests use the timers of Node.js; the adapter hands in its own
const timers = {
    start: (callback, ms) => globalThis.setTimeout(callback, ms),
    stop: handle => globalThis.clearTimeout(handle),
};
const quiet = { info: () => undefined, warn: () => undefined };

/**
 * @returns {string} a new empty directory
 */
function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'movieswipe-backup-'));
}

describe('remote-backup => helpers', () => {
    it('names a backup by its kind and UTC time', () => {
        const date = new Date('2026-12-07T03:04:05.678Z');
        assert.equal(remoteBackupName('auto', date), 'movieswipe-auto-2026-12-07T03-04-05');
        assert.equal(remoteBackupName('manual', date), 'movieswipe-backup-2026-12-07T03-04-05');
        assert.ok(isRemoteBackupName('movieswipe-auto-2026-12-07T03-04-05'));
        assert.ok(!isRemoteBackupName('movieswipe-auto-2026-12-07T03-04-05.part'));
        assert.ok(!isRemoteBackupName('other-2026-12-07T03-04-05'));
        assert.equal(backupLabel('movieswipe-auto-2026-12-07T03-04-05'), '2026-12-07 03:04 UTC (automatic)');
        assert.equal(backupLabel('movieswipe-backup-2026-12-07T03-04-05'), '2026-12-07 03:04 UTC (by hand)');
    });

    it('saves the data files and leaves leftovers and temporary files out', () => {
        assert.ok(isDataFile('movies-poiskkino.json'));
        assert.ok(isDataFile('.sync-progress.json'));
        assert.ok(isDataFile('movies-tmdb-en.json'));
        assert.ok(!isDataFile('movies-poiskkino.before-upload.json'));
        assert.ok(!isDataFile('movies-poiskkino.backup.json'));
        assert.ok(!isDataFile('movies-poiskkino.json.1234.tmp'));
        assert.ok(!isDataFile('movies-poiskkino.json.before-restore'));
        assert.ok(!isDataFile('../etc/passwd.json'));
        assert.ok(!isDataFile('sub/dir.json'));

        const dir = tempDir();
        fs.writeFileSync(path.join(dir, 'household.json'), '{}');
        fs.writeFileSync(path.join(dir, 'movies-poiskkino.json'), '{"movies":[]}');
        fs.writeFileSync(path.join(dir, 'movies-poiskkino.before-upload.json'), '{}');
        fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
        fs.mkdirSync(path.join(dir, 'folder.json'));
        assert.deepEqual(localDataFiles(dir), ['household.json', 'movies-poiskkino.json']);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('checks the settings and the directory', () => {
        assert.equal(normalizeRemoteDirectory(' /backups//movieswipe/ '), '/backups/movieswipe');
        assert.equal(normalizeRemoteDirectory('backups\\movieswipe'), 'backups/movieswipe');
        assert.equal(normalizeRemoteDirectory('/a/../b'), null);
        assert.deepEqual(remoteSettingsProblems({ host: 'nas', username: 'u', password: 'p', directory: '/x' }), []);
        assert.equal(remoteSettingsProblems({ host: '', username: '', password: '', port: 70000 }).length, 4);
    });

    it('compares the host key as OpenSSH shows it or as hex', () => {
        const hex = 'ab'.repeat(32);
        const b64 = Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
        assert.ok(hostKeyMatches('', hex));
        assert.ok(hostKeyMatches(`SHA256:${b64}`, hex));
        assert.ok(hostKeyMatches(hex.toUpperCase(), hex));
        assert.ok(!hostKeyMatches(`SHA256:${b64}x`, hex));
    });

    it('prunes only automatic backups and only finished ones', () => {
        const names = [
            'movieswipe-auto-2026-12-01T03-00-00',
            'movieswipe-auto-2026-12-03T03-00-00',
            'movieswipe-backup-2026-11-01T10-00-00',
            'movieswipe-auto-2026-12-02T03-00-00',
            'movieswipe-auto-2026-11-30T03-00-00.part',
            'photos',
        ];
        assert.deepEqual(selectRemoteCopiesToPrune(names, 2), ['movieswipe-auto-2026-12-01T03-00-00']);
        assert.deepEqual(selectRemoteCopiesToPrune(names, 0), []);
        assert.deepEqual(selectStalePartials(names), ['movieswipe-auto-2026-11-30T03-00-00.part']);
        assert.deepEqual(selectStalePartials(names, 'movieswipe-auto-2026-11-30T03-00-00.part'), []);
    });

    it('uses the saved password only for the saved server', () => {
        const saved = { host: 'nas', port: 22, username: 'backup', password: 'stored', directory: '/b' };
        assert.equal(settingsForConnectionTest({ remoteHost: 'nas', remoteUser: 'backup' }, saved).password, 'stored');
        assert.equal(settingsForConnectionTest({ remoteHost: 'evil', remoteUser: 'backup' }, saved).password, undefined);
        assert.equal(
            settingsForConnectionTest({ remoteHost: 'evil', remoteUser: 'backup', remotePassword: 'typed' }, saved)
                .password,
            'typed',
        );
    });

    it('plans the automatic backup from the last one', () => {
        const now = Date.UTC(2026, 11, 7);
        assert.equal(autoBackupDelay(0, now - 1000, now), null);
        assert.equal(autoBackupDelay(24, 0, now), MIN_DELAY_MS);
        assert.equal(autoBackupDelay(24, now - 3_600_000, now), 23 * 3_600_000);
        assert.equal(autoBackupDelay(24, now - 48 * 3_600_000, now), MIN_DELAY_MS);
    });
});

describe('remote-backup => against a real SFTP server', function () {
    this.timeout(30000);

    const DIR = '/backups/movieswipe';
    let server;
    let disk;
    let dataDir;
    const settings = (extra = {}) => ({
        enabled: true,
        host: '127.0.0.1',
        port: server.port,
        username: 'backup',
        password: 'secret',
        directory: DIR,
        hostKey: server.fingerprint,
        keep: 0,
        ...extra,
    });
    const big = JSON.stringify({ movies: Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `Movie ${i}` })) });

    beforeEach(async () => {
        disk = { files: new Map(), directories: new Set() };
        server = await startServer(disk);
        dataDir = tempDir();
        fs.writeFileSync(path.join(dataDir, 'movies-poiskkino.json'), big);
        fs.writeFileSync(path.join(dataDir, 'household.json'), '{"members":[]}');
        fs.writeFileSync(path.join(dataDir, '.sync-progress.json'), '{"page":3}');
        fs.writeFileSync(path.join(dataDir, 'movies-poiskkino.before-upload.json'), '{}');
        fs.writeFileSync(path.join(dataDir, 'movies-poiskkino.backup.json'), '{"movies":[]}');
    });

    afterEach(() => {
        server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('tests the connection and reports the fingerprint', async () => {
        const result = await testRemoteConnection(connectSsh2, settings({ hostKey: '' }), timers);
        assert.equal(result.ok, true, result.message);
        assert.equal(result.fingerprint, server.fingerprint);
        assert.ok(disk.directories.has(DIR));
        assert.equal([...disk.files.keys()].length, 0, 'the probe file is removed');
    });

    it('refuses a wrong password and a different server', async () => {
        const wrong = await testRemoteConnection(connectSsh2, settings({ password: 'nope' }), timers);
        assert.equal(wrong.ok, false);
        const other = await testRemoteConnection(connectSsh2, settings({ hostKey: `SHA256:${'A'.repeat(43)}` }), timers);
        assert.equal(other.ok, false);
        assert.match(other.message, /host key/);
    });

    it('copies the data files as one backup directory with a manifest', async () => {
        const date = new Date('2026-12-07T03:00:00Z');
        const result = await copyBackupToRemote(connectSsh2, settings(), { dataDir, kind: 'manual', date }, quiet, timers);
        assert.equal(result.ok, true, result.message);
        assert.equal(result.files, 3);
        const base = `${DIR}/movieswipe-backup-2026-12-07T03-00-00`;
        assert.ok(disk.directories.has(base));
        assert.ok(![...disk.directories].some(d => d.endsWith('.part')), 'no .part directory remains');
        const db = zlib.gunzipSync(disk.files.get(`${base}/movies-poiskkino.json.gz`)).toString('utf8');
        assert.equal(db, big);
        assert.ok(disk.files.get(`${base}/movies-poiskkino.json.gz`).length < big.length / 3, 'compressed');
        assert.ok(!disk.files.has(`${base}/movies-poiskkino.before-upload.json.gz`));
        const manifest = JSON.parse(disk.files.get(`${base}/manifest.json`).toString('utf8'));
        assert.equal(manifest.adapter, 'movieswipe');
        assert.deepEqual(
            manifest.files.map(f => f.name),
            ['.sync-progress.json', 'household.json', 'movies-poiskkino.json'],
        );
    });

    it('keeps the newest automatic backups, removes interrupted uploads, never touches others', async () => {
        disk.directories.add('/backups');
        disk.directories.add(DIR);
        disk.directories.add(`${DIR}/photos`);
        disk.files.set(`${DIR}/photos/cat.jpg`, Buffer.from('cat'));
        disk.directories.add(`${DIR}/movieswipe-auto-2026-11-01T03-00-00.part`);
        disk.files.set(`${DIR}/movieswipe-auto-2026-11-01T03-00-00.part/household.json.gz`, Buffer.from('x'));
        const run = (kind, day) =>
            copyBackupToRemote(
                connectSsh2,
                settings({ keep: 2 }),
                { dataDir, kind, date: new Date(`2026-12-0${day}T03:00:00Z`) },
                quiet,
                timers,
            );
        assert.equal((await run('manual', 1)).ok, true);
        assert.equal((await run('auto', 2)).ok, true);
        assert.equal((await run('auto', 3)).ok, true);
        const last = await run('auto', 4);
        assert.equal(last.ok, true, last.message);
        assert.deepEqual(last.deleted, ['movieswipe-auto-2026-12-02T03-00-00']);

        const listed = await listRemoteBackups(connectSsh2, settings(), timers);
        assert.equal(listed.ok, true, listed.message);
        assert.deepEqual(listed.names, [
            'movieswipe-auto-2026-12-04T03-00-00',
            'movieswipe-auto-2026-12-03T03-00-00',
            'movieswipe-backup-2026-12-01T03-00-00',
        ]);
        assert.ok(disk.files.has(`${DIR}/photos/cat.jpg`), 'foreign files stay');
        assert.ok(!disk.directories.has(`${DIR}/movieswipe-auto-2026-11-01T03-00-00.part`), 'stale upload removed');
        assert.ok(![...disk.files.keys()].some(f => f.startsWith(`${DIR}/${AUTO_PREFIX}2026-12-02`)));
    });

    it('lists nothing when the directory does not exist yet', async () => {
        const listed = await listRemoteBackups(connectSsh2, settings(), timers);
        assert.equal(listed.ok, true, listed.message);
        assert.deepEqual(listed.names, []);
    });

    it('downloads a backup, checks it and swaps the files at the next start', async () => {
        const date = new Date('2026-12-07T03:00:00Z');
        const copied = await copyBackupToRemote(connectSsh2, settings(), { dataDir, kind: 'auto', date }, quiet, timers);
        assert.equal(copied.ok, true, copied.message);

        // the data changes after the backup
        fs.writeFileSync(path.join(dataDir, 'household.json'), '{"members":["new"]}');

        const staging = preparePending(dataDir);
        const fetched = await fetchRemoteBackup(connectSsh2, settings(), copied.name, staging, timers);
        assert.equal(fetched.ok, true, fetched.message);
        assert.equal(fetched.files.length, 3);
        // nothing changed yet
        assert.equal(fs.readFileSync(path.join(dataDir, 'household.json'), 'utf8'), '{"members":["new"]}');

        markPending(dataDir, { name: copied.name, files: fetched.files });
        const restored = applyPendingRestore(dataDir);
        assert.deepEqual(restored.files.sort(), ['.sync-progress.json', 'household.json', 'movies-poiskkino.json']);
        assert.equal(fs.readFileSync(path.join(dataDir, 'household.json'), 'utf8'), '{"members":[]}');
        assert.equal(
            fs.readFileSync(path.join(dataDir, 'household.json.before-restore'), 'utf8'),
            '{"members":["new"]}',
        );
        assert.equal(fs.readFileSync(path.join(dataDir, 'movies-poiskkino.json'), 'utf8'), big);
        assert.ok(!fs.existsSync(pendingDir(dataDir)));
        assert.equal(applyPendingRestore(dataDir), null, 'nothing pending any more');
    });

    it('refuses a damaged backup and a manifest with foreign paths', async () => {
        const copied = await copyBackupToRemote(
            connectSsh2,
            settings(),
            { dataDir, kind: 'manual', date: new Date('2026-12-07T03:00:00Z') },
            quiet,
            timers,
        );
        const base = `${DIR}/${copied.name}`;
        disk.files.set(`${base}/household.json.gz`, zlib.gzipSync('{"members":["tampered"]}'));
        const damaged = await fetchRemoteBackup(connectSsh2, settings(), copied.name, tempDir(), timers);
        assert.equal(damaged.ok, false);
        assert.match(damaged.message, /household\.json does not match/);

        const manifest = JSON.parse(disk.files.get(`${base}/manifest.json`).toString('utf8'));
        manifest.files[0].name = '../../evil.json';
        disk.files.set(`${base}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
        const evil = await fetchRemoteBackup(connectSsh2, settings(), copied.name, tempDir(), timers);
        assert.equal(evil.ok, false);
        assert.match(evil.message, /invalid files/);

        const foreign = await fetchRemoteBackup(connectSsh2, settings(), '../photos', tempDir(), timers);
        assert.equal(foreign.ok, false);
    });

    it('drops an unfinished download at the start', () => {
        const staging = preparePending(dataDir);
        fs.writeFileSync(path.join(staging, 'household.json'), '{"members":["half"]}');
        assert.equal(applyPendingRestore(dataDir), null);
        assert.equal(fs.readFileSync(path.join(dataDir, 'household.json'), 'utf8'), '{"members":[]}');
        assert.ok(!fs.existsSync(pendingDir(dataDir)));
    });
});
