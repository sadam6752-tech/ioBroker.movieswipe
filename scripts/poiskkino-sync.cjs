#!/usr/bin/env node

/**
 * PoiskKino incremental sync script
 *
 * Loads movies from the PoiskKino API with these filters:
 * - popular movies (many votes)
 * - rating above the minimum
 * - with a poster
 * - the last 5 years first (extended step by step)
 *
 * Size:
 * - no fields the app does not need (isFavorite, watchStatus, timestamps, language, source)
 * - the database is about 11 % smaller
 * - every field the app uses is kept
 * - the app itself makes no API requests
 *
 * Limit: 200 requests per day on the free plan
 * The progress is kept in .sync-progress.json
 */

const fs = require('node:fs');
const path = require('node:path');
const { countryCodes } = require('../lib/countries');

/**
 * Atomic write: a temporary file and rename, so an interruption never damages the target
 *
 * @param {string} target file
 * @param {string} data content
 */
function atomicWrite(target, data) {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmp, data, 'utf8');
        fs.renameSync(tmp, target);
    } catch (error) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            /* no temporary file */
        }
        throw error;
    }
}

/** Data directory: --data-dir (the adapter), MOVIESWIPE_DATA_DIR (manual run), else next to the script */
const DATA_DIR = (() => {
    const i = process.argv.indexOf('--data-dir');
    return (i !== -1 && process.argv[i + 1]) || process.env.MOVIESWIPE_DATA_DIR || '';
})();

// Configuration
const CONFIG = {
    API_BASE_URL: 'https://api.poiskkino.dev',
    EU_API_BASE_URL: 'https://eu-api.poiskkino.dev',
    API_VERSION: 'v1.5',
    // The adapter passes the data directory (--data-dir); a manual run keeps the files next to the script
    PROGRESS_FILE: DATA_DIR ? path.join(DATA_DIR, '.sync-progress.json') : path.join(__dirname, '.sync-progress.json'),
    OUTPUT_DIR: DATA_DIR || path.join(__dirname, '../www/data'),
    MOVIES_PER_REQUEST: 250, // the most the API returns
    MAX_REQUESTS_PER_DAY: 200,
    MIN_RATING: 5.0,
    MIN_VOTES: 1000, // minimum of votes (popularity)
    DEMO_PAGES: Number(process.env.MOVIESWIPE_DEMO_PAGES) || 10, // pages the demo plan serves per query (the variable: tests)
    INITIAL_YEARS: 5, // start with the last 5 years
};

// PoiskKino names its genres in Russian: genre name -> our genre key
const GENRE_MAP = {
    боевик: 'action',
    приключения: 'adventure',
    биография: 'biography',
    комедия: 'comedy',
    концерт: 'concert',
    криминал: 'crime',
    детектив: 'detective',
    детский: 'kids',
    документальный: 'documentary',
    драма: 'drama',
    эротика: 'erotic',
    семейный: 'family',
    фэнтези: 'fantasy',
    история: 'historical',
    ужасы: 'horror',
    кинокомикс: 'comic',
    мелодрама: 'melodrama',
    музыка: 'music',
    мюзикл: 'musical',
    мистика: 'mystery',
    нуар: 'noir',
    'реалити-шоу': 'reality',
    романтика: 'romance',
    фантастика: 'sci-fi',
    короткометражка: 'short',
    спорт: 'sport',
    'ток-шоу': 'talk-show',
    триллер: 'thriller',
    военный: 'war',
    вестерн: 'western',
};

// PoiskKino types -> our content types
const TYPE_MAP = {
    movie: 'movie',
    'tv-series': 'tv-series',
    cartoon: 'cartoon',
    anime: 'anime',
    'animated-series': 'animated-series',
    // 'tv-show' is left out: the web app does not use it
};

// genres -> moods
const GENRE_TO_MOOD_MAP = {
    action: ['adrenaline', 'energize'],
    adventure: ['adrenaline', 'fantasy'],
    animation: ['light-positive', 'cozy'],
    anime: ['fantasy', 'energize'],
    biography: ['philosophical', 'emotional'],
    comedy: ['comedy', 'light-positive'],
    concert: ['energize', 'light-positive'],
    crime: ['adrenaline', 'philosophical'],
    detective: ['adrenaline', 'philosophical'],
    documentary: ['philosophical'],
    drama: ['emotional', 'philosophical'],
    erotic: ['romance'],
    family: ['cozy', 'light-positive'],
    fantasy: ['fantasy', 'cozy'],
    historical: ['philosophical', 'nostalgia'],
    horror: ['horror', 'adrenaline'],
    kids: ['light-positive', 'cozy'],
    comic: ['adrenaline', 'fantasy'],
    melodrama: ['emotional', 'romance'],
    music: ['energize', 'light-positive'],
    musical: ['energize', 'light-positive'],
    mystery: ['horror', 'philosophical'],
    noir: ['philosophical', 'nostalgia'],
    reality: ['light-positive'],
    romance: ['romance', 'emotional'],
    'sci-fi': ['fantasy', 'philosophical'],
    short: ['light-positive'],
    sport: ['energize', 'adrenaline'],
    'talk-show': ['light-positive'],
    thriller: ['adrenaline', 'horror'],
    war: ['emotional', 'philosophical'],
    western: ['adrenaline', 'nostalgia'],
};

/**
 * Hash of an API key (to notice a change of the key)
 *
 * @param {string} apiKey API key
 * @returns {string} short hash
 */
function hashApiKey(apiKey) {
    const crypto = require('node:crypto');
    return crypto.createHash('md5').update(apiKey).digest('hex').substring(0, 8);
}

/**
 * Request statistics of one key
 *
 * @param {Record<string, unknown>} progress sync progress
 * @param {string} keyHash hash of the key
 * @returns {{ requestsToday: number, lastRequestDate: string | null }} statistics
 */
function getKeyStats(progress, keyHash) {
    if (!progress.keyStats) {
        progress.keyStats = {};
    }
    if (!progress.keyStats[keyHash]) {
        progress.keyStats[keyHash] = { requestsToday: 0, lastRequestDate: null };
    }
    const stats = progress.keyStats[keyHash];
    const today = new Date().toISOString().split('T')[0];
    if (stats.lastRequestDate !== today) {
        stats.requestsToday = 0;
        stats.lastRequestDate = today;
    }
    return stats;
}

/**
 * Loads the sync progress
 *
 * @param {string} apiKey API key
 * @returns {Record<string, unknown>} progress
 */
function loadProgress(apiKey) {
    try {
        if (fs.existsSync(CONFIG.PROGRESS_FILE)) {
            const data = fs.readFileSync(CONFIG.PROGRESS_FILE, 'utf8');
            const progress = JSON.parse(data);

            const currentKeyHash = hashApiKey(apiKey);

            // old format (requestsToday/lastRequestDate) -> keyStats
            if (!progress.keyStats) {
                progress.keyStats = {};
                if (progress.apiKeyHash && progress.requestsToday > 0) {
                    progress.keyStats[progress.apiKeyHash] = {
                        requestsToday: progress.requestsToday,
                        lastRequestDate: progress.lastRequestDate,
                    };
                }
            }

            // did the API key change?
            if (!progress.apiKeyHash || progress.apiKeyHash !== currentKeyHash) {
                if (progress.apiKeyHash && progress.apiKeyHash !== currentKeyHash) {
                    const prevStats = getKeyStats(progress, progress.apiKeyHash);
                    console.log(`🔑 New API key detected`);
                    console.log(
                        `   The previous key used ${prevStats.requestsToday}/${CONFIG.MAX_REQUESTS_PER_DAY} requests today`,
                    );
                }

                progress.lastCursor = null;
                progress.completed = false;
                progress.apiKeyHash = currentKeyHash;

                // totalMovies from the database file
                try {
                    const dbFile = path.join(__dirname, '../www/data/movies-poiskkino.json');
                    if (fs.existsSync(dbFile)) {
                        const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
                        progress.totalMovies = db.movies ? db.movies.length : 0;
                    }
                } catch {
                    /* not critical */
                }

                saveProgress(progress);

                const newStats = getKeyStats(progress, currentKeyHash);
                console.log(
                    `✅ Key ${currentKeyHash}: ${newStats.requestsToday}/${CONFIG.MAX_REQUESTS_PER_DAY} requests used today\n`,
                );
            }

            return progress;
        }
    } catch (error) {
        console.error('Could not load the progress:', error.message);
    }

    // default progress
    const currentYear = new Date().getFullYear();
    return {
        lastCursor: null,
        totalMovies: 0,
        keyStats: {},
        apiKeyHash: hashApiKey(apiKey),
        yearRange: {
            start: currentYear - CONFIG.INITIAL_YEARS,
            end: currentYear,
        },
        completed: false,
    };
}

/**
 * Saves the sync progress
 *
 * @param {Record<string, unknown>} progress progress
 */
function saveProgress(progress) {
    try {
        atomicWrite(CONFIG.PROGRESS_FILE, JSON.stringify(progress, null, 2));
    } catch (error) {
        console.error('Could not save the progress:', error.message);
    }
}

/**
 * Checks the request limit of the current key
 *
 * @param {Record<string, unknown>} progress progress
 * @param {string} keyHash hash of the key
 * @returns {boolean} true while requests are left
 */
function checkRateLimit(progress, keyHash) {
    const stats = getKeyStats(progress, keyHash);
    return stats.requestsToday < CONFIG.MAX_REQUESTS_PER_DAY;
}

/**
 * Maps the genres of PoiskKino to ours
 *
 * @param {{ name: string }[]} kpGenres genres of PoiskKino
 * @returns {string[]} our genres
 */
function mapGenres(kpGenres) {
    if (!kpGenres || !Array.isArray(kpGenres)) {
        return [];
    }

    const genres = new Set();
    kpGenres.forEach(g => {
        const genreName = g.name?.toLowerCase();
        if (genreName && GENRE_MAP[genreName]) {
            genres.add(GENRE_MAP[genreName]);
        }
    });

    return Array.from(genres);
}

/**
 * Maps genres to moods
 *
 * @param {string[]} genres our genres
 * @returns {string[]} moods
 */
function mapGenresToMoods(genres) {
    const moods = new Set();
    genres.forEach(genre => {
        const genreMoods = GENRE_TO_MOOD_MAP[genre];
        if (genreMoods) {
            genreMoods.forEach(m => moods.add(m));
        }
    });
    return Array.from(moods);
}

/**
 * Countries as language-neutral codes (lib/countries.js); PoiskKino names them in Russian
 *
 * @param {{ name?: string }[]} kpCountries countries of the movie
 * @returns {string[]} codes
 */
function normalizeCountries(kpCountries) {
    return countryCodes((Array.isArray(kpCountries) ? kpCountries : []).map(c => c && c.name).filter(Boolean));
}

/**
 * Converts a PoiskKino movie to our format
 *
 * @param {Record<string, unknown>} kpMovie movie of PoiskKino
 * @returns {Record<string, unknown>} movie of our database
 */
function convertMovie(kpMovie) {
    const genres = mapGenres(kpMovie.genres);
    const moods = mapGenresToMoods(genres);

    // director and actors
    // an empty field: the web app shows its own text in the language of the user
    const director = kpMovie.persons?.find(p => p.enProfession === 'director')?.name || '';

    const cast =
        kpMovie.persons
            ?.filter(p => p.enProfession === 'actor')
            .slice(0, 5)
            .map(p => p.name) || [];

    // countries
    const countries = normalizeCountries(kpMovie.countries);

    // content type
    let contentType = 'movie'; // default
    if (kpMovie.type && TYPE_MAP[kpMovie.type]) {
        contentType = TYPE_MAP[kpMovie.type];
    } else if (genres.includes('anime')) {
        contentType = 'anime';
    } else if (kpMovie.isSeries) {
        contentType = 'tv-series';
    }

    return {
        id: `kp-${kpMovie.id}`,
        title: kpMovie.name || kpMovie.alternativeName || kpMovie.enName || '',
        originalTitle: kpMovie.enName || kpMovie.alternativeName || '',
        year: kpMovie.year || 0,
        description: kpMovie.description || kpMovie.shortDescription || '',
        genres,
        moods,
        countries,
        contentType,
        rating: kpMovie.rating?.kp || kpMovie.rating?.imdb || 0,
        duration: kpMovie.movieLength || 120,
        director,
        cast,
        poster: kpMovie.poster?.url || '',
        backdrop: kpMovie.backdrop?.url || kpMovie.poster?.url || '',
        // fields left out on purpose:
        // - language: always 'ru'
        // - isFavorite: kept in the browser
        // - watchStatus: kept in the user profile
        // - source: always 'kinopoisk'
        // - createdAt: not needed
        // - updatedAt: not needed
    };
}

/**
 * Loads movies from the PoiskKino API, retrying on network errors
 *
 * @param {string} apiKey API key
 * @param {Record<string, unknown>} progress progress (cursor, years)
 * @returns {Promise<{ movies: object[], next?: string }>} one page
 */
async function fetchMovies(apiKey, progress) {
    const url = new URL(`${CONFIG.API_BASE_URL}/${CONFIG.API_VERSION}/movie`);

    // request parameters
    const params = {
        // filters
        'rating.kp': `${CONFIG.MIN_RATING}-10`,
        // after the page limit of the demo plan a row goes on below the fewest votes loaded so far
        'votes.kp': `${CONFIG.MIN_VOTES}-${progress.votesMax || 10000000}`,
        year: `${progress.yearRange.start}-${progress.yearRange.end}`,
        // no 'type' filter: every content type is loaded
        notNullFields: ['poster.url', 'name'],

        // fields of the answer
        selectFields: [
            'id',
            'name',
            'enName',
            'alternativeName',
            'description',
            'shortDescription',
            'year',
            'rating',
            'movieLength',
            'genres',
            'countries',
            'poster',
            'backdrop',
            'persons',
            'type',
            'isSeries',
            'votes',
        ],

        // paging
        limit: CONFIG.MOVIES_PER_REQUEST,
        sortField: 'votes.kp',
        sortType: '-1', // most popular first
    };

    // the cursor, if there is one
    if (progress.lastCursor) {
        params.next = progress.lastCursor;
    }

    // query string
    Object.entries(params).forEach(([key, value]) => {
        if (Array.isArray(value)) {
            value.forEach(v => url.searchParams.append(key, v));
        } else {
            url.searchParams.append(key, value);
        }
    });

    console.log(`\nRequest: ${url.pathname}${url.search.substring(0, 100)}...`);

    // retries on network errors
    const MAX_RETRIES = 3;
    const RETRY_DELAYS = [5000, 15000, 30000]; // 5 s, 15 s, 30 s

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 30000); // 30 s timeout

            let response;
            try {
                response = await fetch(url.toString(), {
                    headers: {
                        'X-API-KEY': apiKey,
                        Accept: 'application/json',
                    },
                    signal: controller.signal,
                });
            } finally {
                clearTimeout(timeout);
            }

            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`HTTP ${response.status}: ${errorText}`);
            }

            const data = await response.json();
            return {
                movies: data.docs || [],
                nextCursor: data.next || null,
                hasNext: data.hasNext || false,
                total: data.total || 0,
            };
        } catch (error) {
            const isNetworkError =
                error.name === 'AbortError' ||
                error.message.includes('fetch failed') ||
                error.message.includes('ECONNRESET') ||
                error.message.includes('ETIMEDOUT') ||
                error.message.includes('ENOTFOUND') ||
                error.message.includes('network') ||
                error.message.includes('socket');

            const isRateLimit =
                error.message.includes('403') || error.message.includes('429') || error.message.includes('Forbidden');

            const isPageLimit =
                // PoiskKino answers in Russian: 'страниц' = pages, 'демо' = demo, 'тариф' = plan
                error.message.includes('страниц') ||
                error.message.includes('демо') ||
                error.message.includes('тариф') ||
                error.message.includes('pages');

            const isBadCursor =
                error.message.includes('400') || error.message.includes('курсор') || error.message.includes('cursor');

            // page limit of the demo plan: a flag that sync() handles
            if (isPageLimit) {
                throw Object.assign(error, { isPageLimit: true });
            }

            // invalid cursor: reset it and go on
            if (isBadCursor) {
                console.log('⚠️  Invalid pagination cursor, resetting it and going on...');
                progress.lastCursor = null;
                saveProgress(progress);
                // the request again without the cursor
                const retryResult = await fetch(url.toString().replace(/[&?]next=[^&]+/, ''), {
                    headers: { 'X-API-KEY': apiKey, Accept: 'application/json' },
                });
                if (retryResult.ok) {
                    const data = await retryResult.json();
                    return {
                        movies: data.docs || [],
                        nextCursor: data.next || null,
                        hasNext: data.hasNext || false,
                        total: data.total || 0,
                    };
                }
            }

            // rate limit: no retry, pass it on
            if (isRateLimit) {
                throw error;
            }

            if (isNetworkError && attempt < MAX_RETRIES) {
                const delay = RETRY_DELAYS[attempt];
                console.log(`⚠️  Network error (attempt ${attempt + 1}/${MAX_RETRIES}): ${error.message}`);
                console.log(`   Retrying in ${delay / 1000} s...`);
                await new Promise(resolve => setTimeout(resolve, delay));
                continue;
            }

            // no attempts left, or not a network error
            throw error;
        }
    }
}

/**
 * Saves the movies into the JSON file
 *
 * @param {object[]} movies new movies
 * @param {Record<string, unknown>} _progress progress (unused)
 * @returns {number} number of new movies
 */
function saveMovies(movies, _progress) {
    const outputFile = path.join(CONFIG.OUTPUT_DIR, 'movies-poiskkino.json');

    let existingMovies = [];
    if (fs.existsSync(outputFile)) {
        try {
            const data = fs.readFileSync(outputFile, 'utf8');
            const json = JSON.parse(data);
            existingMovies = json.movies || [];
        } catch (error) {
            // never replace a damaged database with the new movies alone: that would lose data
            throw new Error(`The existing database is damaged (${error.message}), nothing was written`);
        }
    }

    // add the new movies (no duplicates)
    const existingIds = new Set(existingMovies.map(m => m.id));
    const newMovies = movies.filter(m => !existingIds.has(m.id));

    const allMovies = [...existingMovies, ...newMovies];

    // create the directory when missing
    if (!fs.existsSync(CONFIG.OUTPUT_DIR)) {
        fs.mkdirSync(CONFIG.OUTPUT_DIR, { recursive: true });
    }

    // save
    atomicWrite(outputFile, JSON.stringify({ movies: allMovies }, null, 2));

    console.log(`✓ Saved ${newMovies.length} new movies (total: ${allMovies.length})`);

    return newMovies.length;
}

/**
 * The sync run
 *
 * @param {string} apiKey API key
 * @param {number | null} maxRequests most requests of this run
 * @param {{ start?: number, end?: number }} yearOverride year range
 * @param {boolean} useEuServer use the EU mirror
 */
async function sync(apiKey, maxRequests = null, yearOverride = {}, useEuServer = false) {
    console.log('🎬 PoiskKino incremental sync');
    console.log('================================\n');

    // server URL
    if (useEuServer) {
        CONFIG.API_BASE_URL = CONFIG.EU_API_BASE_URL;
        console.log(`🌍 Using the EU mirror: ${CONFIG.API_BASE_URL}`);
    }

    // progress of this API key
    const progress = loadProgress(apiKey);
    const keyHash = hashApiKey(apiKey);

    // the year range from the arguments, if given
    if (yearOverride.start !== undefined) {
        progress.yearRange.start = yearOverride.start;
    }
    if (yearOverride.end !== undefined) {
        progress.yearRange.end = yearOverride.end;
    }

    // the cursor and "completed" belong to one year range and filter: a row with other years starts from the beginning
    const rangeKey = `${progress.yearRange.start}-${progress.yearRange.end}|${CONFIG.MIN_VOTES}|${CONFIG.MIN_RATING}`;
    if (progress.rangeKey !== rangeKey) {
        progress.lastCursor = null;
        progress.completed = false;
        progress.rangeKey = rangeKey;
        progress.votesMax = null;
        progress.lowestVotes = null;
        progress.windowPages = 0;
        saveProgress(progress);
    }

    const keyStats = getKeyStats(progress, keyHash);

    console.log(`Progress:`);
    console.log(`  Loaded in total: ${progress.totalMovies} movies`);
    console.log(`  Requests today [key ${keyHash}]: ${keyStats.requestsToday}/${CONFIG.MAX_REQUESTS_PER_DAY}`);
    console.log(`  Years: ${progress.yearRange.start}-${progress.yearRange.end}`);
    console.log(`  Status: ${progress.completed ? 'completed' : 'in progress'}\n`);

    if (progress.completed) {
        console.log('✓ All movies of the year range are loaded already');
        console.log('Switching to the next API key...\n');
        process.exit(0);
    }

    // limit
    if (!checkRateLimit(progress, keyHash)) {
        console.log(`⚠️  Daily request limit (${CONFIG.MAX_REQUESTS_PER_DAY}) reached for key ${keyHash}`);
        console.log('Switching to the next API key...\n');
        process.exit(0); // code 0: the adapter switches to the next key
    }

    // the requests of this run, never more than the key has left today
    const leftToday = CONFIG.MAX_REQUESTS_PER_DAY - keyStats.requestsToday;
    const requestsLimit = maxRequests ? Math.min(maxRequests, leftToday) : leftToday;
    console.log(`Up to ${requestsLimit} requests will be made\n`);

    let requestCount = 0;
    let totalNewMovies = 0;
    // the counts of this run, also when the script ends early: the adapter reads them for the row log
    const printCounts = () => {
        console.log(`  New movies: ${totalNewMovies}`);
        console.log(`  Requests used: ${requestCount}`);
        console.log(`  Requests today [key ${keyHash}]: ${keyStats.requestsToday}/${CONFIG.MAX_REQUESTS_PER_DAY}`);
    };

    try {
        while (requestCount < requestsLimit) {
            // load a page of movies
            let result;
            try {
                result = await fetchMovies(apiKey, progress);
            } catch (error) {
                // a refusal before the 10th page of a query is not the page limit: the key has no requests left
                if (error.isPageLimit && (progress.windowPages || 0) < CONFIG.DEMO_PAGES) {
                    error.isPageLimit = false;
                    error.isKeyLimit = true;
                }
                // the demo plan serves 10 pages per query (sorted by votes): go on with the movies that have fewer votes
                const lowest = progress.lowestVotes;
                if (
                    !error.isPageLimit ||
                    !lowest ||
                    lowest < CONFIG.MIN_VOTES ||
                    lowest >= (progress.votesMax || Infinity)
                ) {
                    throw error;
                }
                progress.votesMax = lowest;
                progress.lastCursor = null;
                progress.windowPages = 0;
                saveProgress(progress);
                console.log(
                    `↪ Page limit of the demo plan, going on with votes ${CONFIG.MIN_VOTES}-${lowest} for years ${progress.yearRange.start}-${progress.yearRange.end}`,
                );
                continue;
            }
            requestCount++;
            progress.windowPages = (progress.windowPages || 0) + 1;
            keyStats.requestsToday++;
            keyStats.lastRequestDate = new Date().toISOString().split('T')[0];

            console.log(`Received ${result.movies.length} movies`);
            // the fewest votes of the row so far: where the next query starts after the page limit
            for (const movie of result.movies) {
                const votes = movie.votes && movie.votes.kp;
                if (typeof votes === 'number' && votes > 0 && (!progress.lowestVotes || votes < progress.lowestVotes)) {
                    progress.lowestVotes = votes;
                }
            }

            // convert and save
            const convertedMovies = result.movies.map(convertMovie);
            const newCount = saveMovies(convertedMovies, progress);

            totalNewMovies += newCount;
            progress.totalMovies += newCount;

            // cursor
            progress.lastCursor = result.nextCursor;

            // progress
            saveProgress(progress);

            // more data?
            if (!result.hasNext || !result.nextCursor) {
                console.log('\n✓ All movies of the year range are loaded');
                progress.completed = true;
                progress.lastCursor = null;
                progress.votesMax = null;
                progress.lowestVotes = null;
                progress.windowPages = 0;
                saveProgress(progress);
                console.log('✓ Sync for this key completed');
                break;
            }

            // 2 s between requests (rate limit 5 requests per second)
            await new Promise(resolve => setTimeout(resolve, 2000));
        }

        const endTime = new Date();
        const endTimeStr = endTime.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });

        console.log('\n================================');
        console.log(`✓ Sync completed`);
        console.log(`  Date and time: ${endTimeStr}`);
        console.log(`  Total movies: ${progress.totalMovies}`);
        printCounts();
        console.log(`  Requests left today: ${CONFIG.MAX_REQUESTS_PER_DAY - keyStats.requestsToday}`);
        console.log('================================\n');
    } catch (error) {
        const errorMessage = error.message || '';

        // a limit error? (PoiskKino answers in Russian)
        const isRateLimit =
            error.isKeyLimit ||
            errorMessage.includes('403') ||
            // 'суточный лимит' = daily limit, 'лимит по запросам' = request limit
            errorMessage.includes('суточный лимит') ||
            errorMessage.includes('лимит по запросам') ||
            errorMessage.includes('Forbidden');

        // a network error?
        const isNetworkError =
            error.name === 'AbortError' ||
            errorMessage.includes('fetch failed') ||
            errorMessage.includes('ECONNRESET') ||
            errorMessage.includes('ETIMEDOUT') ||
            errorMessage.includes('ENOTFOUND') ||
            errorMessage.includes('network') ||
            errorMessage.includes('socket');

        if (error.isPageLimit) {
            // the votes cannot be split further (2500 movies with the same votes): the rest stays out of reach
            console.log(
                `\n⚠️  Page limit of the demo plan reached: years ${progress.yearRange.start}-${progress.yearRange.end} have more than 2500 movies with minVotes ${CONFIG.MIN_VOTES} and minRating ${CONFIG.MIN_RATING}`,
            );
            console.log(`  API answer: ${errorMessage.slice(0, 300)}`);
            printCounts();
            progress.lastCursor = null;
            progress.votesMax = null;
            progress.lowestVotes = null;
            progress.windowPages = 0;
            saveProgress(progress);
            process.exit(0); // code 0: the adapter switches to the next row
        } else if (isRateLimit) {
            console.log('\n⚠️  Daily API limit reached');
            console.log(`  API answer: ${errorMessage.slice(0, 300)}`);
            console.log('Progress saved. The sync goes on tomorrow or with another API key.\n');
            printCounts();
            saveProgress(progress);
            process.exit(0); // code 0 (success)
        } else if (isNetworkError) {
            console.error('\n⚠️  Network error after all attempts:', error.message);
            console.error('Progress saved. The sync goes on at the next run.\n');
            printCounts();
            saveProgress(progress);
            process.exit(0); // code 0: a temporary network failure, not an adapter error
        } else {
            console.error('\n❌ Sync error:', error.message);
            console.error('Progress saved. Run the script again to go on.\n');
            printCounts();
            saveProgress(progress);
            process.exit(1);
        }
    }
}

// CLI
if (require.main === module) {
    const args = process.argv.slice(2);

    if (args.includes('--help') || args.includes('-h')) {
        console.log(`
Usage: node poiskkino-sync.cjs [options]

Options:
  --api-key <key>       PoiskKino API key (or the environment variable MOVIESWIPE_API_KEY)
  --key-stdin           read the API key from stdin (the adapter passes it this way)
  --data-dir <dir>      directory of the database and the progress file
  --max-requests <n>    most requests per run (default: up to the limit)
  --daily-limit <n>     daily request limit (default: 200)
  --min-rating <n>      minimum rating (default: 5.0)
  --min-votes <n>       minimum number of votes (default: 1000)
  --year-start <n>      first year of the range
  --year-end <n>        last year of the range
  --reset               reset the progress (with a key: then start from the beginning)
  --status              show the current status
  -h, --help            show this help

Examples:
  node poiskkino-sync.cjs --api-key YOUR_KEY
  node poiskkino-sync.cjs --api-key YOUR_KEY --max-requests 10
  node poiskkino-sync.cjs --status
  node poiskkino-sync.cjs --reset
`);
        process.exit(0);
    }

    if (args.includes('--status')) {
        const progress = loadProgress('status-check');
        console.log('\n📊 Sync status:');
        console.log(`  Loaded in total: ${progress.totalMovies} movies`);
        console.log(`  Years: ${progress.yearRange.start}-${progress.yearRange.end}`);
        console.log(`  Status: ${progress.completed ? 'completed ✓' : 'in progress...'}`);
        if (progress.keyStats && Object.keys(progress.keyStats).length > 0) {
            console.log(`\n  Keys:`);
            for (const [hash, stats] of Object.entries(progress.keyStats)) {
                const today = new Date().toISOString().split('T')[0];
                const todayCount = stats.lastRequestDate === today ? stats.requestsToday : 0;
                console.log(
                    `    Key ${hash}: ${todayCount}/${CONFIG.MAX_REQUESTS_PER_DAY} requests today (last: ${stats.lastRequestDate || 'never'})`,
                );
            }
        }
        console.log('');
        process.exit(0);
    }

    const withKey = args.includes('--key-stdin') || args.includes('--api-key') || !!process.env.MOVIESWIPE_API_KEY;
    if (args.includes('--reset')) {
        if (fs.existsSync(CONFIG.PROGRESS_FILE)) {
            fs.unlinkSync(CONFIG.PROGRESS_FILE);
            console.log('✓ Progress reset\n');
        } else {
            console.log('⚠️  No progress file\n');
        }
        if (!withKey) {
            process.exit(0);
        }
    }

    const apiKeyIndex = args.indexOf('--api-key');
    const apiKeyFromEnv = (process.env.MOVIESWIPE_API_KEY || '').trim();
    const readKey = () =>
        new Promise(resolve => {
            if (!args.includes('--key-stdin')) {
                resolve(apiKeyFromEnv || (apiKeyIndex !== -1 ? args[apiKeyIndex + 1] || '' : ''));
                return;
            }
            // the adapter writes the key to stdin: it shows up neither in the process list nor in the environment
            let text = '';
            process.stdin.setEncoding('utf8');
            process.stdin.on('data', chunk => (text += chunk));
            process.stdin.on('end', () => resolve(text.trim()));
        });

    // command line arguments -> CONFIG
    const getArg = name => {
        const i = args.indexOf(name);
        return i !== -1 && args[i + 1] ? args[i + 1] : null;
    };

    if (getArg('--daily-limit')) {
        CONFIG.MAX_REQUESTS_PER_DAY = parseInt(getArg('--daily-limit'));
    }
    if (getArg('--min-rating')) {
        CONFIG.MIN_RATING = parseFloat(getArg('--min-rating'));
    }
    if (getArg('--min-votes')) {
        CONFIG.MIN_VOTES = parseInt(getArg('--min-votes'));
    }

    const maxRequests = getArg('--max-requests') ? parseInt(getArg('--max-requests')) : null;

    const yearOverride = {};
    if (getArg('--year-start')) {
        yearOverride.start = parseInt(getArg('--year-start'));
    }
    if (getArg('--year-end')) {
        yearOverride.end = parseInt(getArg('--year-end'));
    }

    const useEuServer = args.includes('--eu-server');

    readKey()
        .then(apiKey => {
            if (!apiKey) {
                console.error('❌ Error: an API key is needed');
                console.error('Use: node poiskkino-sync.cjs --api-key YOUR_KEY\n');
                process.exit(1);
            }
            return sync(apiKey, maxRequests, yearOverride, useEuServer);
        })
        .catch(error => {
            console.error('❌ Fatal error:', error);
            process.exit(1);
        });
}

module.exports = { sync, loadProgress, saveProgress, mapGenresToMoods, convertMovie };
