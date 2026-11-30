'use strict';

/**
 * Countries of the movie database as language-neutral codes (ISO 3166-1 alpha-2, plus "other"). The web app shows
 * them in the language of the user. PoiskKino names the countries in Russian, TMDB and the agents in English or any
 * other language, and databases of versions up to 1.6.1 hold the Russian names: all of them map to the same code.
 */

/** The countries the database distinguishes; everything else is "other" */
const COUNTRIES = ['US', 'RU', 'FR', 'GB', 'DE', 'IT', 'ES', 'JP', 'KR', 'IN', 'other'];

/** Spellings → code (compared in lower case) */
const SPELLINGS = {
    US: [
        'us',
        'usa',
        'united states',
        'united states of america',
        'сша',
        'соединенные штаты',
        'vereinigte staaten',
        'estados unidos',
        'états-unis',
        'etats-unis',
        'stati uniti',
        'stany zjednoczone',
        'verenigde staten',
        'сша (usa)',
        '美国',
    ],
    RU: [
        'ru',
        'russia',
        'russian federation',
        'россия',
        'ссср',
        'soviet union',
        'ussr',
        'russland',
        'rússia',
        'rusia',
        'russie',
        'russia (ru)',
        'rosja',
        'rusland',
        'росія',
        '俄罗斯',
    ],
    FR: ['fr', 'france', 'франция', 'frankreich', 'frança', 'francia', 'francja', 'frankrijk', 'франція', '法国'],
    GB: [
        'gb',
        'uk',
        'united kingdom',
        'britain',
        'great britain',
        'england',
        'великобритания',
        'англия',
        'vereinigtes königreich',
        'großbritannien',
        'reino unido',
        'royaume-uni',
        'regno unito',
        'wielka brytania',
        'verenigd koninkrijk',
        'велика британія',
        '英国',
    ],
    DE: [
        'de',
        'germany',
        'west germany',
        'east germany',
        'германия',
        'фрг',
        'гдр',
        'deutschland',
        'alemanha',
        'alemania',
        'allemagne',
        'germania',
        'niemcy',
        'duitsland',
        'німеччина',
        '德国',
    ],
    IT: ['it', 'italy', 'италия', 'italien', 'itália', 'italia', 'italie', 'włochy', 'italië', 'італія', '意大利'],
    ES: [
        'es',
        'spain',
        'испания',
        'spanien',
        'espanha',
        'españa',
        'espagne',
        'spagna',
        'hiszpania',
        'spanje',
        'іспанія',
        '西班牙',
    ],
    JP: ['jp', 'japan', 'япония', 'japão', 'japón', 'japon', 'giappone', 'japonia', 'японія', '日本'],
    KR: [
        'kr',
        'south korea',
        'korea',
        'republic of korea',
        'южная корея',
        'корея',
        'республика корея',
        'südkorea',
        'coreia do sul',
        'corea del sur',
        'corée du sud',
        'corea del sud',
        'korea południowa',
        'zuid-korea',
        'південна корея',
        '韩国',
    ],
    IN: ['in', 'india', 'индия', 'indien', 'índia', 'inde', 'indie', 'індія', '印度'],
    other: ['other', 'другие', 'andere', 'outros', 'otros', 'autres', 'altri', 'inne', 'overige', 'інші', '其他'],
};

/** @type {Map<string, string>} */
const LOOKUP = new Map();
for (const [code, names] of Object.entries(SPELLINGS)) {
    for (const name of names) {
        LOOKUP.set(name, code);
    }
}

/**
 * @param {unknown} value a country in any spelling
 * @returns {string | null} its code, null when it is none of the known countries
 */
function countryCode(value) {
    const key = String(value ?? '')
        .trim()
        .toLowerCase();
    return key ? (LOOKUP.get(key) ?? null) : null;
}

/**
 * The codes of a list of countries: unknown ones become "other", duplicates are dropped
 *
 * @param {unknown} list countries in any spelling
 * @returns {string[]} codes, ["other"] for an empty list
 */
function countryCodes(list) {
    const codes = [...new Set((Array.isArray(list) ? list : []).map(c => countryCode(c) ?? 'other'))];
    return codes.length ? codes : ['other'];
}

/**
 * Placeholders of databases up to 1.6.1 (written in Russian when a field was missing); the app shows its own text
 * in the language of the user for an empty field
 */
const PLACEHOLDERS = ['Неизвестно', 'Без названия', 'Описание отсутствует'];

/**
 * @param {unknown} value field value
 * @returns {string} the value, empty for a placeholder
 */
function withoutPlaceholder(value) {
    const text = String(value ?? '');
    return PLACEHOLDERS.includes(text) ? '' : text;
}

module.exports = { COUNTRIES, countryCode, countryCodes, withoutPlaceholder };
