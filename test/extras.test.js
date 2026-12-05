'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Extras, pickVideos, pickProviders, languageOf } = require('../lib/extras');
const { Digest, nextRun } = require('../lib/digest');
const { Messenger } = require('../lib/messenger');
const { LampaBridge } = require('../lib/lampa-bridge');
const { runCommand } = require('../lib/agent-commands');

const VIDEOS = {
    results: [
        { key: 'teaserRU01', site: 'YouTube', type: 'Teaser', iso_639_1: 'ru', official: true, name: 'Тизер' },
        { key: 'trailerEN1', site: 'YouTube', type: 'Trailer', iso_639_1: 'en', official: true, name: 'Trailer' },
        { key: 'trailerRU1', site: 'YouTube', type: 'Trailer', iso_639_1: 'ru', official: false, name: 'Трейлер' },
        { key: 'vimeo00001', site: 'Vimeo', type: 'Trailer', iso_639_1: 'ru' },
        { key: 'clip000001', site: 'YouTube', type: 'Clip', iso_639_1: 'ru' },
    ],
};

function fakeAdapter(extra = {}) {
    return {
        log: { info() {}, debug() {}, warn() {}, error() {} },
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: t => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: t => clearInterval(t),
        states: {},
        async setStateAsync(id, v) {
            this.states[id] = v;
        },
        ...extra,
    };
}

describe('Trailers and where to watch', () => {
    it('trailers: YouTube trailers in the language first, then English, teasers after', () => {
        const v = pickVideos(VIDEOS, 'ru');
        assert.deepStrictEqual(
            v.map(x => x.key),
            ['trailerRU1', 'trailerEN1', 'teaserRU01'],
        );
        assert.strictEqual(v[0].url, 'https://www.youtube.com/watch?v=trailerRU1');
    });

    it('providers of a country, by priority; languages give TMDB language and country', () => {
        const answer = {
            results: {
                DE: {
                    link: 'https://www.themoviedb.org/movie/1/watch?locale=DE',
                    flatrate: [
                        { provider_name: 'Netflix', logo_path: '/n.jpg', display_priority: 2 },
                        { provider_name: 'Prime', logo_path: '/p.jpg', display_priority: 1 },
                    ],
                    rent: [{ provider_name: 'Apple TV', display_priority: 5 }],
                },
            },
        };
        const p = pickProviders(answer, 'DE');
        assert.deepStrictEqual(
            p.offers.flatrate.map(x => x.name),
            ['Prime', 'Netflix'],
        );
        assert.strictEqual(p.offers.flatrate[0].logo, 'https://image.tmdb.org/t/p/w92/p.jpg');
        assert.deepStrictEqual(pickProviders(answer, 'RU').offers, {});
        assert.deepStrictEqual(languageOf('de'), { tmdb: 'de-DE', short: 'de', country: 'DE' });
        assert.deepStrictEqual(languageOf('ru-RU').country, 'RU');
    });

    it('asks TMDB by the id of the title and plays on youtube-remote or in Lampa', async () => {
        const sent = [];
        const adapter = fakeAdapter({
            getForeignStateAsync: async id => ({ val: id === 'system.adapter.youtube-remote.0.alive' }),
            sendToAsync: async (instance, command, message) => {
                sent.push({ instance, command, message });
                return command === 'getPlayers'
                    ? { players: [{ id: 'tv_1', name: 'Living room' }] }
                    : { ok: true, device: { id: 'tv_1', name: 'Living room' } };
            },
        });
        const calls = [];
        const client = {
            get: async (p, q) => {
                calls.push([p, q]);
                return p.endsWith('/videos') ? VIDEOS : { results: { RU: { flatrate: [{ provider_name: 'Okko' }] } } };
            },
        };
        const localizer = { tmdbId: async (movie, series) => (series ? 9 : 522627) };
        const extras = new Extras(adapter, { localizer, client, language: 'ru' });
        const movie = { id: '535341', title: 'Джентльмены', originalTitle: 'The Gentlemen', year: 2019, type: 'movie' };
        const t = await extras.trailers(movie);
        assert.strictEqual(t.tmdbId, 522627);
        assert.deepStrictEqual(calls[0], [
            '/movie/522627/videos',
            { language: 'ru-RU', include_video_language: 'ru,en,null' },
        ]);
        const p = await extras.providers(movie);
        assert.strictEqual(p.country, 'RU');
        assert.strictEqual(p.offers.flatrate[0].name, 'Okko');
        assert.deepStrictEqual(await extras.youtubePlayers(), [{ id: 'tv_1', name: 'Living room' }]);

        const played = await extras.play(t.videos[0], 'Джентльмены', { on: 'youtube', device: 'Living room' });
        assert.deepStrictEqual(sent[1], {
            instance: 'youtube-remote.0',
            command: 'play',
            message: { uri: 'trailerRU1', device: 'Living room' },
        });
        assert.strictEqual(played.status, 'playing');
        assert.strictEqual(played.device, 'Living room');

        extras.lampa = {
            trailer: async (key, title, device) => ({ on: 'lampa', key, title, device, status: 'playing' }),
        };
        const lampa = await extras.play(t.videos[0], 'Джентльмены', { on: 'lampa', device: 'Xiaomi' });
        assert.deepStrictEqual(lampa, {
            on: 'lampa',
            key: 'trailerRU1',
            title: 'Джентльмены',
            device: 'Xiaomi',
            status: 'playing',
        });
        await assert.rejects(extras.play(t.videos[0], 'x', { on: 'vhs' }), /lampa or youtube/);
    });

    it('without youtube-remote the TV play is refused with a hint; without a TMDB key trailers are refused', async () => {
        const adapter = fakeAdapter({ getForeignStateAsync: async () => null, sendToAsync: async () => ({}) });
        const extras = new Extras(adapter, {
            localizer: { tmdbId: async () => 1 },
            client: { get: async () => VIDEOS },
        });
        await assert.rejects(extras.play({ key: 'k' }, 't', { on: 'youtube' }), /not running/);
        const none = new Extras(adapter, { localizer: null, client: null });
        await assert.rejects(none.trailers({ id: '1' }), /TMDB API key/);
    });

    it('the bridge sends a trailer command to Lampa and the plugin plays it like the trailer button', async () => {
        const bridge = new LampaBridge(fakeAdapter(), { holdMs: 50, resultMs: 100 });
        const res = { json: b => (res.body = b), headersSent: false, on() {} };
        bridge.poll({ id: 'tv1', name: 'Xiaomi' }, res);
        const done = bridge.trailer('trailerRU1', 'Джентльмены', '');
        assert.deepStrictEqual(res.body.commands[0].action, 'trailer');
        bridge.result({ cmd: res.body.commands[0].cmd, status: 'playing' });
        assert.deepStrictEqual(await done, { on: 'lampa', device: 'Xiaomi', title: 'Джентльмены', status: 'playing' });
        bridge.stop();

        // the plugin: Android with trailers in the YouTube app, else the player of Lampa
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'www', 'lampa-plugin', 'movieswipe-lampa.js'),
            'utf8',
        );
        const trailerFn = source.match(/function trailer\(c\) \{[\s\S]*?\n {4}\}\n/)[0];
        const run = (android, field) => {
            const log = [];
            const sandbox = {
                Lampa: {
                    Platform: { is: p => android && p === 'android' },
                    Storage: { field: () => field },
                    Android: { openYoutube: id => log.push(['app', id]) },
                    Player: { play: item => log.push(['player', item.url]) },
                },
                report: (cmd, status) => log.push(['report', status]),
            };
            vm.runInNewContext(`${trailerFn}; trailer({ cmd: 'c', key: 'abc', title: 'T' })`, sandbox);
            return log;
        };
        assert.deepStrictEqual(run(true, 'youtube'), [
            ['app', 'abc'],
            ['report', 'youtube'],
        ]);
        assert.deepStrictEqual(run(false, 'inner'), [
            ['player', 'https://www.youtube.com/watch?v=abc'],
            ['report', 'playing'],
        ]);
    });

    it('agent: trailer without on lists the links, with on plays; whereToWatch', async () => {
        const ctx = {
            search: { run: async (op, a) => ({ id: a.id, title: 'T', originalTitle: 'T', year: 2020, type: 'movie' }) },
            extras: {
                trailers: async () => ({
                    videos: [
                        { key: 'a', url: 'u-a' },
                        { key: 'b', url: 'u-b' },
                    ],
                }),
                play: async (video, title, target) => ({ on: target.on, played: video.key }),
                providers: async () => ({ country: 'DE', link: '', offers: {} }),
            },
        };
        const list = await runCommand('trailer', { id: '1' }, ctx);
        assert.strictEqual(list.videos.length, 2);
        const played = await runCommand('trailer', { id: '1', on: 'lampa', index: 1 }, ctx);
        assert.deepStrictEqual(played, { id: '1', on: 'lampa', played: 'b', url: 'u-b' });
        const where = await runCommand('whereToWatch', { id: '1' }, ctx);
        assert.strictEqual(where.country, 'DE');
    });
});

describe('Weekly digest', () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-digest-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('next run: the weekday and time, a week on when it passed today', () => {
        const wed = new Date(2026, 11, 2, 20, 0).getTime(); // Wednesday 20:00
        assert.strictEqual(new Date(nextRun(3, '19:00', wed)).getDate(), 9);
        assert.strictEqual(new Date(nextRun(3, '21:30', wed)).getDate(), 2);
        assert.strictEqual(new Date(nextRun(5, '19:00', wed)).getDate(), 4);
    });

    it('titles new in the last days by section, highest rated first; the best of the last years until it watched long enough', async () => {
        let ids = ['a', 'b'];
        const TYPE = { a: 'movie', b: 'series', c: 'movie', d: 'series', e: 'movie', f: 'anime' };
        const GENRE = { a: 'drama', b: 'drama', c: 'comedy', d: 'drama', e: 'drama', f: 'fantasy' };
        const ranked = [];
        const searched = [];
        const sent = [];
        const search = {
            run: async (op, args, exclude) => {
                if (op === 'ids') return ids;
                if (op === 'search') {
                    searched.push(args);
                    return { movies: ['a', 'b'].filter(id => TYPE[id] === args.type).map(id => ({ id })) };
                }
                if (op === 'rank') {
                    ranked.push({ ids: args.ids, count: args.count, exclude, taste: args.tasteIds, types: args.types });
                    const movies = args.ids
                        .filter(id => !exclude.includes(id))
                        .filter(id => args.types.includes(TYPE[id]))
                        .filter(id => !args.genres.length || args.genres.includes(GENRE[id]))
                        .map(id => ({
                            id,
                            title: `T${id}`,
                            year: 2026,
                            rating: 7.5,
                            genres: [GENRE[id]],
                            poster: `p-${id}`,
                        }));
                    return { total: movies.length, movies: movies.slice(0, args.count) };
                }
            },
        };
        const adapter = fakeAdapter();
        let types = ['movie', 'series'];
        const make = () =>
            new Digest(adapter, dir, {
                search,
                excluded: () => ['x'],
                tasteIds: () => ['w'],
                send: async d => sent.push(d),
                language: () => 'ru',
                days: () => 7,
                count: () => 2,
                types: () => types,
                genres: () => [],
            });
        const DAY = 24 * 60 * 60 * 1000;
        const t0 = Date.now() - 20 * DAY;
        const d = make();
        // the first look: a and b were there before; nothing new yet: the best of the last years, per section
        const first = await d.newTitles({ now: t0 });
        assert.strictEqual(first.first, true);
        assert.deepStrictEqual(
            searched.map(s => s.type),
            ['movie', 'series'],
        );
        assert.deepStrictEqual(
            first.sections.map(s => [s.type, s.movies.map(m => m.id)]),
            [
                ['movie', ['a']],
                ['series', ['b']],
            ],
        );
        assert.strictEqual(ranked[2].taste, undefined);
        assert.strictEqual(ranked[2].count, 2);

        // c and d come one and ten days later
        ids = ['a', 'b', 'c'];
        await d.observe(t0 + DAY);
        ids = ['a', 'b', 'c', 'd'];
        await d.observe(t0 + 10 * DAY);
        const again = make(); // what it saw comes from the file
        const fresh = await again.newTitles({ now: t0 + 12 * DAY, keep: true });
        assert.deepStrictEqual(
            fresh.movies.map(m => m.id),
            ['d'],
        );
        assert.deepStrictEqual(
            fresh.sections.map(s => s.type),
            ['series'],
            'empty sections are left out',
        );
        assert.strictEqual(fresh.first, false);
        const wider = await again.newTitles({ now: t0 + 12 * DAY, days: 30 });
        assert.deepStrictEqual(
            wider.movies.map(m => m.id),
            ['c'],
            'd was sent already',
        );
        const onlySeries = await again.newTitles({ now: t0 + 12 * DAY, days: 11, types: ['series'] });
        assert.deepStrictEqual(onlySeries.movies, []);
        const comedy = await again.newTitles({ now: t0 + 12 * DAY, days: 11, genres: ['drama'] });
        assert.deepStrictEqual(comedy.movies, [], 'c is a comedy');
        const byTaste = await again.newTitles({ now: t0 + 12 * DAY, byTaste: true });
        assert.deepStrictEqual(ranked[ranked.length - 1].taste, ['w']);
        assert.strictEqual(byTaste.days, 7);

        // run: the state and the messenger get the head and the titles in sections
        types = []; // none ticked: all sections
        ids = ['a', 'b', 'c', 'd', 'e', 'f'];
        await again.observe(Date.now());
        await again.run();
        assert.strictEqual(sent[0].head, '🍿 Новое в MovieSwipe:');
        assert.deepStrictEqual(
            sent[0].sections.map(s => [s.title, s.movies.map(m => m.id)]),
            [
                ['🎬 Фильмы', ['e']],
                ['🐉 Аниме', ['f']],
            ],
        );
        assert.strictEqual(
            adapter.states['household.digest'],
            '🍿 Новое в MovieSwipe:\n\n🎬 Фильмы\n• Te (2026) ★ 7.5 · drama\n\n🐉 Аниме\n• Tf (2026) ★ 7.5 · fantasy',
        );
        again.stop();
    });

    it('reads the state of 1.11.0 (ids of the last run)', async () => {
        fs.writeFileSync(path.join(dir, 'digest.json'), JSON.stringify({ ids: ['a'], lastRun: 5 }));
        const d = new Digest(fakeAdapter(), dir, {
            search: { run: async () => ['a', 'b'] },
            excluded: () => [],
            tasteIds: () => [],
            send: async () => {},
            language: () => 'en',
        });
        assert.deepStrictEqual(d.state.seen, { a: 0 });
        await d.observe(1000);
        assert.deepStrictEqual(d.state.seen, { a: 0, b: 1000 });
    });
});

describe('Notes to the messenger', () => {
    function setup(target, lampa) {
        const sent = [];
        const subscribed = [];
        const adapter = fakeAdapter({
            sendToAsync: async (instance, command, message) => {
                sent.push({ instance, message });
                return {};
            },
            subscribeForeignStates: id => subscribed.push(id),
            unsubscribeForeignStates() {},
        });
        const search = { run: async (op, args) => (args.id === 'kp-1' ? { id: 'kp-1', title: 'Дюна' } : null) };
        const m = new Messenger(adapter, {
            target: () => target,
            language: () => 'ru',
            lampa: () => lampa,
            search: () => search,
        });
        return { m, sent, subscribed };
    }

    it('telegram: the poster with the text and the button "Open in Lampa"; others: the text', async () => {
        const lampa = { online: () => [{ name: 'Xiaomi' }] };
        const { m, sent } = setup('telegram.0', lampa);
        await m.send({ text: 'Совпадение', poster: 'https://p/x.jpg', id: 'kp-1' });
        assert.deepStrictEqual(sent[0].message, {
            text: 'https://p/x.jpg',
            type: 'photo',
            caption: 'Совпадение',
            reply_markup: {
                inline_keyboard: [[{ text: '📺 Открыть в Lampa', callback_data: 'movieswipe:lampa:kp-1' }]],
            },
        });
        const other = setup('pushover.0', lampa);
        await other.m.send({ text: 'Совпадение', poster: 'https://p/x.jpg', id: 'kp-1' });
        assert.deepStrictEqual(other.sent[0].message, {
            text: 'Совпадение',
            message: 'Совпадение',
            subject: 'MovieSwipe',
        });
        const none = setup('', lampa);
        await none.m.send({ text: 'x' });
        assert.strictEqual(none.sent.length, 0);
        const noLampa = setup('telegram.0', null);
        await noLampa.m.send({ text: 'x', poster: 'https://p', id: 'kp-1' });
        assert.strictEqual(noLampa.sent[0].message.reply_markup, undefined);
    });

    it('digest: telegram gets the head and each title as a photo; others one text', async () => {
        const { m, sent } = setup('telegram.0', { online: () => [] });
        const digest = { text: 'H\n• A', head: 'H', movies: [{ id: 'kp-1', title: 'A', poster: 'https://p/a' }] };
        await m.sendDigest(digest, x => `line ${x.title}`);
        assert.deepStrictEqual(sent[0].message, { text: 'H' });
        assert.strictEqual(sent[1].message.caption, 'line A');
        assert.strictEqual(sent[1].message.reply_markup.inline_keyboard[0][0].callback_data, 'movieswipe:lampa:kp-1');
        const mail = setup('email.0', null);
        await mail.m.sendDigest(digest, x => x.title);
        assert.deepStrictEqual(mail.sent[0].message, { text: 'H\n• A', message: 'H\n• A', subject: 'MovieSwipe' });
        const two = setup('telegram.0', null);
        await two.m.sendDigest(
            {
                ...digest,
                sections: [
                    { title: '🎬 Фильмы', movies: [{ id: 'kp-1', title: 'A', poster: 'https://p/a' }] },
                    { title: '📺 Сериалы', movies: [{ id: 'kp-2', title: 'B', poster: 'https://p/b' }] },
                ],
            },
            x => x.title,
        );
        assert.deepStrictEqual(
            two.sent.map(x => x.message.text),
            ['H', '🎬 Фильмы', 'https://p/a', '📺 Сериалы', 'https://p/b'],
        );
    });

    it('the button opens the title in Lampa and answers the press', async () => {
        const opened = [];
        const lampa = {
            online: () => [{ name: 'Xiaomi' }],
            open: async movie => {
                opened.push(movie.id);
                return { device: 'Xiaomi', status: 'opened' };
            },
        };
        const { m, sent, subscribed } = setup('telegram.0', lampa);
        m.watch();
        assert.deepStrictEqual(subscribed, ['telegram.0.communicate.request']);
        assert.strictEqual(await m.onForeignState('telegram.0.communicate.request', { val: '[Alex]hello', ack: true }), false);
        assert.strictEqual(
            await m.onForeignState('telegram.0.communicate.request', { val: '[Alex]movieswipe:lampa:kp-1', ack: true }),
            true,
        );
        assert.strictEqual(
            await m.onForeignState('telegram.0.communicate.request', { val: '[Alex]movieswipe:lampa:kp-2', ack: false }),
            false,
            'a command (ack: false) is no received message',
        );
        assert.deepStrictEqual(opened, ['kp-1']);
        assert.deepStrictEqual(sent[0].message, {
            user: 'Alex',
            answerCallbackQuery: { text: 'Lampa «Xiaomi» открывает Дюна', showAlert: false },
        });
        const offline = setup('telegram.0', { online: () => [] });
        offline.m.watch();
        await offline.m.onForeignState('telegram.0.communicate.request', { val: '[Alex]movieswipe:lampa:kp-1', ack: true });
        assert.strictEqual(offline.sent[0].message.answerCallbackQuery.text, 'Ни одно устройство Lampa не в сети');
    });
});
