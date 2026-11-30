'use strict';

const fs = require('node:fs');

/**
 * Atomic write: into a temporary file first, then rename.
 * An interrupted write never leaves a damaged target file.
 */
function atomicWrite(target, data) {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, target);
    } catch (error) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            // no temporary file: nothing to remove
        }
        throw error;
    }
}

/**
 * Atomic copy of a file
 */
function atomicCopy(src, target) {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
        fs.copyFileSync(src, tmp);
        fs.renameSync(tmp, target);
    } catch (error) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            // no temporary file: nothing to remove
        }
        throw error;
    }
}

/**
 * Reads the movie database: the parsed object, or null
 * when the file is missing, does not parse or has no movies array.
 */
function readMoviesFile(file) {
    try {
        const json = JSON.parse(fs.readFileSync(file, 'utf8'));
        return json && Array.isArray(json.movies) ? json : null;
    } catch {
        return null;
    }
}

module.exports = { atomicWrite, atomicCopy, readMoviesFile };
