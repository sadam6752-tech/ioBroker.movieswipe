'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const { migrateSecrets, needsMigration, AES, tableValueAction } = require('../lib/secrets');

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
                ['dbToken', 'lampaSyncKey'].includes(k) && v
                    ? decrypt(secret, v)
                    : k === 'apiKeys' && Array.isArray(v)
                      ? // encryptedNative path apiKeys.key: js-controller decrypts the string column of every row
                        v.map(row =>
                            row && typeof row.key === 'string' ? { ...row, key: decrypt(secret, row.key) } : { ...row },
                        )
                      : v,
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

describe('PoiskKino keys (encryptedNative path apiKeys.key)', () => {
    const KEY1 = 'ABCD1EF-2GH3IJK-4LMN5OP-6QRS7TU';
    const KEY2 = 'ZXY9WVU-8TSR7QP-6ONM5LK-4JIH3GF';
    const rows = (...keys) => keys.map((key, i) => ({ key, yearStart: 2000 + i, minVotes: 1000 }));

    for (const [kind, secret] of [
        ['modern', MODERN],
        ['legacy', LEGACY],
    ]) {
        it(`${kind} system secret: plain keys (up to 1.13.2) are encrypted once`, async () => {
            const adapter = adapterWith(secret, { apiKeys: rows(KEY1, KEY2) });
            assert.notStrictEqual(adapter.config.apiKeys[0].key, KEY1); // what the damage looks like
            assert.strictEqual(await migrateSecrets(adapter), true);
            assert.deepStrictEqual(
                adapter.config.apiKeys.map(r => r.key),
                [KEY1, KEY2],
            );
            const stored = adapter.obj.native.apiKeys;
            assert.deepStrictEqual(
                stored.map(r => decrypt(secret, r.key)),
                [KEY1, KEY2],
            );
            assert.strictEqual(stored[0].key.startsWith(AES), kind === 'modern');
            assert.strictEqual(stored[0].yearStart, 2000); // the other columns stay
            // next start: decrypted by js-controller, nothing written
            const again = adapterWith(secret, adapter.obj.native);
            assert.strictEqual(await migrateSecrets(again), false);
            assert.deepStrictEqual(
                again.config.apiKeys.map(r => r.key),
                [KEY1, KEY2],
            );
            assert.strictEqual(again.writes.length, 0);
        });
    }

    it('modern secret: keys of the 1.13.3 table (XOR) are stored again with AES; a mix keeps the AES row', async () => {
        const aes = encrypt(MODERN, KEY2);
        const adapter = adapterWith(MODERN, {
            apiKeys: [{ key: xor(MODERN, KEY1) }, { key: aes }, { key: KEY2 }, { key: '' }, {}],
        });
        assert.deepStrictEqual(adapter.config.apiKeys[0].key, KEY1); // legacy decryption reads the XOR value
        assert.strictEqual(await migrateSecrets(adapter), true);
        assert.deepStrictEqual(
            adapter.config.apiKeys.map(r => r.key),
            [KEY1, KEY2, KEY2, '', undefined],
        );
        const stored = adapter.obj.native.apiKeys.map(r => r.key);
        assert.ok(stored[0].startsWith(AES) && stored[2].startsWith(AES));
        assert.strictEqual(stored[1], aes);
        assert.deepStrictEqual(stored.slice(3), ['', undefined]);
        assert.deepStrictEqual(
            stored.slice(0, 3).map(k => decrypt(MODERN, k)),
            [KEY1, KEY2, KEY2],
        );
    });

    it('legacy secret: keys of the 1.13.3 table are already what js-controller stores', async () => {
        const adapter = adapterWith(LEGACY, { apiKeys: [{ key: xor(LEGACY, KEY1) }] });
        assert.strictEqual(await migrateSecrets(adapter), false);
        assert.strictEqual(adapter.config.apiKeys[0].key, KEY1);
    });

    it('no table or an empty table writes nothing', async () => {
        assert.strictEqual(await migrateSecrets(adapterWith(MODERN, { apiKeys: [] })), false);
        assert.strictEqual(await migrateSecrets(adapterWith(MODERN, {})), false);
    });

    it('decides per value', () => {
        for (const secret of [MODERN, LEGACY]) {
            assert.strictEqual(tableValueAction(xor(secret, KEY1), KEY1, secret === MODERN), 'plain');
        }
        assert.strictEqual(tableValueAction(KEY1, xor(MODERN, KEY1), true), 'reencrypt');
        assert.strictEqual(tableValueAction(KEY1, xor(LEGACY, KEY1), false), 'keep');
        assert.strictEqual(tableValueAction(KEY1, encrypt(MODERN, KEY1), true), 'keep');
        assert.strictEqual(tableValueAction('', '', true), 'keep');
        assert.strictEqual(tableValueAction(undefined, undefined, true), 'keep');
    });
});
