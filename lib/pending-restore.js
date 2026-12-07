'use strict';

/**
 * A restore from the external server in two steps.
 *
 * 1. While the adapter runs, the backup is downloaded and checked into `<dataDir>/.restore-pending/`;
 *    `restore.json` is written there last, so only a complete download counts.
 * 2. The adapter restarts. At the start, before anything reads or writes the data files, the files
 *    are moved into the data directory. A file that is replaced is kept as `<name>.before-restore`
 *    (no `.json` ending: nothing loads it, and the next backup does not take it along).
 *
 * The running adapter writes its files (history, household, Lampa sync) also when it stops, so the
 * files cannot be swapped while it runs.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isDataFile } = require('./remote-backup');

/** Staging directory below the data directory. */
const PENDING_DIR = '.restore-pending';

/** Marker of a complete download. */
const MARKER = 'restore.json';

/**
 * @param {string} dataDir data directory of the instance
 * @returns {string} the staging directory
 */
function pendingDir(dataDir) {
    return path.join(dataDir, PENDING_DIR);
}

/**
 * Empties the staging directory (an old, unfinished download).
 *
 * @param {string} dataDir data directory of the instance
 * @returns {string} the empty staging directory
 */
function preparePending(dataDir) {
    const dir = pendingDir(dataDir);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/**
 * Marks the download as complete.
 *
 * @param {string} dataDir data directory of the instance
 * @param {{name: string, files: string[], created?: string}} info the backup
 */
function markPending(dataDir, info) {
    fs.writeFileSync(path.join(pendingDir(dataDir), MARKER), JSON.stringify(info));
}

/**
 * Moves a complete download into the data directory. An incomplete one is removed.
 *
 * @param {string} dataDir data directory of the instance
 * @returns {{name: string, files: string[]} | null} what was restored, null when nothing was pending
 */
function applyPendingRestore(dataDir) {
    const dir = pendingDir(dataDir);
    if (!fs.existsSync(dir)) {
        return null;
    }
    let info = null;
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
        if (parsed && typeof parsed.name === 'string' && Array.isArray(parsed.files)) {
            info = parsed;
        }
    } catch {
        // no marker: the download did not finish
    }
    const restored = [];
    try {
        if (info) {
            for (const name of info.files) {
                const staged = path.join(dir, name);
                if (!isDataFile(name) || !fs.existsSync(staged)) {
                    continue;
                }
                const target = path.join(dataDir, name);
                if (fs.existsSync(target)) {
                    fs.rmSync(`${target}.before-restore`, { force: true });
                    fs.renameSync(target, `${target}.before-restore`);
                }
                fs.renameSync(staged, target);
                restored.push(name);
            }
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    return info ? { name: info.name, files: restored } : null;
}

module.exports = { PENDING_DIR, pendingDir, preparePending, markPending, applyPendingRestore };
