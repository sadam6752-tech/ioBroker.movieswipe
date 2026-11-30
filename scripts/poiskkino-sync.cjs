#!/usr/bin/env node

/**
 * ПоискКино Incremental Sync Script - MINIMAL VERSION
 *
 * Загружает фильмы из ПоискКино API с умными фильтрами и встроенной оптимизацией:
 * - Популярные фильмы (с высоким количеством голосов)
 * - Рейтинг > 6.0
 * - С постерами
 * - Последние 5 лет (расширяется по мере заполнения)
 *
 * ОПТИМИЗАЦИЯ (встроена в скрипт):
 * - Не добавляет ненужные поля (isFavorite, watchStatus, timestamps, language, source)
 * - Результирующая база на 11% меньше
 * - Все критичные данные сохранены
 * - БЕЗ API запросов в приложении
 *
 * Лимит: 200 запросов/день на бесплатном тарифе
 * Прогресс сохраняется в .sync-progress.json
 */

const fs = require('node:fs');
const path = require('node:path');

/** Атомарная запись: временный файл + rename, чтобы обрыв не портил целевой файл */
function atomicWrite(target, data) {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmp, data, 'utf8');
        fs.renameSync(tmp, target);
    } catch (error) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            /* временного файла нет */
        }
        throw error;
    }
}

/** Data directory: --data-dir (the adapter), MOVIESWIPE_DATA_DIR (manual run), else next to the script */
const DATA_DIR = (() => {
    const i = process.argv.indexOf('--data-dir');
    return (i !== -1 && process.argv[i + 1]) || process.env.MOVIESWIPE_DATA_DIR || '';
})();

// Конфигурация
const CONFIG = {
    API_BASE_URL: 'https://api.poiskkino.dev',
    EU_API_BASE_URL: 'https://eu-api.poiskkino.dev',
    API_VERSION: 'v1.5',
    // Каталог данных задаёт адаптер (MOVIESWIPE_DATA_DIR); без него — старое поведение для ручного запуска
    PROGRESS_FILE: DATA_DIR ? path.join(DATA_DIR, '.sync-progress.json') : path.join(__dirname, '.sync-progress.json'),
    OUTPUT_DIR: DATA_DIR || path.join(__dirname, '../www/data'),
    MOVIES_PER_REQUEST: 250, // Максимум для API
    MAX_REQUESTS_PER_DAY: 200,
    MIN_RATING: 5.0,
    MIN_VOTES: 1000, // Минимум голосов для популярности
    INITIAL_YEARS: 5, // Начинаем с последних 5 лет
};

// Маппинг жанров ПоискКино -> наши жанры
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

// Маппинг типов ПоискКино -> наши типы контента
const TYPE_MAP = {
    movie: 'movie',
    'tv-series': 'tv-series',
    cartoon: 'cartoon',
    anime: 'anime',
    'animated-series': 'animated-series',
    // 'tv-show' удален - не используется в PWA
};

// Маппинг жанров -> настроения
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
 * Создать хеш API ключа (для отслеживания смены ключа)
 */
function hashApiKey(apiKey) {
    const crypto = require('node:crypto');
    return crypto.createHash('md5').update(apiKey).digest('hex').substring(0, 8);
}

/**
 * Получить статистику запросов для конкретного ключа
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
 * Загрузить прогресс синхронизации
 */
function loadProgress(apiKey) {
    try {
        if (fs.existsSync(CONFIG.PROGRESS_FILE)) {
            const data = fs.readFileSync(CONFIG.PROGRESS_FILE, 'utf8');
            const progress = JSON.parse(data);

            const currentKeyHash = hashApiKey(apiKey);

            // Мигрируем старый формат (requestsToday/lastRequestDate) в keyStats
            if (!progress.keyStats) {
                progress.keyStats = {};
                if (progress.apiKeyHash && progress.requestsToday > 0) {
                    progress.keyStats[progress.apiKeyHash] = {
                        requestsToday: progress.requestsToday,
                        lastRequestDate: progress.lastRequestDate,
                    };
                }
            }

            // Проверяем, изменился ли API ключ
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

                // totalMovies читаем из файла базы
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

    // Дефолтный прогресс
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
 * Сохранить прогресс синхронизации
 */
function saveProgress(progress) {
    try {
        atomicWrite(CONFIG.PROGRESS_FILE, JSON.stringify(progress, null, 2));
    } catch (error) {
        console.error('Could not save the progress:', error.message);
    }
}

/**
 * Проверить лимит запросов для текущего ключа
 */
function checkRateLimit(progress, keyHash) {
    const stats = getKeyStats(progress, keyHash);
    return stats.requestsToday < CONFIG.MAX_REQUESTS_PER_DAY;
}

/**
 * Маппинг жанров из ПоискКино в наши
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
 * Маппинг жанров в настроения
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
 * Нормализация стран
 */
const COUNTRY_MAPPING = {
    США: 'США',
    US: 'США',
    USA: 'США',
    'United States': 'США',
    Россия: 'Россия',
    Russia: 'Россия',
    СССР: 'Россия',
    'Soviet Union': 'Россия',
    Франция: 'Франция',
    France: 'Франция',
    Великобритания: 'Великобритания',
    UK: 'Великобритания',
    'United Kingdom': 'Великобритания',
    Германия: 'Германия',
    Germany: 'Германия',
    Италия: 'Италия',
    Italy: 'Италия',
    Испания: 'Испания',
    Spain: 'Испания',
    Япония: 'Япония',
    Japan: 'Япония',
    'Южная Корея': 'Южная Корея',
    'South Korea': 'Южная Корея',
    Корея: 'Южная Корея',
    Korea: 'Южная Корея',
    'Республика Корея': 'Южная Корея',
    Индия: 'Индия',
    India: 'Индия',
};

function normalizeCountries(kpCountries) {
    if (!kpCountries || !Array.isArray(kpCountries)) {
        return ['Другие'];
    }

    const normalized = kpCountries
        .map(c => c.name)
        .filter(Boolean)
        .map(name => COUNTRY_MAPPING[name] || 'Другие')
        .filter((c, index, self) => self.indexOf(c) === index); // убираем дубликаты

    return normalized.length > 0 ? normalized : ['Другие'];
}

/**
 * Конвертировать фильм из ПоискКино в наш формат
 */
function convertMovie(kpMovie) {
    const genres = mapGenres(kpMovie.genres);
    const moods = mapGenresToMoods(genres);

    // Извлекаем режиссера и актеров
    const director = kpMovie.persons?.find(p => p.enProfession === 'director')?.name || 'Неизвестно';

    const cast =
        kpMovie.persons
            ?.filter(p => p.enProfession === 'actor')
            .slice(0, 5)
            .map(p => p.name) || [];

    // Нормализуем страны
    const countries = normalizeCountries(kpMovie.countries);

    // Определяем тип контента
    let contentType = 'movie'; // по умолчанию
    if (kpMovie.type && TYPE_MAP[kpMovie.type]) {
        contentType = TYPE_MAP[kpMovie.type];
    } else if (genres.includes('anime')) {
        contentType = 'anime';
    } else if (kpMovie.isSeries) {
        contentType = 'tv-series';
    }

    return {
        id: `kp-${kpMovie.id}`,
        title: kpMovie.name || kpMovie.alternativeName || 'Без названия',
        originalTitle: kpMovie.enName || kpMovie.alternativeName || '',
        year: kpMovie.year || 0,
        description: kpMovie.description || kpMovie.shortDescription || 'Описание отсутствует',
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
        // Оптимизированная версия - не добавляем ненужные поля:
        // - language: всегда 'ru' (можно захардкодить в коде)
        // - isFavorite: хранится в localStorage
        // - watchStatus: хранится в user profile
        // - source: всегда 'kinopoisk' (можно захардкодить в коде)
        // - createdAt: не нужна для статических данных
        // - updatedAt: не нужна для статических данных
    };
}

/**
 * Загрузить фильмы из ПоискКино API с retry при сетевых ошибках
 */
async function fetchMovies(apiKey, progress) {
    const url = new URL(`${CONFIG.API_BASE_URL}/${CONFIG.API_VERSION}/movie`);

    // Параметры запроса
    const params = {
        // Фильтры
        'rating.kp': `${CONFIG.MIN_RATING}-10`,
        'votes.kp': `${CONFIG.MIN_VOTES}-10000000`,
        year: `${progress.yearRange.start}-${progress.yearRange.end}`,
        // Убрали фильтр 'type': 'movie' чтобы загружать все типы контента
        notNullFields: ['poster.url', 'name'],

        // Поля для ответа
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
        ],

        // Пагинация
        limit: CONFIG.MOVIES_PER_REQUEST,
        sortField: 'votes.kp',
        sortType: '-1', // Сортировка по популярности (убывание)
    };

    // Добавляем курсор если есть
    if (progress.lastCursor) {
        params.next = progress.lastCursor;
    }

    // Формируем query string
    Object.entries(params).forEach(([key, value]) => {
        if (Array.isArray(value)) {
            value.forEach(v => url.searchParams.append(key, v));
        } else {
            url.searchParams.append(key, value);
        }
    });

    console.log(`\nRequest: ${url.pathname}${url.search.substring(0, 100)}...`);

    // Retry при сетевых ошибках
    const MAX_RETRIES = 3;
    const RETRY_DELAYS = [5000, 15000, 30000]; // 5с, 15с, 30с

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 30000); // 30с timeout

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
                error.message.includes('страниц') ||
                error.message.includes('демо') ||
                error.message.includes('тариф') ||
                error.message.includes('pages');

            const isBadCursor =
                error.message.includes('400') || error.message.includes('курсор') || error.message.includes('cursor');

            // Лимит страниц демо-тарифа — особый флаг, обрабатывается в sync()
            if (isPageLimit) {
                throw Object.assign(error, { isPageLimit: true });
            }

            // Невалидный курсор — сбросить и продолжить
            if (isBadCursor) {
                console.log('⚠️  Invalid pagination cursor, resetting it and going on...');
                progress.lastCursor = null;
                saveProgress(progress);
                // Повторить запрос без курсора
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

            // Rate limit — не ретраим, пробрасываем сразу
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

            // Исчерпали попытки или не сетевая ошибка
            throw error;
        }
    }
}

/**
 * Сохранить фильмы в JSON файл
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
            // Не перезаписываем повреждённую базу только новыми фильмами — это потеря данных
            throw new Error(`The existing database is damaged (${error.message}), nothing was written`);
        }
    }

    // Добавляем новые фильмы (избегаем дубликатов)
    const existingIds = new Set(existingMovies.map(m => m.id));
    const newMovies = movies.filter(m => !existingIds.has(m.id));

    const allMovies = [...existingMovies, ...newMovies];

    // Создаем директорию если не существует
    if (!fs.existsSync(CONFIG.OUTPUT_DIR)) {
        fs.mkdirSync(CONFIG.OUTPUT_DIR, { recursive: true });
    }

    // Сохраняем
    atomicWrite(outputFile, JSON.stringify({ movies: allMovies }, null, 2));

    console.log(`✓ Saved ${newMovies.length} new movies (total: ${allMovies.length})`);

    return newMovies.length;
}

/**
 * Главная функция синхронизации
 */
async function sync(apiKey, maxRequests = null, yearOverride = {}, useEuServer = false) {
    console.log('🎬 PoiskKino incremental sync');
    console.log('================================\n');

    // Выбираем URL сервера
    if (useEuServer) {
        CONFIG.API_BASE_URL = CONFIG.EU_API_BASE_URL;
        console.log(`🌍 Using the EU mirror: ${CONFIG.API_BASE_URL}`);
    }

    // Загружаем прогресс с учетом API ключа
    const progress = loadProgress(apiKey);
    const keyHash = hashApiKey(apiKey);

    // Применяем переопределение диапазона лет если указано
    if (yearOverride.start !== undefined) {
        progress.yearRange.start = yearOverride.start;
    }
    if (yearOverride.end !== undefined) {
        progress.yearRange.end = yearOverride.end;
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

    // Проверяем лимит
    if (!checkRateLimit(progress, keyHash)) {
        console.log(`⚠️  Daily request limit (${CONFIG.MAX_REQUESTS_PER_DAY}) reached for key ${keyHash}`);
        console.log('Switching to the next API key...\n');
        process.exit(0); // код 0 — адаптер переключит ключ
    }

    const requestsLimit = maxRequests || CONFIG.MAX_REQUESTS_PER_DAY - keyStats.requestsToday;
    console.log(`Up to ${requestsLimit} requests will be made\n`);

    let requestCount = 0;
    let totalNewMovies = 0;

    try {
        while (requestCount < requestsLimit) {
            // Загружаем порцию фильмов
            const result = await fetchMovies(apiKey, progress);
            requestCount++;
            keyStats.requestsToday++;
            keyStats.lastRequestDate = new Date().toISOString().split('T')[0];

            console.log(`Received ${result.movies.length} movies`);

            // Конвертируем и сохраняем
            const convertedMovies = result.movies.map(convertMovie);
            const newCount = saveMovies(convertedMovies, progress);

            totalNewMovies += newCount;
            progress.totalMovies += newCount;

            // Обновляем курсор
            progress.lastCursor = result.nextCursor;

            // Сохраняем прогресс
            saveProgress(progress);

            // Проверяем есть ли еще данные
            if (!result.hasNext || !result.nextCursor) {
                console.log('\n✓ All movies of the year range are loaded');
                progress.completed = true;
                progress.lastCursor = null;
                saveProgress(progress);
                console.log('✓ Sync for this key completed');
                break;
            }

            // Задержка между запросами (2с — чтобы не превысить rate limit 5 req/s)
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
        console.log(`  New movies: ${totalNewMovies}`);
        console.log(`  Total movies: ${progress.totalMovies}`);
        console.log(`  Requests used: ${requestCount}`);
        console.log(`  Requests today [key ${keyHash}]: ${keyStats.requestsToday}/${CONFIG.MAX_REQUESTS_PER_DAY}`);
        console.log(`  Requests left today: ${CONFIG.MAX_REQUESTS_PER_DAY - keyStats.requestsToday}`);
        console.log('================================\n');
    } catch (error) {
        const errorMessage = error.message || '';

        // Проверяем является ли это ошибкой лимита
        const isRateLimit =
            errorMessage.includes('403') ||
            errorMessage.includes('суточный лимит') ||
            errorMessage.includes('лимит по запросам') ||
            errorMessage.includes('Forbidden');

        // Проверяем является ли это сетевой ошибкой
        const isNetworkError =
            error.name === 'AbortError' ||
            errorMessage.includes('fetch failed') ||
            errorMessage.includes('ECONNRESET') ||
            errorMessage.includes('ETIMEDOUT') ||
            errorMessage.includes('ENOTFOUND') ||
            errorMessage.includes('network') ||
            errorMessage.includes('socket');

        if (error.isPageLimit) {
            console.log('\n⚠️  Page limit of the demo plan reached (10 pages × 250 = 2500 movies per run)');
            console.log('Resetting the cursor and changing the parameters for the next run...\n');
            // Сбросить курсор и немного изменить фильтры чтобы получить другую выборку
            progress.lastCursor = null;
            // Увеличиваем минимальное количество голосов чтобы получить другой набор
            if (CONFIG.MIN_VOTES < 50000) {
                CONFIG.MIN_VOTES = Math.round(CONFIG.MIN_VOTES * 1.5);
                console.log(`New minimum of votes: ${CONFIG.MIN_VOTES}`);
            } else {
                // Расширяем период назад
                if (progress.yearRange.start > 1900) {
                    progress.yearRange.start -= 5;
                    console.log(`Extending the years: ${progress.yearRange.start}-${progress.yearRange.end}`);
                }
            }
            saveProgress(progress);
            process.exit(0); // Выход с кодом 0 — адаптер переключится на следующий ключ
        } else if (isRateLimit) {
            console.log('\n⚠️  Daily API limit reached');
            console.log('Progress saved. The sync goes on tomorrow or with another API key.\n');
            saveProgress(progress);
            process.exit(0); // Выход с кодом 0 (успех)
        } else if (isNetworkError) {
            console.error('\n⚠️  Network error after all attempts:', error.message);
            console.error('Progress saved. The sync goes on at the next run.\n');
            saveProgress(progress);
            process.exit(0); // Код 0 — не ошибка адаптера, просто временный сбой сети
        } else {
            console.error('\n❌ Sync error:', error.message);
            console.error('Progress saved. Run the script again to go on.\n');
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

    // Применяем параметры из аргументов командной строки в CONFIG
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

module.exports = { sync, loadProgress, saveProgress };
