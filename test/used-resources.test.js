'use strict';

const assert = require('node:assert');
const io = require('../io-package.json');
const { checkTcpPort, registerTcpPort } = require('../lib/used-resources');

function fake(feature = true, held = []) {
    const calls = [];
    const logs = [];
    return {
        calls,
        logs,
        log: { warn: m => logs.push(m), debug() {} },
        supportsFeature: name => feature && name === 'CONTROLLER_USED_RESOURCES',
        checkUsedResource: async (type, payload) => {
            calls.push(['check', type, payload]);
            return held;
        },
        registerUsedResource: async (type, payload) => {
            calls.push(['register', type, payload]);
            if (!(payload.port > 0)) {
                throw new Error('refused');
            }
        },
    };
}

describe('used resources registry (js-controller 8)', () => {
    it('io-package declares that the adapter registers its ports itself', () => {
        assert.strictEqual(io.common.declareUsedResources, true);
    });

    it('registers a port with the address the server listens on', async () => {
        const a = fake();
        assert.strictEqual(await registerTcpPort(a, 3443, '192.168.1.15'), true);
        assert.deepStrictEqual(a.calls, [['register', 'tcpPort', { port: 3443, bind: '192.168.1.15' }]]);
    });

    it('warns with the instance that holds the port', async () => {
        const a = fake(true, [{ instance: 'system.adapter.web.0' }, { instance: 'system.adapter.web.0' }]);
        assert.deepStrictEqual(await checkTcpPort(a, 3000, undefined, 'Web server'), ['system.adapter.web.0']);
        assert.match(a.logs[0], /Web server: TCP port 3000 is already used by system\.adapter\.web\.0/);
    });

    it('does nothing on js-controller 7 or without a port, and never throws', async () => {
        const old = fake(false);
        assert.strictEqual(await registerTcpPort(old, 3000), false);
        assert.deepStrictEqual(await checkTcpPort(old, 3000), []);
        assert.strictEqual(old.calls.length, 0);
        const a = fake();
        assert.strictEqual(await registerTcpPort(a, 0), false);
        a.registerUsedResource = async () => {
            throw new Error('Timeout exceeded');
        };
        assert.strictEqual(await registerTcpPort(a, 3000), false);
    });
});
