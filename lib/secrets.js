'use strict';

/**
 * One-time migration of secrets that older versions stored as plain text.
 *
 * Up to 1.6.0 `dbToken` (since 1.1.3) and `lampaSyncKey` (since 1.3.0) were not listed in `encryptedNative`. Now
 * they are, and js-controller runs every listed value through `decrypt()` before the adapter starts: a plain text
 * value reaches `this.config` damaged (XOR garbage). The raw value in the instance object is still the plain text,
 * so the adapter reads it from there, encrypts it and writes it back once; js-controller then restarts the instance.
 */

/** Settings that are stored encrypted (io-package.json encryptedNative) */
const SECRETS = ['dbToken', 'lampaSyncKey'];
/** Prefix of a value encrypted with a modern system secret (48 hex digits) */
const AES = '$/aes-192-cbc:';

/**
 * @param {unknown} value value
 * @returns {boolean} true when it contains control characters (a plain text value run through decrypt)
 */
function isBroken(value) {
    // eslint-disable-next-line no-control-regex -- control characters are what a damaged value contains
    return typeof value === 'string' && /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Decides whether the stored value is plain text that has to be encrypted
 *
 * @param {unknown} configValue value the adapter got (after decrypt)
 * @param {unknown} rawValue value in the instance object
 * @param {boolean} modernSecret true when the system secret has 48 hex digits (encrypted values carry the prefix)
 * @returns {boolean} true when it has to be migrated
 */
function needsMigration(configValue, rawValue, modernSecret) {
    if (typeof rawValue !== 'string' || rawValue === '' || rawValue.startsWith(AES)) {
        return false;
    }
    if (modernSecret) {
        // exact: an encrypted value would carry the prefix
        return true;
    }
    // legacy secret: an encrypted value has no prefix either, decide by the result of decrypt
    if (isBroken(rawValue)) {
        return false;
    }
    return isBroken(configValue);
}

/**
 * Encrypts the secrets that are still stored as plain text
 *
 * @param {any} adapter adapter instance
 * @returns {Promise<boolean>} true when the instance object was written (js-controller restarts the instance)
 */
async function migrateSecrets(adapter) {
    const id = `system.adapter.${adapter.namespace}`;
    try {
        const obj = await adapter.getForeignObjectAsync(id);
        if (!obj || !obj.native) {
            return false;
        }
        const modernSecret = String(adapter.encrypt('probe')).startsWith(AES);
        /** @type {Record<string, string>} */
        const update = {};
        for (const attr of SECRETS) {
            const raw = obj.native[attr];
            if (needsMigration(adapter.config[attr], raw, modernSecret)) {
                adapter.config[attr] = raw; // use the plain text for this run
                update[attr] = adapter.encrypt(raw);
            }
        }
        const names = Object.keys(update);
        if (!names.length) {
            return false;
        }
        await adapter.extendForeignObjectAsync(id, { native: update });
        adapter.log.info(
            `${names.join(' and ')} now stored encrypted (one-time migration). The adapter restarts once.`,
        );
        return true;
    } catch (e) {
        adapter.log.warn(`Could not encrypt the stored secrets: ${e.message}`);
        return false;
    }
}

module.exports = { SECRETS, AES, needsMigration, migrateSecrets, isBroken };
