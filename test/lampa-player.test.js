'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { LampaPlayer, findLocal, deviceKey, NAMES } = require('../lib/lampa-player');
const { LampaBridge } = require('../lib/lampa-bridge');
const { runCommand } = require('../lib/agent-commands');

function fakeAdapter() {
    const a = {
        objects: {},
        states: {},
        logs: [],
        log: {
            info: m => a.logs.push(m),
            debug() {},
            warn: m => a.logs.push(`warn ${m}`),
            error() {},
        },
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: t => clearTimeout(t),
        setInterval: () => 1,
        clearInterval() {},
        async setObjectNotExistsAsync(id, obj) {
            if (!a.objects[id]) {
                a.objects[id] = obj;
            }
        },
        async extendObjectAsync(id, obj) {
            a.objects[id] = { ...a.objects[id], common: { ...a.objects[id]?.common, ...obj.common } };
        },
        async setStateChangedAsync(id, val) {
            a.states[id] = val;
        },
    };
    return a;
}

const DB = [
    { id: '535341', title: 'Джентльмены', originalTitle: 'The Gentlemen', year: 2019, type: 'movie' },
    { id: '1', title: 'Другой', originalTitle: 'The Gentlemen', year: 1990, type: 'movie' },
    { id: '77', title: 'Тьма', originalTitle: 'Dark', year: 2017, type: 'tv-series' },
];

/** A local search over DB, as MovieSearch.run answers */
const search = {
    async run(op, args) {
        if (op === 'brief') {
            return DB.find(m => m.id === args.id) || null;
        }
        const words = String(args.query).split(' ');
        const movies = DB.filter(
            m =>
                words.every(w => `${m.title} ${m.originalTitle}`.toLowerCase().includes(w)) &&
                (args.yearFrom === undefined || (m.year >= args.yearFrom && m.year <= args.yearTo)),
        );
        return { total: movies.length, movies };
    },
};

const GENTLEMEN = {
    state: 'play',
    title: 'Джентльмены',
    original: 'The Gentlemen',
    year: '2020',
    type: 'movie',
    tmdb: '522627',
    poster: 'https://image.tmdb.org/t/p/w500/x.jpg',
    time: '60',
    duration: '6780',
};

describe('Lampa player', () => {
    it('device keys are ASCII names, else the Lampa id', () => {
        assert.strictEqual(deviceKey('Xiaomi TV', 'l1'), 'Xiaomi_TV');
        assert.strictEqual(deviceKey('Télé salon', 'l1'), 'Tele_salon');
        assert.strictEqual(deviceKey('ТВ', 'lk2x'), 'lk2x');
    });

    it('finds the own title by original title and year (one year off), not a series of the same name', async () => {
        const hit = await findLocal([search], {
            title: 'Джентльмены',
            originalTitle: 'The Gentlemen',
            year: 2020,
            type: 'movie',
            tmdbId: 522627,
        });
        assert.strictEqual(hit.id, '535341');
        const none = await findLocal([search], { title: 'Dark', originalTitle: 'Dark', year: 2017, type: 'movie' });
        assert.strictEqual(none, null);
        const tv = await findLocal([search], { title: 'Тьма', originalTitle: 'Dark', year: 2017, type: 'tv' });
        assert.strictEqual(tv.id, '77');
    });

    it('writes states, and marks a movie watched once at the share', async () => {
        const adapter = fakeAdapter();
        const marked = [];
        const player = new LampaPlayer(adapter, {
            watchedPercent: 90,
            find: item => findLocal([search], item),
            markWatched: async m => {
                marked.push(m.id);
                return true;
            },
        });
        await player.init();
        const dev = { id: 'l1', name: 'Xiaomi' };
        await player.update(dev, GENTLEMEN, 1000);
        const s = adapter.states;
        assert.strictEqual(s['lampa.player.Xiaomi.state'], 'play');
        assert.strictEqual(s['lampa.player.Xiaomi.title'], 'Джентльмены');
        assert.strictEqual(s['lampa.player.Xiaomi.movieId'], '535341');
        assert.strictEqual(s['lampa.player.Xiaomi.tmdbId'], 522627);
        assert.strictEqual(s['lampa.player.Xiaomi.percent'], 1);
        assert.strictEqual(s['lampa.player.playing'], true);
        assert.strictEqual(s['lampa.player.device'], 'Xiaomi');
        assert.strictEqual(adapter.objects['lampa.player.Xiaomi.state'].common.role, 'media.state');
        assert.deepStrictEqual(adapter.objects['lampa.player.Xiaomi.title'].common.name, NAMES.title);

        await player.update(dev, { ...GENTLEMEN, state: 'pause', time: '3000' }, 2000);
        assert.strictEqual(s['lampa.player.Xiaomi.state'], 'pause');
        assert.strictEqual(s['lampa.player.playing'], false);
        assert.deepStrictEqual(marked, []);

        await player.update(dev, { ...GENTLEMEN, time: '6200' }, 3000);
        await player.update(dev, { ...GENTLEMEN, state: 'stop', time: '6700' }, 4000);
        assert.deepStrictEqual(marked, ['535341']);
        assert.strictEqual(s['lampa.player.Xiaomi.percent'], 99);
        assert.ok(adapter.logs.some(l => /watched to 91 %, marked watched/.test(l)));

        assert.deepStrictEqual(player.current(), [
            {
                device: 'Xiaomi',
                state: 'stop',
                title: 'Джентльмены',
                year: 2020,
                type: 'movie',
                position: 6700,
                duration: 6780,
                percent: 99,
                movieId: '535341',
            },
        ]);
    });

    it('does not mark series episodes or unknown titles, and stops a silent device', async () => {
        const adapter = fakeAdapter();
        const marked = [];
        const player = new LampaPlayer(adapter, {
            find: item => findLocal([search], item),
            markWatched: async m => marked.push(m.id),
            silentMs: 1000,
        });
        await player.init();
        // an object of 1.12.0, still a number
        adapter.objects['lampa.player.Dune.season'] = {
            type: 'state',
            common: { role: 'media.season', type: 'number', def: 0 },
        };
        await player.update(
            { id: 'l2', name: 'Dune' },
            {
                state: 'play',
                title: 'Тьма',
                original: 'Dark',
                year: '2017',
                type: 'tv',
                season: '1',
                episode: '2',
                time: '3000',
                duration: '3100',
            },
            0,
        );
        await player.update(
            { id: 'l3', name: 'PC' },
            {
                state: 'play',
                title: 'Unknown',
                original: 'Unknown',
                year: '2001',
                type: 'movie',
                time: '5900',
                duration: '6000',
            },
            0,
        );
        assert.deepStrictEqual(marked, []);
        // stateroles.md: media.season / media.episode are strings
        assert.strictEqual(adapter.states['lampa.player.Dune.episode'], '2');
        assert.strictEqual(adapter.objects['lampa.player.Dune.episode'].common.type, 'string');
        assert.strictEqual(adapter.objects['lampa.player.Dune.season'].common.type, 'string');
        assert.strictEqual(adapter.objects['lampa.player.Dune.season'].common.def, '');
        assert.strictEqual(adapter.states['lampa.player.PC.season'], '');
        assert.strictEqual(adapter.states['lampa.player.PC.movieId'], '');
        await player.checkSilent(500);
        assert.strictEqual(adapter.states['lampa.player.playing'], true);
        await player.checkSilent(5000);
        assert.strictEqual(adapter.states['lampa.player.Dune.state'], 'stop');
        assert.strictEqual(adapter.states['lampa.player.playing'], false);
    });

    it('the bridge passes player events of a device on, cleaned', async () => {
        const adapter = fakeAdapter();
        const bridge = new LampaBridge(adapter);
        const got = [];
        bridge.player = { update: (d, q) => got.push([d, q]) };
        bridge.playerEvent({ id: 'l1', name: 'Xiaomi<b>', state: 'play', title: 'A\u0000B', time: '12' });
        bridge.playerEvent({ name: 'no id' });
        assert.strictEqual(got.length, 1);
        assert.deepStrictEqual(got[0][0], { id: 'l1', name: 'Xiaomib' });
        assert.strictEqual(got[0][1].title, 'AB');
        assert.strictEqual(got[0][1].time, '12');
        // without pv the device runs an older plugin: warned once
        bridge.playerEvent({ id: 'l1', name: 'Xiaomi', state: 'pause', pv: '2' });
        bridge.playerEvent({ id: 'l1', name: 'Xiaomi', state: 'play' });
        assert.strictEqual(adapter.logs.filter(l => /older MovieSwipe plugin/.test(l)).length, 1);
        bridge.stop();
    });

    it('agents get nowPlaying', async () => {
        const answer = await runCommand('nowPlaying', {}, { lampaPlayer: { current: () => [{ device: 'TV' }] } });
        assert.deepStrictEqual(answer, { devices: [{ device: 'TV' }] });
        await assert.rejects(runCommand('nowPlaying', {}, {}), /switched off/);
    });

    it('the plugin sends player events (start, pause, progress, stop) to /lampa/player', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'www', 'lampa-plugin', 'movieswipe-lampa.js'),
            'utf8',
        );
        const requests = [];
        const listeners = { player: {}, video: {} };
        const follow = kind => (ev, fn) => (listeners[kind][ev] = fn);
        const store = { movieswipe_device: 'Xiaomi', movieswipe_id: 'l1' };
        let clock = 100000;
        const sandbox = {
            window: { appready: true },
            Date: { now: () => clock },
            setTimeout: () => 0,
            clearTimeout() {},
            XMLHttpRequest: function () {
                this.open = (m, url) => requests.push(url);
                this.send = () => {};
            },
            Lampa: {
                Storage: { get: (k, d) => (k in store ? store[k] : d), set() {}, listener: { follow() {} } },
                Platform: { get: () => 'android' },
                Player: { listener: { follow: follow('player') } },
                PlayerVideo: { listener: { follow: follow('video') } },
                Activity: {
                    // an online source: its page has the card as movie, the player gets the name of the voice-over
                    active: () => activity,
                },
                Listener: { follow() {} },
            },
        };
        const activity = {
            component: 'online',
            movie: {
                id: 522627,
                title: 'Джентльмены',
                original_title: 'The Gentlemen',
                release_date: '2020-01-01',
                poster_path: '/x.jpg',
            },
        };
        sandbox.window.Lampa = sandbox.Lampa;
        vm.runInNewContext(source, sandbox);
        const player = () =>
            requests.filter(u => u.includes('/lampa/player?')).map(u => new URL(u, 'http://x').searchParams);
        listeners.player.start({ url: 'http://v', title: 'Дублированный', timeline: { time: 0, duration: 0 } });
        listeners.video.timeupdate({ duration: 6780, current: 10 });
        clock += 31000;
        listeners.video.timeupdate({ duration: 6780, current: 41 });
        listeners.video.pause({});
        listeners.player.destroy({});
        const sent = player();
        assert.deepStrictEqual(
            sent.map(p => p.get('state')),
            ['play', 'play', 'pause', 'stop'],
        );
        assert.strictEqual(sent[0].get('tmdb'), '522627');
        assert.strictEqual(sent[0].get('original'), 'The Gentlemen');
        assert.strictEqual(sent[0].get('year'), '2020');
        assert.strictEqual(sent[0].get('type'), 'movie');
        assert.strictEqual(sent[0].get('name'), 'Xiaomi');
        assert.strictEqual(sent[0].get('poster'), 'https://image.tmdb.org/t/p/w500/x.jpg');
        assert.strictEqual(sent[1].get('time'), '41');
        assert.strictEqual(sent[1].get('duration'), '6780');
        assert.strictEqual(sent[0].get('title'), 'Джентльмены');

        // no card anywhere: the TMDB id of the time code key, and not the voice-over name
        delete activity.movie;
        listeners.player.start({
            title: 'Dragon Money Studio',
            timeline: { card: 'tv_1399', time: 5, duration: 3000 },
        });
        const last = player().pop();
        assert.strictEqual(last.get('title'), '');
        assert.strictEqual(last.get('tmdb'), '1399');
        assert.strictEqual(last.get('type'), 'tv');

        // a YouTube trailer (ours or the trailer button of Lampa) is not followed
        listeners.player.destroy({});
        const before = player().length;
        listeners.player.start({ url: 'https://www.youtube.com/watch?v=abc', title: 'Trailer', youtube: true });
        listeners.video.timeupdate({ duration: 120, current: 10 });
        listeners.player.destroy({});
        assert.strictEqual(player().length, before);
    });

    it('a playback without any title is not followed', async () => {
        const adapter = fakeAdapter();
        const player = new LampaPlayer(adapter, { find: async () => null, markWatched: async () => {} });
        await player.init();
        await player.update({ id: 'l9', name: 'Box' }, { state: 'play', title: '', time: '10', duration: '120' }, 0);
        assert.strictEqual(adapter.states['lampa.player.Box.state'], undefined);
        assert.strictEqual(player.current().length, 0);
    });
});
