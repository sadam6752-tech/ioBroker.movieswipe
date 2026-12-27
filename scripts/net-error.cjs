'use strict';

/** waits before the next attempts after a lost connection: 5 s, 15 s, 30 s */
const RETRY_DELAYS = [5000, 15000, 30000];

/**
 * Whether an error is a temporary failure of the connection or the server, worth another attempt. fetch names a
 * connection that breaks while the answer is loading only "terminated"; the reason is in error.cause
 *
 * @param {Error & { cause?: { code?: string, message?: string } }} error error of a request
 * @returns {boolean} true when another attempt makes sense
 */
function isNetworkError(error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
        return true;
    }
    const message = String(error.message || '');
    // an answer of the server: only its own failures (5xx) are temporary
    const status = /^(?:HTTP|TMDB answered) (\d{3})\b/.exec(message);
    if (status) {
        return status[1].startsWith('5');
    }
    const cause = error.cause ? `${error.cause.code || ''} ${error.cause.message || ''}` : '';
    return /\bterminated\b|fetch failed|network|socket|other side closed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR/i.test(
        `${message}\n${cause}`,
    );
}

module.exports = { RETRY_DELAYS, isNetworkError };
