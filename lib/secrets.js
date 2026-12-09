'use strict';

/**
 * One-time migration of secrets that older versions stored as plain text.
 *
 * Up to 1.6.0 `dbToken` (since 1.1.3) and `lampaSyncKey` (since 1.3.0) were not listed in `encryptedNative`. Now
 * they are, and js-controller runs every listed value through `decrypt()` before the adapter starts: a plain text
 * value reaches `this.config` damaged (XOR garbage). The raw value in the instance object is still the plain text,
 * so the adapter reads it from there, encrypts it and writes it back once; js-controller then restarts the instance.
 *
 * The PoiskKino keys are a column of a table (`apiKeys[].key`). js-controller 7 cannot decrypt a column of a table
 * (a path like `apiKeys.key` in `encryptedNative` needs js-controller 8), so the table encrypts the column itself
 * (`encryptedAttributes` in jsonConfig): the admin stores it XOR-encrypted with the system secret, and the adapter
 * decrypts it here on every start. Keys stored as plain text up to 1.13.2 are encrypted the same way once.
 */

/** Settings that are stored encrypted (io-package.json encryptedNative) */
const SECRETS = ['dbToken', 'lampaSyncKey'];
/** Prefix of a value encrypted with a modern system secret (48 hex digits) */
const AES = '$/aes-192-cbc:';
/** Table columns that the admin encrypts itself (jsonConfig `encryptedAttributes`) */
const TABLE_SECRETS = [{ table: 'apiKeys', column: 'key' }];
/** Secret the admin uses when system.config has none */
const DEFAULT_SECRET = 'Zgfr56gFe87jJOM';

/**
 * The encryption of a table column in the admin (jsonConfig ConfigTable): XOR with the system secret, both ways
 *
 * @param {string} secret system secret
 * @param {string} value value
 * @returns {string} encrypted or decrypted value
 */
function xorSecret(secret, value) {
    let result = '';
    for (let i = 0; i < value.length; i++) {
        result += String.fromCharCode(secret[i % secret.length].charCodeAt(0) ^ value.charCodeAt(i));
    }
    return result;
}

/**
 * @param {string} value value
 * @returns {boolean} true when every character is printable ASCII (a key as it is typed)
 */
function isPrintable(value) {
    return /^[ -~]+$/.test(value);
}

/**
 * Decides whether a value of an encrypted table column is still plain text
 *
 * @param {unknown} rawValue value in the instance object
 * @param {string} secret system secret
 * @returns {boolean} true when it is plain text (its XOR decryption is not printable)
 */
function tableValueIsPlain(rawValue, secret) {
    return (
        typeof rawValue === 'string' &&
        rawValue !== '' &&
        isPrintable(rawValue) &&
        !isPrintable(xorSecret(secret, rawValue))
    );
}

/**
 * Decrypts the encrypted table columns into `adapter.config` and encrypts plain values in the stored rows
 *
 * @param {ioBroker.Adapter} adapter adapter instance
 * @param {Record<string, unknown>} native native of the instance object as stored
 * @param {string} secret system secret
 * @returns {Record<string, unknown[]>} tables to write back (only those with plain values)
 */
function prepareTableSecrets(adapter, native, secret) {
    const update = {};
    for (const { table, column } of TABLE_SECRETS) {
        const stored = Array.isArray(native[table]) ? native[table] : [];
        const plainRows = stored.map(row => {
            if (!row || typeof row !== 'object' || typeof row[column] !== 'string' || !row[column]) {
                return row;
            }
            const raw = row[column];
            return { ...row, [column]: tableValueIsPlain(raw, secret) ? raw : xorSecret(secret, raw) };
        });
        if (stored.some(row => row && typeof row === 'object' && tableValueIsPlain(row[column], secret))) {
            update[table] = plainRows.map(row =>
                row && typeof row === 'object' && typeof row[column] === 'string' && row[column]
                    ? { ...row, [column]: xorSecret(secret, row[column]) }
                    : row,
            );
        }
        if (stored.length) {
            adapter.config[table] = plainRows;
        }
    }
    return update;
}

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
 * @param {ioBroker.Adapter} adapter adapter instance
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
        const system = await adapter.getForeignObjectAsync('system.config');
        const secret = (system && system.native && system.native.secret) || DEFAULT_SECRET;
        const update = prepareTableSecrets(adapter, obj.native, secret);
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

module.exports = { SECRETS, AES, needsMigration, migrateSecrets, isBroken, xorSecret, tableValueIsPlain };
