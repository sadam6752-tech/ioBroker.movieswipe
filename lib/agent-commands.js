'use strict';

const { TYPES, DEFAULT_MIN_RATING, SUGGEST_EXCLUDE, SUGGEST_MIN_MOVIE_MINUTES } = require('./movie-search');
const { REPEAT_AFTER_DAYS } = require('./agent-history');
const { AGENT_LISTS, FAVORITE_TYPES } = require('./lampa-sync');
const { tasteProfile, watchStats, tonightFor } = require('./taste');
const { Awards, AWARDS, KEYS } = require('./awards');

/**
 * Commands for AI agents such as ioBroker.pi-agent, with the `help` answer of js-controller PR #3638
 * ({ help, commands: [{ command, write }] }). `write: true` changes the history of the household.
 */
const COMMANDS = [
    { command: 'help', write: false },
    { command: 'suggest', write: true },
    { command: 'search', write: false },
    { command: 'getMovie', write: false },
    { command: 'awardCategories', write: false },
    { command: 'similar', write: false },
    { command: 'tasteProfile', write: false },
    { command: 'watchStats', write: false },
    { command: 'tonight', write: false },
    { command: 'matches', write: false },
    { command: 'trailer', write: true },
    { command: 'whereToWatch', write: false },
    { command: 'newTitles', write: false },
    { command: 'markMovie', write: true },
    { command: 'history', write: false },
    { command: 'genres', write: false },
    { command: 'openInLampa', write: true },
    { command: 'lampaDevices', write: false },
    { command: 'nowPlaying', write: false },
    { command: 'addBookmark', write: true },
    { command: 'removeBookmark', write: true },
    { command: 'bookmarks', write: false },
    { command: 'markWatched', write: true },
];

/** Words for the Lampa lists an agent may use, besides their own names */
const LIST_ALIASES = {
    later: 'wath',
    watchlater: 'wath',
    bookmark: 'book',
    bookmarks: 'book',
    favorite: 'like',
    favourite: 'like',
    liked: 'like',
    watching: 'look',
    watched: 'viewed',
    seen: 'viewed',
    planned: 'scheduled',
    continue: 'continued',
    dropped: 'thrown',
    abandoned: 'thrown',
};
const SERIES_TYPES = ['tv-series', 'animated-series'];

const GENRES =
    'drama, comedy, melodrama, thriller, action, crime, detective, adventure, fantasy, sci-fi, family, horror, ' +
    'historical, biography, documentary, short, war, kids, music, sport, musical, western, talk-show, concert';
const MOODS =
    'philosophical, emotional, adrenaline, light-positive, comedy, fantasy, romance, horror, energize, cozy, nostalgia';

const HELP = [
    'MovieSwipe holds a movie and series database and one shared history of the household: what was suggested, ' +
        'watched or skipped. The database comes from one of two sources: PoiskKino (Kinopoisk, title and description ' +
        'in Russian, ids kp-…) or TMDB (in the language of the household, ids tmdb-… and tmdb-tv-…; in online mode ' +
        'every answer asks TMDB and takes about a second). A title search that finds nothing in the chosen source ' +
        'also looks in the other one; such results carry source. Use it to find movies and to recommend what to ' +
        'watch. Every command takes an object as message.',
    'suggest, search and getMovie take language? (two letters: de, ru, en, fr …): pass the language the user ' +
        'speaks in. Titles and descriptions then come in that language when the database has it, otherwise in the ' +
        'main language. A title search also finds a title written in another language of the database. The ids are ' +
        'the same in every language.',
    '',
    `suggest {type, genres?, moods?, excludeGenres?, minRating? (default ${DEFAULT_MIN_RATING}), maxDuration? ` +
        '(minutes), yearFrom?, yearTo?, country? (US, RU, GB, DE, FR, IT, ES, JP, KR, IN, other or a country name), count? (default 3, max 5), byTaste?}: random well rated titles the household ' +
        `has not watched, skipped or been offered in the last ${REPEAT_AFTER_DAYS} days. type is required: ` +
        `${Object.keys(TYPES).join(', ')}. When the user did not say whether they want a movie or a series, ask them ` +
        `first; without type the command answers needType. Unless asked for, ${SUGGEST_EXCLUDE.join(', ')} are left ` +
        `out and a movie lasts at least ${SUGGEST_MIN_MOVIE_MINUTES} minutes (minDuration changes it). ` +
        'Every returned title is logged as suggested, so present ' +
        'all of them. Explain the choice from rating, genres and description and name the original title too. By ' +
        'voice name two or three titles in one or two sentences, without descriptions. Each title has the URL of ' +
        'its poster (poster) when the database has one.',
    'search {query? (words of the title, or names of the director or actors), person?, type?, genres?, moods?, ' +
        'excludeGenres?, minRating?, maxDuration?, minDuration?, yearFrom?, yearTo?, country? (US, RU, GB, DE, FR, IT, ES, JP, KR, IN, other or a country name), sort? ' +
        '(rating | year | relevance), limit? (default 10, max 20), offset?}: finds titles; a title the household ' +
        'marked has status watched or skipped.',
    'getMovie {id}: the full card of a title (whole description, cast, poster URL; awards: wins and nominations).',
    `Awards (from Wikidata, loaded once a week): search and suggest take award? (${AWARDS.map(a => `${a.key}: ${a.name}`).join('; ')}; ` +
        'or any; a list of keys too), awardYear? (year of the ceremony, e.g. 2020 for the Oscars of February 2020), ' +
        'awardWins? (true: winners only, else winners and nominees) and awardCategory? (a category id from ' +
        'awardCategories, or words of its name in any language, e.g. "best picture"; words can match several ' +
        'categories, the answer lists them in awardCategories). For "which film won the Oscar for best picture in ' +
        '2020?": search {award: "oscar", awardYear: 2020, awardWins: true, awardCategory: "Q102427"}; getMovie shows ' +
        'all categories of a title. yearFrom and yearTo stay the release years of the titles. Only titles of the ' +
        'database are found.',
    'awardCategories {award, language?}: the categories of an award with id, name and number of titles, most first ' +
        '(e.g. Q102427 Academy Award for Best Picture).',
    'similar {id, limit? (default 5), minRating? (default 6)}: titles like this one (the same kind: movie or series), ' +
        'best first, leaving out what was watched or skipped; shared tells why (genres, moods, director, cast). For ' +
        '"something like Interstellar": search the title first, then similar with its id.',
    'tasteProfile {}: what the household likes, from the titles it watched (marked watched, Lampa player, Lampa ' +
        'list "viewed") and liked (swipes right in the MovieSwipe app, Lampa list "like"); recent titles count ' +
        'more: genres, moods, directors, countries (two letters), actors with the number of titles; basedOn tells ' +
        'how many were watched and liked. suggest takes byTaste: true to prefer titles that fit it.',
    'watchStats {year? (default this year, or "all") | from?, to? (YYYY-MM-DD) | days?, kind? (watched | liked | ' +
        'all, default all), limit?}: what the household watched and liked in a period: number of titles (watched, ' +
        'liked), types, movieHours (watched movies), averageRating, the most frequent genres, directors, countries ' +
        '(two letters), decades and actors, and the list of titles with date and how. For "what did I watch this ' +
        'year?", "which directors do I watch most?". Say how many titles it rests on when there are few.',
    'tonight {count? (default 3, max 5), type?, genres?, moods?, maxDuration?, country?, yearFrom?, yearTo?}: what ' +
        'to watch tonight when the user does not say what: titles that fit the taste of the household, not alike ' +
        'each other, a little different each day; without type movies and series mixed (at most half series). why tells for each title what it ' +
        'shares with what was watched or liked: genres (titles), director (titles), country (titles), cast. Tell ' +
        'the user the reason in a few words, e.g. "Villeneuve again: you watched 3 of his". Leaves out what was ' +
        'watched, skipped, disliked or suggested lately; liked: true marks a title someone liked in the app before ' +
        '(say so: "you liked it, still not watched"). Prefer it to suggest for "what shall we watch tonight?".',
    'trailer {id, on?: lampa | youtube, device?, index?}: the YouTube trailers of a title (from TMDB; in the ' +
        'language of the adapter, else English). Without on it only answers the trailers with their YouTube links ' +
        '(send a link to Telegram as text). on: lampa plays it in Lampa on a TV (device as in openInLampa); on: ' +
        'youtube plays it in the YouTube app of a TV through ioBroker.youtube-remote (device: name of the TV there). ' +
        'index picks another trailer of the list (default 0). Needs the TMDB key in the adapter.',
    'whereToWatch {id, country?}: where a title can be watched in the country of the adapter (or country, two ' +
        'letters): offers.flatrate (subscription), free, ads, rent, buy with the service names, and a JustWatch link. ' +
        'Empty offers: TMDB knows none there.',
    'newTitles {count?, days?, types?, genres?, byTaste?}: the highest rated titles that came into the database in ' +
        'the last days and were not in a digest yet, in sections by type (movie, series, cartoon, anime) with up to ' +
        'count titles each; count, days, types and genres default to the digest settings of the adapter (5, 7, all ' +
        'types, all genres). types: e.g. ["series"]; genres: keys of the genres command, any of them. When the ' +
        'adapter has not watched the database that long: the best of the last two years. byTaste: true puts titles ' +
        'closest to the taste of the household first. Leaves out what was watched, skipped or suggested. For "what ' +
        'is new?" or "new series?".',
    'matches {limit?}: titles that two or more people of the household liked in the MovieSwipe app (newest first, ' +
        'with names); offer them when the household cannot decide.',
    'To show a title in Telegram, send its poster as a photo with a caption: send_to telegram.0 "send" {text: <poster ' +
        'URL>, type: "photo", caption: "<title> (<original title>, <year>), <rating>: <a few words on it>"}. The poster ' +
        'URLs have no file extension, so type "photo" is needed, otherwise the link arrives as text. A caption holds ' +
        'at most 1024 characters.',
    'markMovie {id, status: watched | skipped | clear}: when the user says they have seen a title, do not want it, ' +
        'or a mark was wrong (clear). Watched and skipped titles are never suggested again.',
    'history {days? (default 7) or from? and to? (YYYY-MM-DD), action? (suggested | watched | skipped), limit? ' +
        '(default 30, max 100)}: what was suggested, watched or skipped, newest first, in local time; for questions ' +
        'like "what did you suggest yesterday?".',
    'genres {}: the genre and mood keys of the database and the number of titles.',
    'openInLampa {id, device?}: opens the card of a title in the Lampa app on a TV or player (the user can then ' +
        'start it there). Offer it after suggest or search when the user wants to watch. device is the name of the ' +
        'device the user said; leave it out when only one is online, the answer names the devices when there are ' +
        'several. status opened: the card is shown; search: no exact match, Lampa shows its search for the title; ' +
        'sent: the device did not confirm. Lampa must be open on the device with the MovieSwipe plugin.',
    'lampaDevices {}: the Lampa devices that are online now.',
    'nowPlaying {}: what the Lampa devices play now or played last: state play | pause | stop, title, year, ' +
        'season/episode of a series, position and duration in seconds, percent, movieId (id in this database, empty ' +
        'when not found). For "what is on the TV?" or "how long until the movie ends?".',
    'Lampa bookmarks (when the Lampa sync of bookmarks is on in the adapter): changes reach every Lampa device of the ' +
        'household at once when Lampa is open there, otherwise when it is opened. Lists: book (bookmarks, default), ' +
        'like (favourites), wath (watch later), and the marks look (watching), viewed (watched), scheduled (planned), ' +
        'continued (waiting for new episodes), thrown (dropped); a title has at most one mark. Words like later, ' +
        'watched or dropped are understood too.',
    'addBookmark {id, list?}: id is the id of a title from suggest or search, or a title in words. status added; ' +
        'already: it was there; queued: no Lampa is open now, it is added when one opens; notFound: Lampa found no ' +
        'match, tell the user.',
    'removeBookmark {id, list?}: without list the title leaves every list but the history. status removed or notFound.',
    'bookmarks {list?}: the titles in the lists, newest first (30 per list, totals has the counts); without list all ' +
        'lists but history. For "what is in my bookmarks?" name a few titles per list.',
    'markWatched {id}: the user has seen a title: sets the Lampa mark viewed on all devices and marks it watched in ' +
        'MovieSwipe (as markMovie watched).',
    '',
    `Genre keys: ${GENRES}.`,
    `Mood keys: ${MOODS}.`,
    'Map the words of the user to them: a comedy is genres comedy; something light is moods light-positive or ' +
        'cozy; with children is genres family or kids; something exciting is moods adrenaline. genres and moods ' +
        'match when a title has any of the given keys.',
    'The first request after ten minutes of rest loads the database and takes a few seconds.',
].join('\n');

const NAMES = COMMANDS.map(c => c.command);

/**
 * The message of sendTo as object (a JSON string is parsed)
 *
 * @param {unknown} message message
 * @returns {Record<string, unknown>} arguments
 */
function argsOf(message) {
    if (message && typeof message === 'object') {
        return message;
    }
    if (typeof message === 'string' && message.trim().startsWith('{')) {
        try {
            return JSON.parse(message);
        } catch {
            // not JSON: no arguments
        }
    }
    return {};
}

/**
 * Normalizes a title for comparing
 *
 * @param {unknown} text title
 * @returns {string} normalized title
 */
function norm(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[\s.,:;!?'"«»()[\]\-–—&·]+/g, '');
}

/**
 * The list of a bookmark command
 *
 * @param {unknown} value list the agent gave
 * @param {string | null} fallback list when none is given
 * @param {string[]} allowed allowed lists
 * @returns {string | null} list
 */
function listOf(value, fallback, allowed) {
    const raw = String(value ?? '')
        .toLowerCase()
        .replace(/[\s_-]+/g, '');
    if (!raw) {
        return fallback;
    }
    const list = LIST_ALIASES[raw] || raw;
    if (!allowed.includes(list)) {
        throw new Error(`list must be one of ${allowed.join(', ')}`);
    }
    return list;
}

/**
 * The title an agent means: an id of the database, or a title in words
 *
 * @param {{ search: { run: (op: string, args: Record<string, unknown>) => Promise<unknown> } }} ctx movie search
 * @param {unknown} id id or title
 * @returns {Promise<Record<string, unknown>>} movie (id null when the title is not in the database)
 */
async function movieOf(ctx, id) {
    const text = String(id ?? '').trim();
    if (!text) {
        throw new Error('id is missing');
    }
    const movie = await ctx.search.run('brief', { id: text });
    if (movie) {
        return movie;
    }
    const res = await ctx.search.run('search', { query: text, limit: 5, sort: 'relevance' });
    const exact = (res && res.movies ? res.movies : []).find(
        /** @param {Record<string, unknown>} m movie */ m =>
            norm(m.title) === norm(text) || norm(m.originalTitle) === norm(text),
    );
    return exact || { id: null, title: text, originalTitle: '', year: null, type: '' };
}

/**
 * The Lampa sync, when bookmarks are synced
 *
 * @param {{ lampaSync?: import('./lampa-sync').LampaSync | null }} ctx context
 * @returns {import('./lampa-sync').LampaSync} sync
 */
function bookmarkSync(ctx) {
    if (!ctx.lampaSync || !ctx.lampaSync.bookmarksOn()) {
        throw new Error(
            'Lampa bookmarks need the Lampa sync with bookmarks switched on in the MovieSwipe adapter settings',
        );
    }
    return ctx.lampaSync;
}

/**
 * Adds the status of the household to movies
 *
 * @param {Record<string, unknown>[]} movies movies
 * @param {Map<string, { status: string }>} statuses status by id
 * @returns {Record<string, unknown>[]} movies
 */
function withStatus(movies, statuses) {
    return movies.map(m => (statuses.has(m.id) ? { ...m, status: statuses.get(m.id).status } : m));
}

/**
 * The arguments with the ids of the titles of an award filter (award, awardYear, awardWins)
 *
 * @param {{ awards?: import('./awards').Awards | null, awardsOff?: string }} ctx context
 * @param {Record<string, unknown>} args arguments of search or suggest
 * @returns {Record<string, unknown>} arguments for the search, ids added when an award filter is given
 */
function withAwardIds(ctx, args) {
    const filter = Awards.filterOf(args);
    const query = { ...args };
    delete query.award;
    delete query.awards;
    delete query.awardYear;
    delete query.awardWins;
    if (!filter) {
        return query;
    }
    readyAwards(ctx);
    return { ...query, ids: ctx.awards.ids(filter) };
}

/**
 * The names of the categories a category filter matched, for the answer
 *
 * @param {{ awards?: import('./awards').Awards | null }} ctx context
 * @param {Record<string, unknown>} args arguments of search or suggest
 * @returns {Record<string, unknown>} { awardCategories } or nothing
 */
function matchedCategories(ctx, args) {
    const filter = Awards.filterOf(args);
    if (!filter || !filter.category || !ctx.awards) {
        return {};
    }
    const cats = ctx.awards.categoriesFor(filter.awards, filter.category);
    return { awardCategories: cats.map(id => ({ id, name: ctx.awards.label(id, String(args.language || 'en')) })) };
}

/**
 * Throws when the award data cannot be used
 *
 * @param {{ awards?: import('./awards').Awards | null, awardsOff?: string }} ctx context
 */
function readyAwards(ctx) {
    if (ctx.awardsOff) {
        throw new Error(ctx.awardsOff);
    }
    if (!ctx.awards || !ctx.awards.ready()) {
        throw new Error('The award data is not loaded yet (it comes from Wikidata a few minutes after the start)');
    }
}

/**
 * The title of an id, for trailers and providers
 *
 * @param {{ search: { run: (op: string, args: Record<string, unknown>) => Promise<unknown> }, extras?: import('./extras').Extras | null }} ctx context
 * @param {unknown} id id of a title
 * @returns {Promise<{ id: string, title: string, originalTitle: string, year: number | null, type: string }>} title
 */
async function extrasMovie(ctx, id) {
    if (!ctx.extras) {
        throw new Error('The adapter is not ready yet');
    }
    if (!id) {
        throw new Error('id is missing');
    }
    const movie = await ctx.search.run('brief', { id: String(id) });
    if (!movie) {
        throw new Error(`No title with id ${id}`);
    }
    return movie;
}

/**
 * Ids that show the taste of the household: titles marked watched and likes in the app, newest first
 *
 * @param {{ history: import('./agent-history').AgentHistory, household?: import('./household').Household | null }} ctx context
 * @returns {string[]} ids
 */
function tasteIds(ctx) {
    const watched = [...ctx.history.statuses().entries()]
        .filter(([, e]) => e.status === 'watched')
        .sort((a, b) => b[1].ts - a[1].ts)
        .map(([id]) => id);
    const liked = ctx.household ? ctx.household.likedIds() : [];
    return [...new Set([...watched, ...liked])];
}

/**
 * Runs a command of an agent
 *
 * @param {string} command command
 * @param {unknown} message message of sendTo
 * @param {{ search: { run: (op: string, args: Record<string, unknown>, exclude?: string[]) => Promise<unknown> }, history: import('./agent-history').AgentHistory, lampa?: import('./lampa-bridge').LampaBridge | null, lampaPlayer?: import('./lampa-player').LampaPlayer | null, household?: import('./household').Household | null, extras?: import('./extras').Extras | null, lampaSync?: import('./lampa-sync').LampaSync | null }} ctx movie search, history, Lampa devices and Lampa sync
 * @returns {Promise<Record<string, unknown>>} answer
 */
async function runCommand(command, message, ctx) {
    const args = argsOf(message);
    switch (command) {
        case 'help': {
            const languages = (ctx.languages || []).filter(Boolean);
            const note =
                languages.length > 1
                    ? `\nThe database holds titles and descriptions in these languages: ${languages.join(', ')} (the first is the main one).`
                    : '';
            return { help: HELP + note, commands: COMMANDS };
        }
        case 'search': {
            const res = await ctx.search.run('search', withAwardIds(ctx, args));
            return { ...res, movies: withStatus(res.movies, ctx.history.statuses()), ...matchedCategories(ctx, args) };
        }
        case 'suggest': {
            if (!args.type) {
                return {
                    needType: true,
                    question: `Ask the user what to watch: ${Object.keys(TYPES).join(', ')}; then call suggest with type.`,
                };
            }
            const query = withAwardIds(ctx, args);
            delete query.byTaste;
            if ((args.byTaste === true || args.byTaste === 'true') && ctx.tasteOn) {
                query.tasteIds = tasteIds(ctx);
            }
            const res = await ctx.search.run('suggest', query, ctx.history.excluded());
            if (res.movies.length) {
                await ctx.history.add(res.movies, 'suggested');
            }
            const cats = matchedCategories(ctx, args);
            return res.movies.length
                ? { ...res, ...cats }
                : {
                      ...res,
                      ...cats,
                      hint: 'Nothing new matches: loosen the filters (genres, minRating, maxDuration, years).',
                  };
        }
        case 'similar': {
            const id = args.id ? String(args.id) : '';
            if (!id) {
                throw new Error('id is missing');
            }
            const exclude = [...ctx.history.statuses().keys()];
            return ctx.search.run('similar', { id, limit: args.limit, minRating: args.minRating }, exclude);
        }
        case 'tasteProfile':
        case 'watchStats':
        case 'tonight': {
            if (!ctx.tasteOn) {
                return {
                    off: true,
                    note:
                        'The statistic of watched and liked titles is switched off: tell the user to tick "Use ' +
                        'watched and liked titles for suggestions" in the settings of the MovieSwipe adapter (tab ' +
                        'Household). Until then use suggest.',
                };
            }
            if (command === 'tasteProfile') {
                return tasteProfile(ctx);
            }
            return command === 'watchStats' ? watchStats(ctx, args) : tonightFor(ctx, args);
        }
        case 'newTitles': {
            if (!ctx.digest) {
                throw new Error('The adapter is not ready yet');
            }
            const byTaste = args.byTaste === true || args.byTaste === 'true';
            const listOf = v =>
                Array.isArray(v)
                    ? v.map(String)
                    : typeof v === 'string' && v
                      ? v.split(',').map(x => x.trim())
                      : undefined;
            return ctx.digest.newTitles({
                count: Number(args.count) || undefined,
                days: Number(args.days) || undefined,
                types: listOf(args.types ?? args.type),
                genres: listOf(args.genres ?? args.genre),
                byTaste,
            });
        }
        case 'trailer': {
            const movie = await extrasMovie(ctx, args.id);
            const { videos } = await ctx.extras.trailers(movie);
            if (!videos.length) {
                return { id: movie.id, title: movie.title, videos: [], note: 'TMDB has no trailer for this title.' };
            }
            if (!args.on) {
                return { id: movie.id, title: movie.title, videos };
            }
            const index = Math.min(Math.max(Number(args.index) || 0, 0), videos.length - 1);
            const played = await ctx.extras.play(videos[index], movie.title, { on: args.on, device: args.device });
            return { id: movie.id, ...played, url: videos[index].url };
        }
        case 'whereToWatch': {
            const movie = await extrasMovie(ctx, args.id);
            const answer = await ctx.extras.providers(movie, args.country);
            return { id: movie.id, title: movie.title, ...answer };
        }
        case 'matches': {
            if (!ctx.household) {
                throw new Error('The household swipes are not ready');
            }
            const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
            return { profiles: ctx.household.profiles(), matches: ctx.household.matches(limit) };
        }
        case 'awardCategories': {
            readyAwards(ctx);
            const award = String(args.award || '').toLowerCase();
            if (!KEYS.includes(award)) {
                throw new Error(`award must be one of: ${KEYS.join(', ')}`);
            }
            return { award, categories: ctx.awards.categories(award, String(args.language || 'en')) };
        }
        case 'getMovie': {
            if (!args.id) {
                throw new Error('id is missing');
            }
            const movie = await ctx.search.run('get', { id: args.id, language: args.language });
            if (!movie) {
                throw new Error(`No title with id ${args.id}`);
            }
            const card = withStatus([movie], ctx.history.statuses())[0];
            const awards = ctx.awards && ctx.awards.ready() ? ctx.awards.of(String(movie.id), args.language) : [];
            return awards.length ? { ...card, awards } : card;
        }
        case 'markMovie': {
            const status = String(args.status || '').toLowerCase();
            const action = status === 'clear' ? 'cleared' : status;
            if (!['watched', 'skipped', 'cleared'].includes(action)) {
                throw new Error('status must be watched, skipped or clear');
            }
            if (!args.id) {
                throw new Error('id is missing');
            }
            const movie = await ctx.search.run('brief', { id: args.id });
            if (!movie) {
                throw new Error(`No title with id ${args.id}`);
            }
            await ctx.history.add([movie], action);
            return { ok: true, id: movie.id, title: movie.title, status: status === 'clear' ? null : action };
        }
        case 'history':
            return ctx.history.query(args);
        case 'genres':
            return ctx.search.run('keys', {});
        case 'openInLampa': {
            if (!args.id) {
                throw new Error('id is missing');
            }
            if (!ctx.lampa) {
                throw new Error('The Lampa connection needs the web server of the adapter, which is not running');
            }
            ctx.lampa.pick(args.device);
            const movie = await ctx.search.run('brief', { id: args.id });
            if (!movie) {
                throw new Error(`No title with id ${args.id}`);
            }
            return ctx.lampa.open(movie, args.device);
        }
        case 'nowPlaying':
            if (!ctx.lampaPlayer) {
                throw new Error('The player states of Lampa are switched off in the MovieSwipe adapter settings');
            }
            return { devices: ctx.lampaPlayer.current() };
        case 'lampaDevices':
            return { devices: ctx.lampa ? ctx.lampa.online().map(d => ({ name: d.name, platform: d.platform })) : [] };
        case 'addBookmark':
        case 'markWatched': {
            const sync = bookmarkSync(ctx);
            const list = command === 'markWatched' ? 'viewed' : listOf(args.list, 'book', AGENT_LISTS);
            const movie = await movieOf(ctx, args.id);
            const online = !!(ctx.lampa && ctx.lampa.online().length);
            const answer = await sync.addBookmark(movie, list, {
                online,
                series: SERIES_TYPES.includes(movie.type || ''),
            });
            if (command === 'markWatched' && movie.id && ctx.history) {
                await ctx.history.add([movie], 'watched');
            }
            return movie.id ? { id: movie.id, ...answer } : answer;
        }
        case 'removeBookmark': {
            const sync = bookmarkSync(ctx);
            const list = listOf(args.list, null, FAVORITE_TYPES);
            return sync.removeBookmark(await movieOf(ctx, args.id), list);
        }
        case 'bookmarks':
            return bookmarkSync(ctx).bookmarks(listOf(args.list, null, FAVORITE_TYPES));
        default:
            throw new Error(`Unknown command ${command}`);
    }
}

module.exports = { COMMANDS, HELP, NAMES, runCommand, argsOf, tasteIds };
