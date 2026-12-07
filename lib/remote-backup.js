'use strict';

/**
 * Backup of the data of the instance (movie databases, history, household, Lampa sync, digest) to
 * an external server over SFTP, and the way back.
 *
 * The data lives on the ioBroker host. A copy on another machine (a NAS, a root server) survives
 * the loss of that host. The copy is made with the SFTP protocol itself — no mount, no `sudo`, no
 * shell command: the adapter opens an SSH connection, writes the files and closes it again.
 *
 * One backup is one directory on the server, e.g. `movieswipe-auto-2026-12-07T03-00-00`, with each
 * data file gzip-compressed (`movies-poiskkino.json.gz` …) and a `manifest.json` with the names,
 * sizes and SHA-256 sums of the original files. The databases are large (100 MB and more), so the
 * files are streamed and never held in memory as a whole.
 *
 * What is guaranteed:
 * - the local data is never touched by a copy, a failed copy is reported and nothing else happens;
 * - a backup appears under its final name only when it is complete (uploaded into `<name>.part`,
 *   every file checked for its size, the manifest written last, then renamed);
 * - old backups are only deleted when asked for, and only the automatic backups of this adapter;
 * - a restore checks every file against the manifest before anything in the data directory changes.
 *
 * This file holds the logic and works against a small session interface, so it is tested with an
 * in-memory SFTP server. The real connection is in `sftp-ssh2.js`. Ported from ioBroker.fingerprint.
 */

/*
 * Shapes used in this file (plain objects):
 *
 * - settings of the copy: `enabled`, `host`, `port` (22 when empty), `username`, `password`,
 *   `directory` (e.g. `/backups/movieswipe`), `hostKey` (`SHA256:…` or hex, empty = not
 *   verified), `keep` (automatic backups kept on the server, 0 = keep all);
 * - session: one open SFTP connection with `makeDirectories(dir)`, `createWriteStream(path)`,
 *   `createReadStream(path)`, `writeFile(path, data)`, `readFile(path)` (Buffer), `size(path)`,
 *   `rename(from, to)`, `list(dir)` ([{name, isDir}]), `remove(path)`, `removeDirectory(path)`,
 *   `close()`;
 * - connector: `connect({host, port, username, password, hostKey, onHostKey})` → session;
 *   `onHostKey` hears the fingerprint of the server (`SHA256:…`);
 * - timers: the adapter's `start(callback, ms)` / `stop(handle)`, so a pending timeout ends with
 *   the adapter.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

/** Default SSH port. */
const DEFAULT_PORT = 22;

/** The whole copy (connect, upload, check, tidy) must not take longer than this. */
const REMOTE_COPY_TIMEOUT_MS = 60 * 60_000;

/** Listing and the connection test must not take longer than this. */
const REMOTE_SHORT_TIMEOUT_MS = 60_000;

/** Name of the automatic backups: `movieswipe-auto-2026-12-07T03-00-00`. */
const AUTO_PREFIX = 'movieswipe-auto-';

/** Name of the backups made by hand: `movieswipe-backup-2026-12-07T03-00-00`. */
const MANUAL_PREFIX = 'movieswipe-backup-';

/** Ending of a backup directory while it is being uploaded. */
const PARTIAL_SUFFIX = '.part';

/** File in each backup directory with the list of the files. */
const MANIFEST = 'manifest.json';

/** Version of the manifest format. */
const FORMAT = 1;

/** A backup directory of this adapter (without `.part`). */
const BACKUP_NAME = /^movieswipe-(auto|backup)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/;

/** A data file that may be saved and restored: a plain `.json` name in the data directory. */
const DATA_FILE = /^[A-Za-z0-9._-]+\.json$/;

/**
 * Name of a backup directory on the server, with the local time of the ioBroker host in the name.
 *
 * @param {'auto'|'manual'} kind automatic or made by hand
 * @param {Date} [date] time of the backup
 * @returns {string} e.g. `movieswipe-auto-2026-12-07T03-00-00`
 */
function remoteBackupName(kind, date = new Date()) {
    const two = n => String(n).padStart(2, '0');
    const stamp = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}-${two(date.getMinutes())}-${two(date.getSeconds())}`;
    return `${kind === 'auto' ? AUTO_PREFIX : MANUAL_PREFIX}${stamp}`;
}

/**
 * @param {string} name directory name
 * @returns {boolean} true for a finished backup of this adapter
 */
function isRemoteBackupName(name) {
    return BACKUP_NAME.test(String(name ?? ''));
}

/**
 * Backups newest first: by the time stamp, automatic and by hand mixed.
 *
 * @param {string[]} names backup directory names
 * @returns {string[]} sorted copy
 */
function sortNewestFirst(names) {
    const stamp = name => name.replace(AUTO_PREFIX, '').replace(MANUAL_PREFIX, '');
    return [...names].sort((a, b) => (stamp(a) < stamp(b) ? 1 : stamp(a) > stamp(b) ? -1 : 0));
}

/**
 * Whether a file of the data directory belongs into a backup: the data files (`*.json`), not the
 * leftovers of an upload (`*.before-upload.json`), not the old database copy of versions up to 1.1.3
 * (`movies-poiskkino.backup.json`, only read once for the migration), not temporary files.
 *
 * @param {string} name file name
 * @returns {boolean} true when it is saved
 */
function isDataFile(name) {
    return (
        DATA_FILE.test(name) &&
        !name.endsWith('.before-upload.json') &&
        !name.endsWith('.backup.json') &&
        !/\.\d+\.tmp/.test(name)
    );
}

/**
 * The data files of the instance, sorted.
 *
 * @param {string} dataDir data directory of the instance
 * @returns {string[]} file names
 */
function localDataFiles(dataDir) {
    let entries;
    try {
        entries = fs.readdirSync(dataDir, { withFileTypes: true });
    } catch {
        return [];
    }
    return entries
        .filter(entry => entry.isFile() && isDataFile(entry.name))
        .map(entry => entry.name)
        .sort();
}

/**
 * Normalizes the target directory: forward slashes, no trailing slash, no `.` or empty segments.
 *
 * @param {string|undefined} directory directory as typed by the user
 * @returns {string|null} the directory, `/` or a path; null when it holds a `..` segment
 */
function normalizeRemoteDirectory(directory) {
    const text = String(directory ?? '')
        .trim()
        .replace(/\\/g, '/');
    const absolute = text.startsWith('/');
    const parts = [];
    for (const part of text.split('/')) {
        if (part === '' || part === '.') {
            continue;
        }
        if (part === '..') {
            return null;
        }
        parts.push(part);
    }
    const joined = parts.join('/');
    return absolute ? `/${joined}` : joined;
}

/**
 * A path below the target directory.
 *
 * @param {string} directory normalized directory
 * @param {...string} names names below it
 * @returns {string} the path
 */
function joinRemote(directory, ...names) {
    const tail = names.join('/');
    return directory === '/' ? `/${tail}` : directory ? `${directory}/${tail}` : tail;
}

/**
 * Names what is wrong with the settings, so the operator sees it before a copy fails.
 *
 * @param {object} settings instance settings of the copy
 * @returns {string[]} one text per problem, empty when the copy can be tried
 */
function remoteSettingsProblems(settings) {
    const problems = [];
    if (!String(settings.host ?? '').trim()) {
        problems.push('the host is missing');
    }
    if (!String(settings.username ?? '').trim()) {
        problems.push('the user name is missing');
    }
    if (!settings.password) {
        problems.push('the password is missing');
    }
    const port = settings.port === undefined || settings.port === 0 ? DEFAULT_PORT : Number(settings.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        problems.push('the port must be between 1 and 65535');
    }
    if (normalizeRemoteDirectory(settings.directory) === null) {
        problems.push('the directory must not contain ".."');
    }
    return problems;
}

/**
 * Writes a hex digest the way OpenSSH and the Synology show it: `SHA256:` and base64 without padding.
 *
 * @param {string} hexHash SHA-256 digest as hex
 * @returns {string} `SHA256:…`
 */
function hexToFingerprint(hexHash) {
    return `SHA256:${Buffer.from(hexHash, 'hex').toString('base64').replace(/=+$/, '')}`;
}

/**
 * Checks the fingerprint of a server against the one the operator entered.
 *
 * @param {string} expected `SHA256:…` (base64, as `ssh-keygen -l` and the Synology show it) or the
 *     hex digest, with or without colons. Empty = nothing to compare.
 * @param {string} hexHash SHA-256 of the host key as a hex digest, as ssh2 delivers it
 * @returns {boolean} true when they are the same key
 */
function hostKeyMatches(expected, hexHash) {
    const wanted = String(expected ?? '').trim();
    if (!wanted) {
        return true;
    }
    const hex = hexHash.toLowerCase();
    const asHex = wanted.replace(/^sha256:/i, '').replace(/:/g, '');
    if (/^[0-9a-f]{64}$/i.test(asHex)) {
        return asHex.toLowerCase() === hex;
    }
    return wanted.replace(/^sha256:/i, '').replace(/=+$/, '') === hexToFingerprint(hex).replace(/^SHA256:/, '');
}

/**
 * Fails a promise that takes too long (a server that accepts the connection and then says nothing).
 *
 * @param {object} timers the adapter's timers
 * @param {Promise<T>} work the work
 * @param {number} ms time limit
 * @param {string} what name for the message
 * @param {() => void} onTimeout called when the time is up
 * @returns {Promise<T>} the result of the work
 * @template T
 */
async function withTimeout(timers, work, ms, what, onTimeout) {
    let timer;
    const limit = new Promise((_resolve, reject) => {
        timer = timers.start(() => {
            onTimeout();
            reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`));
        }, ms);
    });
    try {
        return await Promise.race([work, limit]);
    } finally {
        timers.stop(timer);
    }
}

/**
 * Picks the automatic backups that exceed the number to keep (the oldest ones).
 *
 * Only directories with the name of an automatic backup qualify: backups made by hand and every
 * other entry in the directory are never touched. `keep` 0 (or less) keeps everything.
 *
 * @param {string[]} names directory names in the target directory
 * @param {number} keep automatic backups to keep
 * @returns {string[]} the names to delete
 */
function selectRemoteCopiesToPrune(names, keep) {
    if (!Number.isFinite(keep) || keep <= 0) {
        return [];
    }
    const automatic = names.filter(name => name.startsWith(AUTO_PREFIX) && isRemoteBackupName(name));
    return sortNewestFirst(automatic).slice(Math.floor(keep));
}

/**
 * Picks the leftovers of interrupted uploads of this adapter (`movieswipe-auto-….part`,
 * `movieswipe-backup-….part`). Every other entry in the directory is left alone.
 *
 * @param {string[]} names directory names in the target directory
 * @param {string} [current] the upload that runs now
 * @returns {string[]} the names to delete
 */
function selectStalePartials(names, current) {
    return names.filter(
        name =>
            name !== current &&
            name.endsWith(PARTIAL_SUFFIX) &&
            isRemoteBackupName(name.slice(0, -PARTIAL_SUFFIX.length)),
    );
}

/**
 * Connection data for the connector, from checked settings.
 *
 * @param {object} settings checked settings
 * @param {(fingerprint: string) => void} onHostKey hears the fingerprint of the server
 * @returns {object} connection data
 */
function connectionOf(settings, onHostKey) {
    return {
        host: String(settings.host).trim(),
        port: settings.port ? Number(settings.port) : DEFAULT_PORT,
        username: String(settings.username).trim(),
        password: String(settings.password),
        hostKey: String(settings.hostKey ?? '').trim(),
        onHostKey,
    };
}

/**
 * A pass-through stream that counts the bytes and builds their SHA-256.
 *
 * @returns {Transform & {bytes: number, digest: () => string}} the stream
 */
function meter() {
    const hash = createHash('sha256');
    const stream = new Transform({
        transform(chunk, _encoding, done) {
            stream.bytes += chunk.length;
            hash.update(chunk);
            done(null, chunk);
        },
    });
    stream.bytes = 0;
    stream.digest = () => hash.digest('hex');
    return stream;
}

/**
 * Removes a directory on the server with everything in it (only below backup directories of this
 * adapter, see the callers).
 *
 * @param {object} session open session
 * @param {string} directory path of the directory
 */
async function removeTree(session, directory) {
    for (const entry of await session.list(directory)) {
        const inner = `${directory}/${entry.name}`;
        if (entry.isDir) {
            await removeTree(session, inner);
        } else {
            await session.remove(inner);
        }
    }
    await session.removeDirectory(directory);
}

/**
 * Uploads one data file gzip-compressed and checks the size on the server.
 *
 * @param {object} session open session
 * @param {string} localFile path of the file in the data directory
 * @param {string} remoteFile path on the server (ends with `.gz`)
 * @returns {Promise<{size: number, sha256: string, stored: number}>} what was uploaded
 */
async function uploadFile(session, localFile, remoteFile) {
    const original = meter();
    const compressed = meter();
    await pipeline(
        fs.createReadStream(localFile),
        original,
        zlib.createGzip({ level: 6 }),
        compressed,
        session.createWriteStream(remoteFile),
    );
    const written = await session.size(remoteFile);
    if (written !== compressed.bytes) {
        throw new Error(
            `the upload of ${path.basename(localFile)} is incomplete (${written} of ${compressed.bytes} bytes)`,
        );
    }
    return { size: original.bytes, sha256: original.digest(), stored: compressed.bytes };
}

/**
 * Copies the data files of the instance to the server, as one new backup directory.
 *
 * @param {(connection: object) => Promise<object>} connect opens the SFTP connection
 * @param {object} settings instance settings of the copy
 * @param {{dataDir: string, kind: 'auto'|'manual', date?: Date, version?: string}} backup what to copy
 * @param {{info: (msg: string) => void, warn: (msg: string) => void}} log logger
 * @param {object} timers the adapter's timers
 * @param {number} [limitMs] longest time for the whole copy
 * @returns {Promise<{ok: boolean, message: string, name?: string, remoteDirectory?: string, files: number,
 *     bytes: number, deleted: string[], partialsRemoved: string[]}>} the result; it never throws
 */
async function copyBackupToRemote(connect, settings, backup, log, timers, limitMs = REMOTE_COPY_TIMEOUT_MS) {
    const empty = { files: 0, bytes: 0, deleted: [], partialsRemoved: [] };
    const problems = remoteSettingsProblems(settings);
    if (problems.length > 0) {
        return { ok: false, message: `settings incomplete: ${problems.join(', ')}`, ...empty };
    }
    const files = localDataFiles(backup.dataDir);
    if (files.length === 0) {
        return { ok: false, message: 'there are no data files to copy', ...empty };
    }
    const directory = normalizeRemoteDirectory(settings.directory) ?? '';
    const name = remoteBackupName(backup.kind, backup.date);
    const partialName = `${name}${PARTIAL_SUFFIX}`;
    const partial = joinRemote(directory, partialName);
    const target = joinRemote(directory, name);
    let session;
    let expired = false;
    const deleted = [];
    const partialsRemoved = [];
    let bytes = 0;
    try {
        const work = (async () => {
            const opened = await connect(
                connectionOf(settings, fingerprint => {
                    if (!String(settings.hostKey ?? '').trim()) {
                        log.warn(
                            `The host key of the external server is not verified. To trust only this server, enter its fingerprint in the settings: ${fingerprint}`,
                        );
                    }
                }),
            );
            session = opened;
            // the time ran out while connecting: close at once instead of uploading after the failure was reported
            if (expired) {
                opened.close();
                return;
            }
            await opened.makeDirectories(partial);
            try {
                const manifest = {
                    format: FORMAT,
                    adapter: 'movieswipe',
                    version: backup.version || '',
                    created: (backup.date || new Date()).toISOString(),
                    files: [],
                };
                for (const file of files) {
                    const local = path.join(backup.dataDir, file);
                    if (!fs.existsSync(local)) {
                        continue; // removed meanwhile (a temporary file of a sync)
                    }
                    const uploaded = await uploadFile(opened, local, `${partial}/${file}.gz`);
                    bytes += uploaded.stored;
                    manifest.files.push({ name: file, ...uploaded });
                }
                await opened.writeFile(`${partial}/${MANIFEST}`, Buffer.from(JSON.stringify(manifest, null, 2)));
                await opened.rename(partial, target);
            } catch (error) {
                // remove the half backup while the connection still works; when it does not, the next copy does it
                if (!expired) {
                    await removeTree(opened, partial).catch(() => undefined);
                }
                throw error;
            }
            const names = (await opened.list(directory || '.')).filter(e => e.isDir).map(e => e.name);
            for (const stale of selectStalePartials(names, partialName)) {
                try {
                    await removeTree(opened, joinRemote(directory, stale));
                    partialsRemoved.push(stale);
                } catch (error) {
                    log.warn(`Cannot delete the interrupted upload ${stale} on the external server: ${error.message}`);
                }
            }
            if (backup.kind === 'auto') {
                for (const old of selectRemoteCopiesToPrune(names, Number(settings.keep ?? 0))) {
                    try {
                        await removeTree(opened, joinRemote(directory, old));
                        deleted.push(old);
                    } catch (error) {
                        log.warn(`Cannot delete the old backup ${old} on the external server: ${error.message}`);
                    }
                }
            }
        })();
        await withTimeout(timers, work, limitMs, 'The copy to the external server', () => {
            expired = true;
            if (session) {
                session.close();
            }
        });
        return {
            ok: true,
            message: `copied ${files.length} file(s) to ${name}`,
            name,
            remoteDirectory: target,
            files: files.length,
            bytes,
            deleted,
            partialsRemoved,
        };
    } catch (error) {
        return { ok: false, message: error.message, files: 0, bytes, deleted, partialsRemoved };
    } finally {
        if (session) {
            session.close();
        }
    }
}

/**
 * Opens a session, runs `work` on it within a time limit and always closes it again.
 *
 * @param {(connection: object) => Promise<object>} connect opens the SFTP connection
 * @param {object} settings checked settings of the copy
 * @param {object} timers the adapter's timers
 * @param {number} limitMs longest time
 * @param {string} what name for the timeout message
 * @param {(session: object, directory: string) => Promise<T>} work the work on the open session
 * @returns {Promise<T>} the result of the work; throws on failure
 * @template T
 */
async function withSession(connect, settings, timers, limitMs, what, work) {
    const directory = normalizeRemoteDirectory(settings.directory) ?? '';
    let session;
    let expired = false;
    try {
        const run = (async () => {
            const opened = await connect(connectionOf(settings, () => undefined));
            session = opened;
            if (expired) {
                opened.close();
                return undefined;
            }
            return work(opened, directory);
        })();
        return await withTimeout(timers, run, limitMs, what, () => {
            expired = true;
            if (session) {
                session.close();
            }
        });
    } finally {
        if (session) {
            session.close();
        }
    }
}

/**
 * Lists the finished backups of this adapter on the server, newest first. Only directories with
 * the name of a backup of this adapter are returned (no `.part` leftovers, no foreign entries).
 *
 * @param {(connection: object) => Promise<object>} connect opens the SFTP connection
 * @param {object} settings instance settings of the copy
 * @param {object} timers the adapter's timers
 * @param {number} [limitMs] longest time
 * @returns {Promise<{ok: boolean, message: string, names: string[]}>} the result; it never throws
 */
async function listRemoteBackups(connect, settings, timers, limitMs = REMOTE_SHORT_TIMEOUT_MS) {
    const problems = remoteSettingsProblems(settings);
    if (problems.length > 0) {
        return { ok: false, message: `settings incomplete: ${problems.join(', ')}`, names: [] };
    }
    try {
        const entries = await withSession(
            connect,
            settings,
            timers,
            limitMs,
            'Listing the backups on the external server',
            async (session, directory) => {
                try {
                    return await session.list(directory || '.');
                } catch {
                    return []; // the directory does not exist yet: no backup
                }
            },
        );
        const backups = sortNewestFirst(
            (entries || []).filter(e => e.isDir && isRemoteBackupName(e.name)).map(e => e.name),
        );
        return { ok: true, message: `${backups.length} backup(s) on the server`, names: backups };
    } catch (error) {
        return { ok: false, message: error.message, names: [] };
    }
}

/**
 * Checks a manifest read from the server.
 *
 * @param {{adapter?: string, format?: number, files?: object[]}} m parsed manifest
 * @returns {{name: string, size: number, sha256: string}[]} the files; throws when it is not usable
 */
function filesOfManifest(m) {
    if (!m || m.adapter !== 'movieswipe' || !Array.isArray(m.files)) {
        throw new Error('the backup has no valid manifest');
    }
    if (Number(m.format) > FORMAT) {
        throw new Error('the backup was made by a newer version of the adapter');
    }
    const files = m.files.filter(
        f => f && isDataFile(String(f.name)) && Number.isFinite(f.size) && /^[0-9a-f]{64}$/.test(String(f.sha256)),
    );
    if (files.length === 0 || files.length !== m.files.length) {
        throw new Error('the manifest of the backup lists invalid files');
    }
    return files;
}

/**
 * Downloads one backup of this adapter into a staging directory and checks every file against the
 * manifest. The data directory itself is not touched.
 *
 * @param {(connection: object) => Promise<object>} connect opens the SFTP connection
 * @param {object} settings instance settings of the copy
 * @param {string} name backup directory on the server (must be a backup name of this adapter)
 * @param {string} stagingDir empty local directory for the downloaded files
 * @param {object} timers the adapter's timers
 * @param {number} [limitMs] longest time
 * @returns {Promise<{ok: boolean, message: string, files?: string[], created?: string}>} the result; it never throws
 */
async function fetchRemoteBackup(connect, settings, name, stagingDir, timers, limitMs = REMOTE_COPY_TIMEOUT_MS) {
    if (!isRemoteBackupName(name)) {
        return { ok: false, message: 'choose a backup of this adapter from the list' };
    }
    const problems = remoteSettingsProblems(settings);
    if (problems.length > 0) {
        return { ok: false, message: `settings incomplete: ${problems.join(', ')}` };
    }
    try {
        fs.mkdirSync(stagingDir, { recursive: true });
        const result = await withSession(
            connect,
            settings,
            timers,
            limitMs,
            'The download from the external server',
            async (session, directory) => {
                const base = joinRemote(directory, name);
                let manifest;
                try {
                    manifest = JSON.parse(String(await session.readFile(`${base}/${MANIFEST}`)));
                } catch (error) {
                    throw new Error(`cannot read the manifest of ${name}: ${error.message}`);
                }
                const files = filesOfManifest(manifest);
                for (const file of files) {
                    const check = meter();
                    await pipeline(
                        session.createReadStream(`${base}/${file.name}.gz`),
                        zlib.createGunzip(),
                        check,
                        fs.createWriteStream(path.join(stagingDir, file.name)),
                    );
                    if (check.bytes !== file.size || check.digest() !== file.sha256) {
                        throw new Error(`${file.name} does not match the manifest (damaged on the server?)`);
                    }
                }
                return { files: files.map(f => f.name), created: String(manifest.created || '') };
            },
        );
        if (!result) {
            return { ok: false, message: 'the server sent no data' };
        }
        return { ok: true, message: `downloaded ${result.files.length} file(s) of ${name}`, ...result };
    } catch (error) {
        return { ok: false, message: error.message };
    }
}

/**
 * The settings for the connection test of the admin page, from the values of the form.
 *
 * The form may hold unsaved values. An empty password field means "the saved one" — but only for
 * the saved server, user and port: otherwise any script could send this message with its own host
 * and receive the stored password at the login (the password is protected for a reason).
 *
 * @param {Record<string, unknown>} form values of the form (`native` of the instance as the admin sends it)
 * @param {object} saved the saved instance settings
 * @returns {object} settings for the test
 */
function settingsForConnectionTest(form, saved) {
    const text = value => (typeof value === 'string' ? value : undefined);
    const host = text(form.remoteHost) ?? saved.host ?? '';
    const username = text(form.remoteUser) ?? saved.username ?? '';
    const port = Number(form.remotePort ?? saved.port) || DEFAULT_PORT;
    const sameServer =
        host.trim() === String(saved.host ?? '').trim() &&
        username.trim() === String(saved.username ?? '').trim() &&
        port === (Number(saved.port) || DEFAULT_PORT);
    return {
        enabled: true,
        host,
        port,
        username,
        password: text(form.remotePassword) || (sameServer ? saved.password : undefined),
        directory: text(form.remoteDirectory) ?? saved.directory,
        hostKey: text(form.remoteHostKey) ?? saved.hostKey,
    };
}

/**
 * Tries the connection without writing a backup: connects, makes sure the directory exists and
 * writes and deletes a small test file, so a wrong password or a directory without permission
 * shows up now and not at the first backup.
 *
 * @param {(connection: object) => Promise<object>} connect opens the SFTP connection
 * @param {object} settings instance settings of the copy
 * @param {object} timers the adapter's timers
 * @param {number} [limitMs] longest time for the test
 * @returns {Promise<{ok: boolean, message: string, fingerprint?: string}>} the result; it never throws
 */
async function testRemoteConnection(connect, settings, timers, limitMs = REMOTE_SHORT_TIMEOUT_MS) {
    const problems = remoteSettingsProblems(settings);
    if (problems.length > 0) {
        return { ok: false, message: `settings incomplete: ${problems.join(', ')}` };
    }
    const directory = normalizeRemoteDirectory(settings.directory) ?? '';
    let session;
    let expired = false;
    let fingerprint;
    try {
        const work = (async () => {
            const opened = await connect(
                connectionOf(settings, found => {
                    fingerprint = found;
                }),
            );
            session = opened;
            if (expired) {
                opened.close();
                return;
            }
            if (directory) {
                await opened.makeDirectories(directory);
            }
            const probe = joinRemote(directory, '.movieswipe-connection-test');
            await opened.writeFile(probe, Buffer.from('ok'));
            await opened.remove(probe);
        })();
        await withTimeout(timers, work, limitMs, 'The connection test', () => {
            expired = true;
            if (session) {
                session.close();
            }
        });
        return { ok: true, message: 'connected, the directory is writable', fingerprint };
    } catch (error) {
        return { ok: false, message: error.message, fingerprint };
    } finally {
        if (session) {
            session.close();
        }
    }
}

/**
 * A readable label for a backup in the selection of the admin page: `2026-12-07 03:00 (automatic)`.
 *
 * @param {string} name backup directory name
 * @returns {string} label
 */
function backupLabel(name) {
    const auto = name.startsWith(AUTO_PREFIX);
    const stamp = name.replace(AUTO_PREFIX, '').replace(MANUAL_PREFIX, '');
    const [day, time] = stamp.split('T');
    return `${day} ${time.slice(0, 5).replace('-', ':')} (${auto ? 'automatic' : 'by hand'})`;
}

module.exports = {
    AUTO_PREFIX,
    MANUAL_PREFIX,
    MANIFEST,
    REMOTE_COPY_TIMEOUT_MS,
    remoteBackupName,
    isRemoteBackupName,
    isDataFile,
    localDataFiles,
    normalizeRemoteDirectory,
    remoteSettingsProblems,
    hexToFingerprint,
    hostKeyMatches,
    selectRemoteCopiesToPrune,
    selectStalePartials,
    copyBackupToRemote,
    settingsForConnectionTest,
    testRemoteConnection,
    listRemoteBackups,
    fetchRemoteBackup,
    backupLabel,
};
