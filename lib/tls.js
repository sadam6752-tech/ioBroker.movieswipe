'use strict';

/**
 * HTTPS for the MovieSwipe web app: a second port that answers over HTTPS with a certificate of the certificate
 * collection of ioBroker (Admin > Settings > Certificates), the same pair the web adapter uses. iOS only keeps a
 * web app with its service worker on a secure origin. The plain HTTP port stays: the Lampa plugin on TVs and
 * players loads from it, and those devices do not trust a self-signed certificate.
 */

/**
 * @typedef {{ https?: boolean, httpsPort?: number, port?: number, certPublic?: string, certPrivate?: string, certChained?: string }} TlsConfig
 * @typedef {(publicName: string, privateName: string, chainedName?: string) => Promise<any>} CertificateLoader
 * @typedef {{ mode: 'off' } | { mode: 'https', port: number, key: string, cert: string, ca?: string } | { mode: 'unavailable', reason: string }} TlsDecision
 */

/** Default HTTPS port */
const HTTPS_PORT = 3443;

/**
 * Decides whether the HTTPS port is opened and loads its certificate
 *
 * @param {TlsConfig} config instance settings
 * @param {CertificateLoader} load reads certificates from the ioBroker collection (adapter.getCertificatesAsync)
 * @returns {Promise<TlsDecision>} decision
 */
async function decideTls(config, load) {
    if (config.https !== true) {
        return { mode: 'off' };
    }
    const port = Number(config.httpsPort) || HTTPS_PORT;
    if (port === (Number(config.port) || 3000)) {
        return { mode: 'unavailable', reason: `the HTTPS port ${port} is the HTTP port; choose another one` };
    }
    const publicName = String(config.certPublic || '').trim();
    const privateName = String(config.certPrivate || '').trim();
    if (!publicName || !privateName) {
        return {
            mode: 'unavailable',
            reason: 'HTTPS is switched on, but no public certificate and private key are chosen in the instance settings',
        };
    }
    try {
        const answer = await load(publicName, privateName, String(config.certChained || '').trim() || undefined);
        const certificates = Array.isArray(answer) ? answer[0] : answer;
        if (!certificates || !certificates.key || !certificates.cert) {
            return {
                mode: 'unavailable',
                reason: `the certificate "${publicName}" / "${privateName}" is not in the certificate collection of ioBroker (Admin > Settings > Certificates)`,
            };
        }
        return {
            mode: 'https',
            port,
            key: certificates.key,
            cert: certificates.cert,
            ca: certificates.ca || undefined,
        };
    } catch (e) {
        return {
            mode: 'unavailable',
            reason: `the certificate could not be loaded: ${/** @type {Error} */ (e).message}`,
        };
    }
}

module.exports = { decideTls, HTTPS_PORT };
