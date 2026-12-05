'use strict';

const { norm } = require('./movie-search');
const { SERIES_TYPES } = require('./lampa-bridge');

/** Root of the player states */
const ROOT = 'lampa.player';
/** A playing device that sent nothing for this long has stopped (the TV was switched off while playing) */
const SILENT_MS = 3 * 60 * 1000;
/** Default share of a movie that counts as watched */
const WATCHED_PERCENT = 90;
const STATES = ['play', 'pause', 'stop'];

/**
 * Names of the objects in the eleven languages of ioBroker
 */
const NAMES = {
    root: {
        en: 'Lampa player',
        de: 'Lampa-Player',
        ru: 'Плеер Lampa',
        pt: 'Leitor Lampa',
        nl: 'Lampa-speler',
        fr: 'Lecteur Lampa',
        it: 'Lettore Lampa',
        es: 'Reproductor Lampa',
        pl: 'Odtwarzacz Lampa',
        uk: 'Плеєр Lampa',
        'zh-cn': 'Lampa 播放器',
    },
    playing: {
        en: 'A Lampa device is playing',
        de: 'Ein Lampa-Gerät spielt ab',
        ru: 'Устройство Lampa воспроизводит',
        pt: 'Um dispositivo Lampa está a reproduzir',
        nl: 'Een Lampa-apparaat speelt af',
        fr: 'Un appareil Lampa est en lecture',
        it: 'Un dispositivo Lampa sta riproducendo',
        es: 'Un dispositivo Lampa está reproduciendo',
        pl: 'Urządzenie Lampa odtwarza',
        uk: 'Пристрій Lampa відтворює',
        'zh-cn': '有 Lampa 设备正在播放',
    },
    device: {
        en: 'Lampa device that played last',
        de: 'Lampa-Gerät, das zuletzt abgespielt hat',
        ru: 'Устройство Lampa, которое воспроизводило последним',
        pt: 'Dispositivo Lampa que reproduziu por último',
        nl: 'Lampa-apparaat dat als laatste afspeelde',
        fr: 'Appareil Lampa qui a lu en dernier',
        it: 'Dispositivo Lampa che ha riprodotto per ultimo',
        es: 'Dispositivo Lampa que reprodujo por último',
        pl: 'Urządzenie Lampa, które odtwarzało ostatnie',
        uk: 'Пристрій Lampa, який відтворював останнім',
        'zh-cn': '最后播放的 Lampa 设备',
    },
    state: {
        en: 'Player state: play, pause or stop',
        de: 'Player-Zustand: play, pause oder stop',
        ru: 'Состояние плеера: play, pause или stop',
        pt: 'Estado do leitor: play, pause ou stop',
        nl: 'Spelerstatus: play, pause of stop',
        fr: 'État du lecteur : play, pause ou stop',
        it: 'Stato del lettore: play, pause o stop',
        es: 'Estado del reproductor: play, pause o stop',
        pl: 'Stan odtwarzacza: play, pause lub stop',
        uk: 'Стан плеєра: play, pause або stop',
        'zh-cn': '播放器状态：play、pause 或 stop',
    },
    title: {
        en: 'Title',
        de: 'Titel',
        ru: 'Название',
        pt: 'Título',
        nl: 'Titel',
        fr: 'Titre',
        it: 'Titolo',
        es: 'Título',
        pl: 'Tytuł',
        uk: 'Назва',
        'zh-cn': '标题',
    },
    originalTitle: {
        en: 'Original title',
        de: 'Originaltitel',
        ru: 'Оригинальное название',
        pt: 'Título original',
        nl: 'Originele titel',
        fr: 'Titre original',
        it: 'Titolo originale',
        es: 'Título original',
        pl: 'Tytuł oryginalny',
        uk: 'Оригінальна назва',
        'zh-cn': '原始标题',
    },
    year: {
        en: 'Year',
        de: 'Jahr',
        ru: 'Год',
        pt: 'Ano',
        nl: 'Jaar',
        fr: 'Année',
        it: 'Anno',
        es: 'Año',
        pl: 'Rok',
        uk: 'Рік',
        'zh-cn': '年份',
    },
    type: {
        en: 'Type: movie or tv',
        de: 'Art: movie oder tv',
        ru: 'Тип: movie или tv',
        pt: 'Tipo: movie ou tv',
        nl: 'Soort: movie of tv',
        fr: 'Type : movie ou tv',
        it: 'Tipo: movie o tv',
        es: 'Tipo: movie o tv',
        pl: 'Rodzaj: movie lub tv',
        uk: 'Тип: movie або tv',
        'zh-cn': '类型：movie 或 tv',
    },
    season: {
        en: 'Season',
        de: 'Staffel',
        ru: 'Сезон',
        pt: 'Temporada',
        nl: 'Seizoen',
        fr: 'Saison',
        it: 'Stagione',
        es: 'Temporada',
        pl: 'Sezon',
        uk: 'Сезон',
        'zh-cn': '季',
    },
    episode: {
        en: 'Episode',
        de: 'Folge',
        ru: 'Серия',
        pt: 'Episódio',
        nl: 'Aflevering',
        fr: 'Épisode',
        it: 'Episodio',
        es: 'Episodio',
        pl: 'Odcinek',
        uk: 'Серія',
        'zh-cn': '集',
    },
    poster: {
        en: 'Poster URL',
        de: 'Poster-URL',
        ru: 'URL постера',
        pt: 'URL do cartaz',
        nl: 'Poster-URL',
        fr: "URL de l'affiche",
        it: 'URL della locandina',
        es: 'URL del póster',
        pl: 'URL plakatu',
        uk: 'URL постера',
        'zh-cn': '海报 URL',
    },
    position: {
        en: 'Position',
        de: 'Position',
        ru: 'Позиция',
        pt: 'Posição',
        nl: 'Positie',
        fr: 'Position',
        it: 'Posizione',
        es: 'Posición',
        pl: 'Pozycja',
        uk: 'Позиція',
        'zh-cn': '位置',
    },
    duration: {
        en: 'Duration',
        de: 'Dauer',
        ru: 'Длительность',
        pt: 'Duração',
        nl: 'Duur',
        fr: 'Durée',
        it: 'Durata',
        es: 'Duración',
        pl: 'Czas trwania',
        uk: 'Тривалість',
        'zh-cn': '时长',
    },
    percent: {
        en: 'Watched share',
        de: 'Gesehener Anteil',
        ru: 'Просмотренная доля',
        pt: 'Parte vista',
        nl: 'Bekeken deel',
        fr: 'Part regardée',
        it: 'Parte vista',
        es: 'Parte vista',
        pl: 'Obejrzana część',
        uk: 'Переглянута частка',
        'zh-cn': '已观看比例',
    },
    movieId: {
        en: 'Id in the MovieSwipe database',
        de: 'Id in der MovieSwipe-Datenbank',
        ru: 'Id в базе MovieSwipe',
        pt: 'Id na base de dados do MovieSwipe',
        nl: 'Id in de MovieSwipe-database',
        fr: 'Id dans la base MovieSwipe',
        it: 'Id nel database di MovieSwipe',
        es: 'Id en la base de datos de MovieSwipe',
        pl: 'Id w bazie MovieSwipe',
        uk: 'Id у базі MovieSwipe',
        'zh-cn': 'MovieSwipe 数据库中的 Id',
    },
    tmdbId: {
        en: 'TMDB id',
        de: 'TMDB-Id',
        ru: 'Id TMDB',
        pt: 'Id do TMDB',
        nl: 'TMDB-id',
        fr: 'Id TMDB',
        it: 'Id TMDB',
        es: 'Id de TMDB',
        pl: 'Id TMDB',
        uk: 'Id TMDB',
        'zh-cn': 'TMDB Id',
    },
};

/** Roles whose type was changed from number to string */
const STRING_STATES = new Set(['media.season', 'media.episode']);

/** The states of a device: role, type, unit */
const DEVICE_STATES = {
    state: { role: 'media.state', type: 'string', def: 'stop', states: { play: 'play', pause: 'pause', stop: 'stop' } },
    title: { role: 'media.title', type: 'string', def: '' },
    originalTitle: { role: 'text', type: 'string', def: '' },
    year: { role: 'value', type: 'number', def: 0 },
    type: { role: 'text', type: 'string', def: '' },
    // stateroles.md: media.season and media.episode are strings, "" = no season or episode
    season: { role: 'media.season', type: 'string', def: '' },
    episode: { role: 'media.episode', type: 'string', def: '' },
    poster: { role: 'media.cover', type: 'string', def: '' },
    position: { role: 'media.elapsed', type: 'number', def: 0, unit: 's' },
    duration: { role: 'media.duration', type: 'number', def: 0, unit: 's' },
    percent: { role: 'value', type: 'number', def: 0, unit: '%', min: 0, max: 100 },
    tmdbId: { role: 'value', type: 'number', def: 0 },
    movieId: { role: 'text', type: 'string', def: '' },
};

/**
 * The object id of a device: its name in ASCII, else its Lampa id
 *
 * @param {string} name device name
 * @param {string} id Lampa id of the device
 * @returns {string} id part
 */
function deviceKey(name, id) {
    const ascii = String(name || '')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^A-Za-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '');
    return /[A-Za-z0-9]/.test(ascii) ? ascii.slice(0, 40) : String(id).replace(/[^A-Za-z0-9_-]/g, '_') || 'device';
}

/**
 * A number of the plugin, or null
 *
 * @param {unknown} v value
 * @returns {number | null} number
 */
function num(v) {
    const n = Number(v);
    return v !== undefined && v !== null && v !== '' && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The title of the own databases a Lampa title is: by TMDB id (TMDB source), else by original title and year (one year
 * off is allowed: release dates differ between countries). Only local searches: no request to a service.
 *
 * @param {{ run: (op: string, args: Record<string, unknown>) => Promise<unknown> }[]} searches local searches
 * @param {{ title: string, originalTitle: string, year: number, type: string, tmdbId: number }} item Lampa title
 * @returns {Promise<Record<string, unknown> | null>} title, or null
 */
async function findLocal(searches, item) {
    const series = item.type === 'tv';
    for (const search of searches) {
        if (item.tmdbId) {
            const own = await search.run('brief', { id: `tmdb-${series ? 'tv-' : ''}${item.tmdbId}` });
            if (own) {
                return own;
            }
        }
        const names = [norm(item.originalTitle), norm(item.title)].filter(Boolean);
        for (const query of [...new Set(names)]) {
            const args = { query, limit: 20, sort: 'relevance' };
            if (item.year) {
                args.yearFrom = item.year - 1;
                args.yearTo = item.year + 1;
            }
            const res = await search.run('search', args);
            const hits = ((res && res.movies) || []).filter(
                m =>
                    (norm(m.originalTitle) === query || norm(m.title) === query) &&
                    SERIES_TYPES.includes(m.type) === series,
            );
            if (hits.length) {
                // the same year first
                hits.sort((a, b) => Math.abs((a.year || 0) - item.year) - Math.abs((b.year || 0) - item.year));
                return hits[0];
            }
        }
    }
    return null;
}

/**
 * What a Lampa device plays: states lampa.player.<device>.*, and a movie watched to the end is marked watched in the
 * history of the agents
 */
class LampaPlayer {
    /**
     * @param {ioBroker.Adapter} adapter adapter (objects, states, log, timers)
     * @param {{ autoWatched?: boolean, watchedPercent?: number, find?: (info: Record<string, unknown>) => Promise<Record<string, unknown> | null>, markWatched?: (movie: Record<string, unknown>) => Promise<boolean>, silentMs?: number }} options options
     */
    constructor(adapter, options = {}) {
        this.adapter = adapter;
        this.autoWatched = options.autoWatched !== false;
        const p = Number(options.watchedPercent);
        this.watchedPercent = Number.isFinite(p) && p >= 50 && p <= 100 ? p : WATCHED_PERCENT;
        this.find = options.find || (async () => null);
        this.markWatched = options.markWatched || (async () => false);
        this.silentMs = options.silentMs ?? SILENT_MS;
        /** What each device plays, by object key */
        this.devices = new Map();
        this.created = new Set();
        this.checkTimer = null;
        this.queue = Promise.resolve();
    }

    /**
     * Creates an object once
     *
     * @param {string} id id below the instance
     * @param {string} type channel | state
     * @param {Record<string, unknown>} common common
     */
    async ensure(id, type, common) {
        if (this.created.has(id)) {
            return;
        }
        await this.adapter.setObjectNotExistsAsync(id, { type, common, native: {} });
        if (STRING_STATES.has(common.role)) {
            // created as numbers up to 1.12.0
            await this.adapter.extendObjectAsync(id, { common: { type: common.type, def: common.def } });
        }
        this.created.add(id);
    }

    /** Creates the root states */
    async init() {
        await this.ensure(ROOT, 'channel', { name: NAMES.root });
        await this.ensure(`${ROOT}.playing`, 'state', {
            name: NAMES.playing,
            role: 'indicator',
            type: 'boolean',
            read: true,
            write: false,
            def: false,
        });
        await this.ensure(`${ROOT}.device`, 'state', {
            name: NAMES.device,
            role: 'text',
            type: 'string',
            read: true,
            write: false,
            def: '',
        });
        this.checkTimer = this.adapter.setInterval(() => this.checkSilent(), 30 * 1000);
    }

    /**
     * An event of a device; the events of all devices run one after another
     *
     * @param {{ id: string, name: string }} device device
     * @param {Record<string, unknown>} query what the plugin sent
     * @param {number} [now] timestamp, for tests
     * @returns {Promise<void>} done
     */
    update(device, query, now = Date.now()) {
        this.queue = this.queue
            .then(() => this.handle(device, query, now))
            .catch(e => this.adapter.log.warn(`Lampa player: ${e.message}`));
        return this.queue;
    }

    /**
     * @param {{ id: string, name: string }} device device
     * @param {Record<string, unknown>} query what the plugin sent
     * @param {number} now timestamp
     */
    async handle(device, query, now) {
        const key = deviceKey(device.name, device.id);
        const state = STATES.includes(String(query.state)) ? String(query.state) : 'play';
        const prev = this.devices.get(key);
        const tmdbId = num(query.tmdb);
        const item = {
            title: String(query.title || ''),
            originalTitle: String(query.original || ''),
            year: num(query.year) || 0,
            type: query.type === 'tv' ? 'tv' : 'movie',
            season: num(query.season) || 0,
            episode: num(query.episode) || 0,
            poster: /^https?:\/\//.test(String(query.poster || '')) ? String(query.poster) : '',
            tmdbId: tmdbId || 0,
        };
        // nothing that names a title (a trailer, a stream of an older plugin): not followed
        if (!item.title && !item.originalTitle && !item.tmdbId && !prev) {
            return;
        }
        // a new title (or episode) starts a new playback
        const same =
            prev &&
            prev.item.title === item.title &&
            prev.item.originalTitle === item.originalTitle &&
            prev.item.season === item.season &&
            prev.item.episode === item.episode;
        const play = same
            ? prev
            : { item, movieId: '', looked: false, marked: false, position: 0, duration: 0, percent: 0 };
        play.state = state;
        play.name = device.name;
        play.seen = now;
        const position = num(query.time);
        const duration = num(query.duration);
        if (duration) {
            play.duration = Math.round(duration);
        }
        if (position !== null) {
            play.position = Math.round(position);
        }
        if (play.duration > 0) {
            play.percent = Math.min(100, Math.round((play.position / play.duration) * 100));
        }
        this.devices.set(key, play);

        if (!play.looked && (item.title || item.originalTitle || item.tmdbId)) {
            play.looked = true;
            try {
                const movie = await this.find({ ...item });
                play.movie = movie || null;
                play.movieId = movie ? String(movie.id) : '';
                if (movie && !item.title) {
                    // the device knew only the TMDB id
                    item.title = String(movie.title || '');
                    item.originalTitle = String(movie.originalTitle || '');
                    item.year = Number(movie.year) || 0;
                }
            } catch (e) {
                this.adapter.log.debug(`Lampa player: no match for "${item.title}": ${e.message}`);
            }
        }
        await this.write(key, device.name, play);
        if (!same && state === 'play') {
            this.adapter.log.info(
                `Lampa "${device.name}" plays "${item.title || item.originalTitle}"${item.year ? ` (${item.year})` : ''}${
                    item.type === 'tv' && item.season ? `, season ${item.season} episode ${item.episode}` : ''
                }`,
            );
        }
        await this.checkWatched(play);
    }

    /**
     * Marks a movie watched once it reached the share; series are not marked (one episode is not the series)
     *
     * @param {Record<string, unknown>} play playback
     */
    async checkWatched(play) {
        if (!this.autoWatched || play.marked || play.item.type !== 'movie' || !play.movie) {
            return;
        }
        if (!(play.duration >= 20 * 60 && play.percent >= this.watchedPercent)) {
            return;
        }
        play.marked = true;
        const done = await this.markWatched(play.movie);
        if (done) {
            this.adapter.log.info(
                `Lampa "${play.name}": "${play.movie.title}" watched to ${play.percent} %, marked watched in MovieSwipe`,
            );
        }
    }

    /**
     * Writes the states of a device and the root states
     *
     * @param {string} key object key of the device
     * @param {string} name device name
     * @param {Record<string, unknown>} play playback
     */
    async write(key, name, play) {
        const base = `${ROOT}.${key}`;
        await this.ensure(base, 'channel', { name });
        const values = {
            state: play.state,
            ...play.item,
            position: play.position,
            duration: play.duration,
            percent: play.percent,
            movieId: play.movieId,
        };
        for (const [id, raw] of Object.entries(values)) {
            const s = DEVICE_STATES[id];
            const value = s.type === 'string' && STRING_STATES.has(s.role) ? (raw ? String(raw) : '') : raw;
            await this.ensure(`${base}.${id}`, 'state', {
                name: NAMES[id],
                read: true,
                write: false,
                ...s,
            });
            await this.adapter.setStateChangedAsync(`${base}.${id}`, value, true);
        }
        if (play.state === 'play') {
            await this.adapter.setStateChangedAsync(`${ROOT}.device`, name, true);
        }
        await this.adapter.setStateChangedAsync(
            `${ROOT}.playing`,
            [...this.devices.values()].some(d => d.state === 'play'),
            true,
        );
    }

    /**
     * A device that plays but sent nothing for a while (switched off, lost its network) is set to stop
     *
     * @param {number} [now] timestamp, for tests
     * @returns {Promise<void>} done
     */
    checkSilent(now = Date.now()) {
        this.queue = this.queue
            .then(async () => {
                for (const [key, play] of this.devices) {
                    if (play.state !== 'stop' && now - play.seen > this.silentMs) {
                        play.state = 'stop';
                        await this.write(key, play.name, play);
                    }
                }
            })
            .catch(e => this.adapter.log.warn(`Lampa player: ${e.message}`));
        return this.queue;
    }

    /**
     * What the devices play now or played last, playing ones first
     *
     * @returns {Record<string, unknown>[]} devices
     */
    current() {
        const order = { play: 0, pause: 1, stop: 2 };
        return [...this.devices.values()]
            .sort((a, b) => order[a.state] - order[b.state] || b.seen - a.seen)
            .map(p => {
                const out = {
                    device: p.name,
                    state: p.state,
                    title: p.item.title || p.item.originalTitle,
                    year: p.item.year || null,
                    type: p.item.type,
                    position: p.position,
                    duration: p.duration,
                    percent: p.percent,
                    movieId: p.movieId,
                };
                if (p.item.type === 'tv') {
                    out.season = p.item.season || null;
                    out.episode = p.item.episode || null;
                }
                return out;
            });
    }

    /** Stops the timer */
    stop() {
        if (this.checkTimer) {
            this.adapter.clearInterval(this.checkTimer);
            this.checkTimer = null;
        }
    }
}

module.exports = { LampaPlayer, findLocal, deviceKey, NAMES, DEVICE_STATES, WATCHED_PERCENT };
