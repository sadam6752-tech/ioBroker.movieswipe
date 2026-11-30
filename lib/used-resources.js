'use strict';

/**
 * The used resources registry of js-controller 8 (doc/used-resources.md): the host lists the ports an instance
 * occupies, so the admin can show a free one. The adapter declares `declareUsedResources: true` because it opens a
 * second port (HTTPS) next to `native.port`; it registers both after they are open. js-controller 7 has no registry,
 * every call is guarded and an error never stops the adapter.
 */

/**
 * @param {ioBroker.Adapter} adapter adapter instance
 * @returns {unknown} the adapter when the controller has the registry, else null
 */
function registryOf(adapter) {
    try {
        return adapter &&
            typeof adapter.supportsFeature === 'function' &&
            adapter.supportsFeature('CONTROLLER_USED_RESOURCES')
            ? adapter
            : null;
    } catch {
        return null;
    }
}

/**
 * @param {number} port port
 * @param {string} [bind] address the server listens on
 * @returns {{ port: number, bind?: string }} payload
 */
function tcpPayload(port, bind) {
    return bind ? { port, bind } : { port };
}

/**
 * Asks whether another running instance holds the port; a hint, not a permission
 *
 * @param {ioBroker.Adapter} adapter adapter instance
 * @param {number} port port
 * @param {string} [bind] address
 * @param {string} [what] name of the server for the log
 * @returns {Promise<string[]>} instances that hold it
 */
async function checkTcpPort(adapter, port, bind, what = 'Web server') {
    const reg = registryOf(adapter);
    if (!reg || !(port > 0)) {
        return [];
    }
    try {
        const held = await reg.checkUsedResource('tcpPort', tcpPayload(port, bind));
        const instances = [
            ...new Set((held || []).map(/** @param {{ instance: string }} e entry of the registry */ e => e.instance)),
        ];
        if (instances.length) {
            reg.log.warn(`${what}: TCP port ${port} is already used by ${instances.join(', ')}`);
        }
        return instances;
    } catch (e) {
        reg.log.debug(`Used resources: check of TCP port ${port} failed: ${e.message}`);
        return [];
    }
}

/**
 * Registers a port the adapter opened
 *
 * @param {ioBroker.Adapter} adapter adapter instance
 * @param {number} port port
 * @param {string} [bind] address the server listens on
 * @returns {Promise<boolean>} true when registered
 */
async function registerTcpPort(adapter, port, bind) {
    const reg = registryOf(adapter);
    if (!reg || !(port > 0)) {
        return false;
    }
    try {
        await reg.registerUsedResource('tcpPort', tcpPayload(port, bind));
        return true;
    } catch (e) {
        reg.log.debug(`Used resources: TCP port ${port} not registered: ${e.message}`);
        return false;
    }
}

module.exports = { checkTcpPort, registerTcpPort };
