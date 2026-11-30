'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { countryCode, countryCodes, withoutPlaceholder } = require('../lib/countries');

const ROOT = path.join(__dirname, '..');
const CYRILLIC = /[Ѐ-ӿ]/;

describe('languages', () => {
    it('the Lampa plugin has every text in the nine languages of Lampa and no Russian outside them', () => {
        const source = fs.readFileSync(path.join(ROOT, 'www', 'lampa-plugin', 'movieswipe-lampa.js'), 'utf8');
        const block = source.match(/var TEXTS = (\{[\s\S]*?\n {4}\});/);
        assert.ok(block, 'TEXTS block');
        const texts = vm.runInNewContext(`(${block[1]})`);
        for (const [key, langs] of Object.entries(texts)) {
            assert.deepStrictEqual(
                Object.keys(langs).sort(),
                ['be', 'bg', 'cs', 'en', 'he', 'pt', 'ru', 'uk', 'zh'],
                key,
            );
        }
        const rest = source.replace(block[0], '').replace(/\.replace\(\/ё\/g, 'е'\)/g, '');
        assert.strictEqual(CYRILLIC.test(rest), false);
    });

    it('adapter code has no Russian text except data it has to read', () => {
        // allowed: the Russian names PoiskKino sends (genres, countries, its error texts), "ё" folding, ru/uk names
        const allowed = [
            /^'?[а-яё\- ]+'?: '[a-z-]+',$/, // genre names of PoiskKino
            /includes\('[а-яё ]+'\)/, // error texts of PoiskKino
            /^\/\/ (PoiskKino answers in Russian|'суточный лимит')/,
            /\.replace\(\/ё\/g, 'е'\)/,
            /^(ru|uk): '/,
            /"ё" as "е"/, // the comment that explains the folding
        ];
        const files = [
            'main.js',
            'scripts/poiskkino-sync.cjs',
            ...fs.readdirSync(path.join(ROOT, 'lib')).map(f => `lib/${f}`),
        ];
        const bad = [];
        for (const f of files) {
            if (f === 'lib/countries.js') {
                continue; // spellings of countries in eleven languages
            }
            fs.readFileSync(path.join(ROOT, f), 'utf8')
                .split('\n')
                .forEach((line, i) => {
                    const t = line.trim();
                    if (CYRILLIC.test(t) && !allowed.some(re => re.test(t))) {
                        bad.push(`${f}:${i + 1}: ${t}`);
                    }
                });
        }
        assert.deepStrictEqual(bad, []);
    });

    it('countries are codes; every spelling of the old databases maps to them', () => {
        assert.strictEqual(countryCode('США'), 'US');
        assert.strictEqual(countryCode('Germany'), 'DE');
        assert.strictEqual(countryCode('Deutschland'), 'DE');
        assert.strictEqual(countryCode('kr'), 'KR');
        assert.strictEqual(countryCode('Atlantis'), null);
        assert.deepStrictEqual(countryCodes(['Великобритания', 'UK', 'Atlantis']), ['GB', 'other']);
        assert.deepStrictEqual(countryCodes([]), ['other']);
        assert.strictEqual(withoutPlaceholder('Неизвестно'), '');
        assert.strictEqual(withoutPlaceholder('Guy Ritchie'), 'Guy Ritchie');
    });

    it('the seed databases hold country codes and no Russian placeholders', () => {
        for (const file of ['movies.json']) {
            const db = JSON.parse(fs.readFileSync(path.join(ROOT, 'www', 'data', file), 'utf8'));
            for (const m of db.movies) {
                for (const c of m.countries) {
                    assert.ok(countryCode(c) === c, `${m.id}: ${c}`);
                }
                assert.notStrictEqual(m.director, 'Неизвестно');
            }
        }
    });

    it('the built web app speaks the eleven languages of ioBroker', () => {
        const assets = path.join(ROOT, 'www', 'assets');
        const bundle = fs
            .readdirSync(assets)
            .filter(f => f.endsWith('.js'))
            .map(f => fs.readFileSync(path.join(assets, f), 'utf8'))
            .join('');
        for (const name of [
            'English',
            'Deutsch',
            'Русский',
            'Português',
            'Nederlands',
            'Français',
            'Italiano',
            'Español',
            'Polski',
            'Українська',
            '简体中文',
        ]) {
            assert.ok(bundle.includes(name), name);
        }
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'www', 'manifest.webmanifest'), 'utf8'));
        assert.strictEqual(CYRILLIC.test(`${manifest.name} ${manifest.description}`), false);
    });
});
