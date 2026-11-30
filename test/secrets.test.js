'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const { migrateSecrets, needsMigration, AES } = require('../lib/secrets');

/*
 * encrypt/decrypt as js-controller 7.2.3 does them (@iobroker/js-controller-common-db, lib/common/tools.js):
 * a system secret of 48 hex digits uses AES-192-CBC with the prefix, any other secret a plain XOR.
 */
function encrypt(secret, value) {
    if (/^[0-9a-f]{48}$/i.test(secret)) {
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-192-cbc', Buffer.from(secret, 'hex'), iv);
        return `${AES}${iv.toString('hex')}:${cipher.update(value, 'utf8', 'hex')}${cipher.final('hex')}`;
    }
    return xor(secret, value);
}
function xor(secret, value) {
    let out = '';
    for (let i = 0; i < value.length; i++) {
        out += String.fromCharCode(secret[i % secret.length].charCodeAt(0) ^ value.charCodeAt(i));
    }
    return out;
}
function decrypt(secret, value) {
    if (value.startsWith(AES) && /^[0-9a-f]{48}$/i.test(secret)) {
        const [iv, data] = value.slice(AES.length).split(':');
        const decipher = crypto.createDecipheriv('aes-192-cbc', Buffer.from(secret, 'hex'), Buffer.from(iv, 'hex'));
        return decipher.update(data, 'hex', 'utf8') + decipher.final('utf8');
    }
    return xor(secret, value);
}

/** An adapter whose config went through decrypt as js-controller does before the start */
function adapterWith(secret, native) {
    const obj = { native: { ...native } };
    const writes = [];
    return {
        namespace: 'movieswipe.0',
        config: Object.fromEntries(
            Object.entries(native).map(([k, v]) => [
                k,
                ['dbToken', 'lampaSyncKey'].includes(k) && v ? decrypt(secret, v) : v,
            ]),
        ),
        log: { info() {}, warn() {}, debug() {} },
        encrypt: value => encrypt(secret, value),
        getForeignObjectAsync: async () => obj,
        extendForeignObjectAsync: async (id, part) => {
            writes.push(part);
            Object.assign(obj.native, part.native);
        },
        obj,
        writes,
    };
}

const MODERN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4';
const LEGACY = 'Zgfr56gFe87jJOM';

describe('secrets stored as plain text up to 1.6.0', () => {
    for (const [kind, secret] of [
        ['modern', MODERN],
        ['legacy', LEGACY],
    ]) {
        it(`${kind} system secret: encrypts both once, the next start keeps them`, async () => {
            const adapter = adapterWith(secret, {
                dbToken: 'backup-token-1234567890',
                lampaSyncKey: 'family-key-42',
                port: 3000,
            });
            assert.notStrictEqual(adapter.config.lampaSyncKey, 'family-key-42'); // what the damage looks like
            assert.strictEqual(await migrateSecrets(adapter), true);
            assert.strictEqual(adapter.config.dbToken, 'backup-token-1234567890');
            assert.strictEqual(adapter.config.lampaSyncKey, 'family-key-42');
            assert.strictEqual(decrypt(secret, adapter.obj.native.dbToken), 'backup-token-1234567890');
            assert.strictEqual(decrypt(secret, adapter.obj.native.lampaSyncKey), 'family-key-42');
            assert.deepStrictEqual(Object.keys(adapter.writes[0].native).sort(), ['dbToken', 'lampaSyncKey']);
            // second start: the values come encrypted, nothing to do
            const again = adapterWith(secret, adapter.obj.native);
            assert.strictEqual(again.config.lampaSyncKey, 'family-key-42');
            assert.strictEqual(await migrateSecrets(again), false);
            assert.strictEqual(again.writes.length, 0);
        });
    }

    it('a value the admin encrypted and empty values stay as they are', async () => {
        const adapter = adapterWith(MODERN, { dbToken: encrypt(MODERN, 'from-admin'), lampaSyncKey: '' });
        assert.strictEqual(await migrateSecrets(adapter), false);
        assert.strictEqual(adapter.config.dbToken, 'from-admin');
    });

    it('legacy secret: a clean decrypted value is not touched', () => {
        assert.strictEqual(needsMigration('clean', encrypt(LEGACY, 'clean'), false), false);
        assert.strictEqual(needsMigration('\u0001x', 'plain', false), true);
        assert.strictEqual(needsMigration('x', 'plain', true), true);
        assert.strictEqual(needsMigration('x', `${AES}00:11`, true), false);
    });

    it('a failing object read keeps the adapter running', async () => {
        const adapter = adapterWith(MODERN, { dbToken: 'plain' });
        adapter.getForeignObjectAsync = async () => {
            throw new Error('no db');
        };
        assert.strictEqual(await migrateSecrets(adapter), false);
    });
});
