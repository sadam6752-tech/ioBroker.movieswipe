'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Extras, pickVideos, pickProviders, languageOf } = require('../lib/extras');
const { Digest, nextRun } = require('../lib/digest');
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

    it('first run: the best of the last years; then only titles new since the last digest', async () => {
        let ids = ['a', 'b'];
        const ranked = [];
        const sent = [];
        const search = {
            run: async (op, args, exclude) => {
                if (op === 'ids') return ids;
                if (op === 'search') return { movies: [{ id: 'a' }, { id: 'b' }] };
                if (op === 'rank') {
                    ranked.push({ ids: args.ids, exclude, taste: args.tasteIds });
                    return {
                        total: args.ids.length,
                        movies: args.ids.map(id => ({
                            id,
                            title: `T${id}`,
                            year: 2026,
                            rating: 7.5,
                            genres: ['drama'],
                        })),
                    };
                }
            },
        };
        const adapter = fakeAdapter();
        const make = () =>
            new Digest(adapter, dir, {
                search,
                excluded: () => ['x'],
                tasteIds: () => ['w'],
                send: async text => sent.push(text),
                language: () => 'ru',
            });
        const d = make();
        await d.run();
        assert.deepStrictEqual(ranked[0], { ids: ['a', 'b'], exclude: ['x'], taste: ['w'] });
        assert.strictEqual(sent[0], '🍿 Новое в MovieSwipe:\n• Ta (2026) ★ 7.5 · drama\n• Tb (2026) ★ 7.5 · drama');
        assert.strictEqual(adapter.states['household.digest'], sent[0]);

        ids = ['a', 'b', 'c'];
        const again = make(); // the ids of the last run come from the file
        const fresh = await again.newTitles();
        assert.deepStrictEqual(ranked[1].ids, ['c']);
        assert.strictEqual(fresh.first, false);
        await again.run();
        ids = ['a', 'b', 'c'];
        const none = make();
        assert.deepStrictEqual((await none.newTitles()).movies, []);
    });
});
