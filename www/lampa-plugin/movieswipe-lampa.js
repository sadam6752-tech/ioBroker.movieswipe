/*
 * MovieSwipe plugin for Lampa (ioBroker.movieswipe).
 * Add it in Lampa: Settings -> Extensions -> Add plugin -> http://<ioBroker>:<port>/lampa.js
 * The AI agent (ioBroker.pi-agent) can then open the card of a suggested title on this device, and the adapter keeps
 * watch progress, bookmarks, watched lists and search history the same on all devices (Settings -> MovieSwipe).
 * Plain ES5: Lampa also runs in old WebViews of TVs and players.
 */
(function () {
    'use strict';

    if (window.movieswipe_lampa) return;
    window.movieswipe_lampa = true;

    var BASE = '__MOVIESWIPE_BASE__';
    var current = null;
    var failures = 0;

    function storage(key, def) {
        try {
            return Lampa.Storage.get(key, def);
        } catch (e) {
            return def;
        }
    }

    function deviceId() {
        var id = storage('movieswipe_id', '');
        if (!id) {
            id = 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            Lampa.Storage.set('movieswipe_id', id);
        }
        return id;
    }

    function platform() {
        try {
            return Lampa.Platform.get() || '';
        } catch (e) {
            return '';
        }
    }

    function get(url, timeout, ok, fail) {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.timeout = timeout;
        xhr.onload = function () {
            if (xhr.status >= 200 && xhr.status < 300) {
                var json = null;
                try {
                    json = JSON.parse(xhr.responseText);
                } catch (e) {
                    json = null;
                }
                ok(json);
            } else if (fail) fail();
        };
        xhr.onerror = function () {
            if (fail) fail();
        };
        xhr.ontimeout = xhr.onerror;
        xhr.onabort = xhr.onerror;
        xhr.send();
        return xhr;
    }

    function report(cmd, status, title, message) {
        get(
            BASE + '/lampa/result?cmd=' + encodeURIComponent(cmd) + '&status=' + encodeURIComponent(status) +
                '&title=' + encodeURIComponent(title || '') + '&message=' + encodeURIComponent(message || ''),
            10000,
            function () {},
            null
        );
    }

    function norm(s) {
        return String(s || '')
            .toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[\s.,:;!?'"«»()\[\]\-–—&·]+/g, '');
    }

    function yearOf(item) {
        return parseInt(String(item.release_date || item.first_air_date || '').slice(0, 4), 10) || 0;
    }

    /** The best search result for the command, or null */
    function choose(res, c) {
        var list = [];
        var add = function (part, type) {
            if (part && part.results) {
                for (var i = 0; i < part.results.length; i++) list.push({ item: part.results[i], type: type });
            }
        };
        add(res && res.movie, 'movie');
        add(res && res.tv, 'tv');

        var names = [norm(c.originalTitle), norm(c.title)];
        var best = null;
        var bestScore = 0;
        for (var i = 0; i < list.length; i++) {
            var it = list[i].item;
            // the exact TMDB title (the MovieSwipe web app knows it for its TMDB titles)
            if (c.tmdbId && String(it.id) === String(c.tmdbId) && (list[i].type === 'tv') === !!c.series) return it;
            var titles = [norm(it.original_title), norm(it.original_name), norm(it.title), norm(it.name)];
            var titleMatch = false;
            for (var a = 0; a < titles.length; a++) {
                if (titles[a] && (titles[a] === names[0] || titles[a] === names[1])) titleMatch = true;
            }
            var diff = c.year ? Math.abs(yearOf(it) - c.year) : 0;
            if (!titleMatch || diff > 1) continue;
            var score = 10 - diff * 3 + ((list[i].type === 'tv') === !!c.series ? 2 : 0) - i * 0.01;
            if (score > bestScore) {
                bestScore = score;
                best = it;
            }
        }
        return best;
    }

    function search(query, done) {
        if (!query) return done(null);
        Lampa.Api.search({ query: encodeURIComponent(query) }, function (res) {
            done(res || null);
        });
    }

    function openCard(card, series) {
        card.source = 'tmdb';
        if (Lampa.Router && Lampa.Router.call) {
            Lampa.Router.call('full', card);
        } else {
            Lampa.Activity.push({
                url: '',
                component: 'full',
                id: card.id,
                method: series ? 'tv' : 'movie',
                card: card,
                source: 'tmdb'
            });
        }
    }

    function label(c) {
        return c.title + (c.year ? ' (' + c.year + ')' : '');
    }

    /** Opens the TMDB card by its id when the search did not return it */
    function openById(c) {
        var card = { id: c.tmdbId, source: 'tmdb' };
        var year = c.year ? String(c.year) : '';
        if (c.series) {
            card.name = c.title;
            card.original_name = c.originalTitle || c.title;
            card.first_air_date = year;
        } else {
            card.title = c.title;
            card.original_title = c.originalTitle || c.title;
            card.release_date = year;
        }
        Lampa.Activity.push({
            url: '',
            component: 'full',
            id: c.tmdbId,
            method: c.series ? 'tv' : 'movie',
            card: card,
            source: 'tmdb'
        });
    }

    function open(c) {
        var queries = [c.originalTitle, c.title];
        var step = function (n) {
            if (n >= queries.length) {
                if (c.tmdbId) {
                    try {
                        Lampa.Noty.show('MovieSwipe: ' + label(c));
                        openById(c);
                        report(c.cmd, 'opened', c.title);
                    } catch (e) {
                        report(c.cmd, 'error', c.title, e && e.message);
                    }
                    return;
                }
                try {
                    Lampa.Noty.show(tr('noMatch', { title: c.title }));
                    Lampa.Search.open({ input: c.title || c.originalTitle });
                    report(c.cmd, 'search', c.title);
                } catch (e) {
                    report(c.cmd, 'error', c.title, e && e.message);
                }
                return;
            }
            if (!queries[n] || (n > 0 && queries[n] === queries[0])) return step(n + 1);
            search(queries[n], function (res) {
                var card = choose(res, c);
                if (!card) return step(n + 1);
                try {
                    Lampa.Noty.show('MovieSwipe: ' + label(c));
                    var series = !!card.original_name && !card.original_title;
                    openCard(card, series);
                    report(c.cmd, 'opened', card.title || card.name);
                } catch (e) {
                    report(c.cmd, 'error', c.title, e && e.message);
                }
            });
        };
        step(0);
    }

    /** Plays a YouTube trailer as the trailer button of a card does: the YouTube app on Android, else the player */
    function trailer(c) {
        var url = 'https://www.youtube.com/watch?v=' + c.key;
        try {
            if (Lampa.Platform.is('android') && Lampa.Storage.field('player_launch_trailers') == 'youtube' && Lampa.Android) {
                Lampa.Android.openYoutube(c.key);
                report(c.cmd, 'youtube', c.title);
                return;
            }
            Lampa.Player.play({ id: c.key, title: c.title || 'Trailer', url: url, youtube: true });
            report(c.cmd, 'playing', c.title);
        } catch (e) {
            report(c.cmd, 'error', c.title, String((e && e.message) || e));
        }
    }

    function handle(commands) {
        for (var i = 0; i < commands.length; i++) {
            var c = commands[i];
            if (c && c.action === 'open') open(c);
            if (c && c.action === 'trailer') trailer(c);
            // another device changed the synced data
            if (c && c.action === 'sync' && syncKey()) scheduleSync(300);
        }
    }

    /* ---------- Sync of Lampa data between devices (lib/lampa-sync.js) ---------- */

    var EMBED_KEY = '__MOVIESWIPE_KEY__';
    var SYNC_DEBOUNCE_MS = 5000;
    var SYNC_PERIOD_MS = 10 * 60 * 1000;
    var SYNC_TIMEOUT_MS = 120000;
    var LIST_LIMIT = 3000;
    var SYNC_GROUPS = ['timeline', 'favorite', 'viewed', 'search', 'plugins'];
    var GROUP_OF = {
        timeline: 'timeline',
        favorite: 'favorite',
        cards: 'favorite',
        online_view: 'viewed',
        torrents_view: 'viewed',
        search_history: 'search',
        plugins: 'plugins'
    };
    /** Lampa refuses these plugins itself (core/plugins.js); plugins_blacklist adds the list of CUB */
    var PLUGIN_BLACKLIST = [
        'lipp.xyz',
        'llpp.xyz',
        'scabrum.github.io',
        'bylampa.github.io',
        'tinyurl.com',
        't.me/',
        '4pda.',
        'teletype.in',
        'yotube.com'
    ];
    var LISTS = ['online_view', 'torrents_view', 'search_history'];
    var FAV_TYPES = ['like', 'wath', 'book', 'history', 'look', 'viewed', 'scheduled', 'continued', 'thrown'];
    /* ---------- Texts in the languages of Lampa (another language falls back to English) ---------- */

    var TEXTS = {
        noMatch: { ru: "MovieSwipe: точного совпадения нет, ищу «{title}»", en: "MovieSwipe: no exact match, searching for “{title}”", uk: "MovieSwipe: точного збігу немає, шукаю «{title}»", be: "MovieSwipe: дакладнага супадзення няма, шукаю «{title}»", zh: "MovieSwipe：没有完全匹配，正在搜索“{title}”", pt: "MovieSwipe: sem correspondência exata, a procurar “{title}”", bg: "MovieSwipe: няма точно съвпадение, търся „{title}“", cs: "MovieSwipe: žádná přesná shoda, hledám „{title}“", he: "MovieSwipe: אין התאמה מדויקת, מחפש \"{title}\"" },
        modeBoth: { ru: "Отправлять и принимать", en: "Send and receive", uk: "Надсилати й отримувати", be: "Адпраўляць і атрымліваць", zh: "发送和接收", pt: "Enviar e receber", bg: "Изпращане и получаване", cs: "Odesílat a přijímat", he: "שליחה וקבלה" },
        modeSend: { ru: "Только отправлять", en: "Only send", uk: "Лише надсилати", be: "Толькі адпраўляць", zh: "仅发送", pt: "Só enviar", bg: "Само изпращане", cs: "Pouze odesílat", he: "שליחה בלבד" },
        modeReceive: { ru: "Только принимать", en: "Only receive", uk: "Лише отримувати", be: "Толькі атрымліваць", zh: "仅接收", pt: "Só receber", bg: "Само получаване", cs: "Pouze přijímat", he: "קבלה בלבד" },
        modeOff: { ru: "Не синхронизировать", en: "Do not sync", uk: "Не синхронізувати", be: "Не сінхранізаваць", zh: "不同步", pt: "Não sincronizar", bg: "Без синхронизиране", cs: "Nesynchronizovat", he: "ללא סנכרון" },
        restart: { ru: "MovieSwipe: плагин включён, перезапустите Lampa", en: "MovieSwipe: plugin switched on, restart Lampa", uk: "MovieSwipe: плагін увімкнено, перезапустіть Lampa", be: "MovieSwipe: плагін уключаны, перазапусціце Lampa", zh: "MovieSwipe：插件已启用，请重启 Lampa", pt: "MovieSwipe: plugin ligado, reinicie o Lampa", bg: "MovieSwipe: плъгинът е включен, рестартирайте Lampa", cs: "MovieSwipe: plugin zapnut, restartujte Lampa", he: "MovieSwipe: התוסף הופעל, יש להפעיל מחדש את Lampa" },
        newPlugin: { ru: "Новый плагин от {device}: {name} — включить?", en: "New plugin from {device}: {name} — switch it on?", uk: "Новий плагін від {device}: {name} — увімкнути?", be: "Новы плагін ад {device}: {name} — уключыць?", zh: "来自 {device} 的新插件：{name} — 要启用吗？", pt: "Novo plugin de {device}: {name} — ligar?", bg: "Нов плъгин от {device}: {name} — да се включи ли?", cs: "Nový plugin z {device}: {name} — zapnout?", he: "תוסף חדש מ-{device}: {name} — להפעיל?" },
        otherDevice: { ru: "другого устройства", en: "another device", uk: "іншого пристрою", be: "іншай прылады", zh: "另一台设备", pt: "outro dispositivo", bg: "друго устройство", cs: "jiného zařízení", he: "מכשיר אחר" },
        enable: { ru: "Включить", en: "Switch on", uk: "Увімкнути", be: "Уключыць", zh: "启用", pt: "Ligar", bg: "Включване", cs: "Zapnout", he: "הפעלה" },
        notNow: { ru: "Не сейчас", en: "Not now", uk: "Не зараз", be: "Не цяпер", zh: "以后再说", pt: "Agora não", bg: "Не сега", cs: "Teď ne", he: "לא עכשיו" },
        later: { ru: "Его можно включить позже в Настройки → Расширения", en: "You can switch it on later under Settings → Extensions", uk: "Його можна ввімкнути пізніше в Налаштування → Розширення", be: "Яго можна ўключыць пазней у Налады → Пашырэнні", zh: "稍后可在 设置 → 扩展 中启用", pt: "Pode ligá-lo mais tarde em Definições → Extensões", bg: "Можете да го включите по-късно в Настройки → Разширения", cs: "Zapnout ho můžete později v Nastavení → Rozšíření", he: "אפשר להפעיל אותו מאוחר יותר בהגדרות → הרחבות" },
        newPluginNoty: { ru: "MovieSwipe: новый плагин {name} — включить в Настройки → Расширения", en: "MovieSwipe: new plugin {name} — switch it on under Settings → Extensions", uk: "MovieSwipe: новий плагін {name} — увімкніть у Налаштування → Розширення", be: "MovieSwipe: новы плагін {name} — уключыце ў Налады → Пашырэнні", zh: "MovieSwipe：新插件 {name} — 请在 设置 → 扩展 中启用", pt: "MovieSwipe: novo plugin {name} — ligue-o em Definições → Extensões", bg: "MovieSwipe: нов плъгин {name} — включете го в Настройки → Разширения", cs: "MovieSwipe: nový plugin {name} — zapněte ho v Nastavení → Rozšíření", he: "MovieSwipe: תוסף חדש {name} — אפשר להפעיל בהגדרות → הרחבות" },
        cub: { ru: "MovieSwipe: вход в CUB — закладки и тайм-коды синхронизирует CUB, не MovieSwipe", en: "MovieSwipe: signed in to CUB — CUB syncs bookmarks and time codes, not MovieSwipe", uk: "MovieSwipe: вхід у CUB — закладки й тайм-коди синхронізує CUB, а не MovieSwipe", be: "MovieSwipe: уваход у CUB — закладкі і тайм-коды сінхранізуе CUB, не MovieSwipe", zh: "MovieSwipe：已登录 CUB — 书签和播放进度由 CUB 同步，而不是 MovieSwipe", pt: "MovieSwipe: sessão iniciada no CUB — o CUB sincroniza marcadores e tempos, não o MovieSwipe", bg: "MovieSwipe: вход в CUB — CUB синхронизира отметките и времената, не MovieSwipe", cs: "MovieSwipe: přihlášeno do CUB — záložky a časové značky synchronizuje CUB, ne MovieSwipe", he: "MovieSwipe: מחובר ל-CUB — CUB מסנכרן סימניות וזמני צפייה, לא MovieSwipe" },
        updated: { ru: "MovieSwipe: данные синхронизации обновлены", en: "MovieSwipe: sync data updated", uk: "MovieSwipe: дані синхронізації оновлено", be: "MovieSwipe: даныя сінхранізацыі абноўлены", zh: "MovieSwipe：同步数据已更新", pt: "MovieSwipe: dados de sincronização atualizados", bg: "MovieSwipe: данните за синхронизация са обновени", cs: "MovieSwipe: data synchronizace aktualizována", he: "MovieSwipe: נתוני הסנכרון עודכנו" },
        deviceName: { ru: "Имя устройства", en: "Device name", uk: "Назва пристрою", be: "Імя прылады", zh: "设备名称", pt: "Nome do dispositivo", bg: "Име на устройството", cs: "Název zařízení", he: "שם המכשיר" },
        deviceNameDesc: { ru: "Как это устройство называют MovieSwipe и ИИ-агент, например «ТВ гостиная» или «Dune»", en: "What MovieSwipe and the AI agent call this device, for example “Living room TV” or “Dune”", uk: "Як цей пристрій називають MovieSwipe і ШІ-агент, наприклад «ТБ вітальня» або «Dune»", be: "Як гэтую прыладу называюць MovieSwipe і ШІ-агент, напрыклад «ТВ гасцёўня» або «Dune»", zh: "MovieSwipe 和 AI 助手对此设备的称呼，例如“客厅电视”或“Dune”", pt: "Como o MovieSwipe e o agente de IA chamam este dispositivo, por exemplo “TV da sala” ou “Dune”", bg: "Как MovieSwipe и AI агентът наричат това устройство, например „ТВ хол“ или „Dune“", cs: "Jak toto zařízení nazývá MovieSwipe a AI agent, například „TV obývák“ nebo „Dune“", he: "איך MovieSwipe וסוכן ה-AI קוראים למכשיר הזה, למשל \"טלוויזיה בסלון\" או \"Dune\"" },
        syncKey: { ru: "Ключ синхронизации", en: "Sync key", uk: "Ключ синхронізації", be: "Ключ сінхранізацыі", zh: "同步密钥", pt: "Chave de sincronização", bg: "Ключ за синхронизация", cs: "Synchronizační klíč", he: "מפתח סנכרון" },
        syncKeyDesc: { ru: "Ключ из настроек адаптера MovieSwipe (вкладка «Lampa sync»), один для всех устройств", en: "The key from the settings of the MovieSwipe adapter (tab “Lampa sync”), the same for all devices", uk: "Ключ із налаштувань адаптера MovieSwipe (вкладка «Lampa sync»), один для всіх пристроїв", be: "Ключ з налад адаптара MovieSwipe (укладка «Lampa sync»), адзін для ўсіх прылад", zh: "MovieSwipe 适配器设置中的密钥（“Lampa sync”选项卡），所有设备通用", pt: "A chave das definições do adaptador MovieSwipe (separador “Lampa sync”), igual para todos os dispositivos", bg: "Ключът от настройките на адаптера MovieSwipe (раздел „Lampa sync“), еднакъв за всички устройства", cs: "Klíč z nastavení adaptéru MovieSwipe (karta „Lampa sync“), stejný pro všechna zařízení", he: "המפתח מהגדרות מתאם MovieSwipe (לשונית \"Lampa sync\"), זהה לכל המכשירים" },
        timeline: { ru: "Прогресс просмотра", en: "Watch progress", uk: "Прогрес перегляду", be: "Прагрэс прагляду", zh: "观看进度", pt: "Progresso de visualização", bg: "Напредък на гледането", cs: "Průběh sledování", he: "התקדמות צפייה" },
        timelineDesc: { ru: "Тайм-коды: где остановились в фильме или серии", en: "Time codes: where you stopped in a movie or an episode", uk: "Тайм-коди: де зупинилися у фільмі чи серії", be: "Тайм-коды: дзе спыніліся ў фільме ці серыі", zh: "播放进度：电影或剧集停在何处", pt: "Tempos: onde parou num filme ou episódio", bg: "Времена: докъде сте стигнали във филм или епизод", cs: "Časové značky: kde jste skončili ve filmu nebo epizodě", he: "זמני צפייה: היכן עצרתם בסרט או בפרק" },
        favorite: { ru: "Закладки и история", en: "Bookmarks and history", uk: "Закладки й історія", be: "Закладкі і гісторыя", zh: "书签和历史", pt: "Marcadores e histórico", bg: "Отметки и история", cs: "Záložky a historie", he: "סימניות והיסטוריה" },
        favoriteDesc: { ru: "Нравится, позже, закладки, история и отметки", en: "Likes, later, bookmarks, history and marks", uk: "Подобається, пізніше, закладки, історія й позначки", be: "Падабаецца, пазней, закладкі, гісторыя і адзнакі", zh: "喜欢、稍后观看、书签、历史和标记", pt: "Gostos, mais tarde, marcadores, histórico e marcas", bg: "Харесани, по-късно, отметки, история и маркировки", cs: "Oblíbené, později, záložky, historie a značky", he: "אהבתי, מאוחר יותר, סימניות, היסטוריה וסימונים" },
        viewed: { ru: "Просмотренное", en: "Watched", uk: "Переглянуте", be: "Прагледжанае", zh: "已观看", pt: "Visto", bg: "Гледани", cs: "Zhlédnuté", he: "נצפו" },
        viewedDesc: { ru: "Отметки просмотренного онлайн и в торрентах", en: "Watched marks of online sources and torrents", uk: "Позначки переглянутого онлайн і в торентах", be: "Адзнакі прагледжанага анлайн і ў торэнтах", zh: "在线源和种子的已观看标记", pt: "Marcas de visto das fontes online e torrents", bg: "Маркировки за гледано онлайн и в торенти", cs: "Značky zhlédnutí online zdrojů a torrentů", he: "סימוני צפייה של מקורות מקוונים וטורנטים" },
        search: { ru: "История поиска", en: "Search history", uk: "Історія пошуку", be: "Гісторыя пошуку", zh: "搜索历史", pt: "Histórico de pesquisa", bg: "История на търсенето", cs: "Historie hledání", he: "היסטוריית חיפוש" },
        searchDesc: { ru: "Что искали в Lampa", en: "What was searched in Lampa", uk: "Що шукали в Lampa", be: "Што шукалі ў Lampa", zh: "在 Lampa 中搜索过的内容", pt: "O que foi pesquisado no Lampa", bg: "Какво е търсено в Lampa", cs: "Co se hledalo v Lampa", he: "מה חיפשו ב-Lampa" },
        plugins: { ru: "Плагины", en: "Plugins", uk: "Плагіни", be: "Плагіны", zh: "插件", pt: "Plugins", bg: "Плъгини", cs: "Pluginy", he: "תוספים" },
        pluginsDesc: { ru: "Новые плагины других устройств приходят выключенными, Lampa спрашивает, включить ли", en: "New plugins of other devices arrive switched off, Lampa asks whether to switch them on", uk: "Нові плагіни інших пристроїв приходять вимкненими, Lampa питає, чи ввімкнути", be: "Новыя плагіны іншых прылад прыходзяць выключанымі, Lampa пытаецца, ці ўключыць", zh: "其他设备的新插件以关闭状态到达，Lampa 会询问是否启用", pt: "Novos plugins de outros dispositivos chegam desligados, o Lampa pergunta se os deve ligar", bg: "Новите плъгини от други устройства пристигат изключени, Lampa пита дали да се включат", cs: "Nové pluginy z jiných zařízení přicházejí vypnuté, Lampa se zeptá, zda je zapnout", he: "תוספים חדשים ממכשירים אחרים מגיעים כבויים, ו-Lampa שואלת אם להפעיל אותם" }
    };

    /** A text in the language of Lampa; {name} placeholders are filled from vars */
    function tr(key, vars) {
        var lang = "en";
        try {
            lang = String(Lampa.Storage.get("language", "en") || "en");
        } catch (e) {
            // English
        }
        var all = TEXTS[key] || {};
        var text = all[lang] || all.en || key;
        for (var name in vars || {}) {
            if (Object.prototype.hasOwnProperty.call(vars, name)) text = text.split("{" + name + "}").join(vars[name]);
        }
        return text;
    }

    function modeNames() {
        return { both: tr("modeBoth"), send: tr("modeSend"), receive: tr("modeReceive"), off: tr("modeOff") };
    }
    var syncState = {
        busy: false,
        again: false,
        timer: null,
        period: null,
        failures: 0,
        cats: null,
        cubWarned: false,
        resolved: [],
        resolving: false,
        offers: [],
        offering: false
    };

    /* ---------- Plugins: offered to the other devices, never removed or switched on without asking ---------- */

    /** The address without the key parameter (the MovieSwipe plugin carries the sync key there) */
    function pluginUrl(url) {
        url = String(url || '').replace(/^\s+|\s+$/g, '');
        if (!/^https?:\/\//i.test(url) || url.length > 500) return '';
        url = url.split('#')[0];
        var at = url.indexOf('?');
        if (at < 0) return url;
        var keep = [];
        var params = url.slice(at + 1).split('&');
        for (var i = 0; i < params.length; i++) {
            if (params[i] && params[i].split('=')[0] !== 'key') keep.push(params[i]);
        }
        return url.slice(0, at) + (keep.length ? '?' + keep.join('&') : '');
    }

    function isOwnPlugin(url) {
        return url.split('?')[0] === BASE + '/lampa.js';
    }

    function pluginBlocked(url) {
        var list = PLUGIN_BLACKLIST.concat(readList('plugins_blacklist'));
        for (var i = 0; i < list.length; i++) if (list[i] && url.indexOf(String(list[i])) >= 0) return true;
        return false;
    }

    function localPlugins() {
        try {
            if (Lampa.Plugins && Lampa.Plugins.get) return Lampa.Plugins.get();
        } catch (e) {
            // fall back to the storage
        }
        return readList('plugins');
    }

    function hasPlugin(url) {
        var list = localPlugins();
        for (var i = 0; i < list.length; i++) {
            var item = list[i];
            if (pluginUrl(typeof item == 'string' ? item : item && item.url) === url) return true;
        }
        return false;
    }

    function addPlugin(plugin) {
        try {
            if (Lampa.Plugins && Lampa.Plugins.add) {
                // with status 0 Lampa only stores it, it loads nothing
                Lampa.Plugins.add(plugin);
                return;
            }
        } catch (e) {
            // fall back to the storage
        }
        var list = readList('plugins');
        list.push(plugin);
        Lampa.Storage.set('plugins', list, true);
    }

    function enablePlugin(url) {
        var list = localPlugins();
        for (var i = 0; i < list.length; i++) {
            var item = list[i];
            if (item && typeof item == 'object' && pluginUrl(item.url) === url) {
                item.status = 1;
                try {
                    if (Lampa.Plugins && Lampa.Plugins.save) {
                        Lampa.Plugins.save(item);
                        // loads the script now, as the extensions screen of Lampa does
                        Lampa.Plugins.push(item);
                    } else {
                        Lampa.Storage.set('plugins', list, true);
                        Lampa.Noty.show(tr('restart'));
                    }
                } catch (e) {
                    try {
                        Lampa.Noty.show(tr('restart'));
                    } catch (e2) {
                        // no notice
                    }
                }
                return;
            }
        }
    }

    function playerOpen() {
        try {
            return !!(Lampa.Player && Lampa.Player.opened && Lampa.Player.opened());
        } catch (e) {
            return false;
        }
    }

    /** Asks for each plugin that arrived whether to switch it on; waits while a video plays */
    function showOffers() {
        if (syncState.offering || !syncState.offers.length) return;
        if (playerOpen() || !Lampa.Select || !Lampa.Select.show) {
            setTimeout(showOffers, 30000);
            return;
        }
        var offer = syncState.offers.shift();
        var label = offer.name || offer.url;
        var back = '';
        try {
            back = Lampa.Controller.enabled().name;
        } catch (e) {
            back = 'content';
        }
        var done = function () {
            syncState.offering = false;
            try {
                Lampa.Controller.toggle(back || 'content');
            } catch (e) {
                // nothing to restore
            }
            setTimeout(showOffers, 500);
        };
        syncState.offering = true;
        try {
            Lampa.Select.show({
                title: tr('newPlugin', { device: offer.from || tr('otherDevice'), name: label }),
                items: [
                    { title: tr('enable'), subtitle: offer.url, enable: true },
                    { title: tr('notNow'), subtitle: tr('later') }
                ],
                onSelect: function (a) {
                    if (a.enable) enablePlugin(offer.url);
                    done();
                },
                onBack: done
            });
        } catch (e) {
            syncState.offering = false;
            try {
                Lampa.Noty.show(tr('newPluginNoty', { name: label }));
            } catch (e2) {
                // no notice
            }
        }
    }

    function cardOf(item) {
        var card = item;
        try {
            if (Lampa.Utils && Lampa.Utils.clearCard) card = Lampa.Utils.clearCard(item);
        } catch (e) {
            card = item;
        }
        card.source = 'tmdb';
        return card;
    }

    /** An AI agent bookmarked a title the copy has no card for: find it on TMDB as openInLampa does */
    function resolveRequests(requests) {
        if (syncState.resolving) return;
        syncState.resolving = true;
        var step = function (n) {
            if (n >= requests.length) {
                syncState.resolving = false;
                if (syncState.resolved.length) runSync();
                return;
            }
            var r = requests[n];
            var queries = [r.originalTitle, r.title];
            var tryQuery = function (q) {
                if (q >= queries.length) {
                    syncState.resolved.push({ rid: r.rid, error: 'notFound' });
                    return step(n + 1);
                }
                if (!queries[q] || (q > 0 && queries[q] === queries[0])) return tryQuery(q + 1);
                search(queries[q], function (res) {
                    var item = choose(res, r);
                    if (!item) return tryQuery(q + 1);
                    syncState.resolved.push({ rid: r.rid, card: cardOf(item) });
                    step(n + 1);
                });
            };
            try {
                tryQuery(0);
            } catch (e) {
                step(n + 1);
            }
        };
        step(0);
    }

    function str(key, def) {
        var v = storage(key, def);
        return v === null || typeof v == 'undefined' ? def : String(v);
    }

    function syncKey() {
        var key = str('movieswipe_sync_key', '');
        if (!key && EMBED_KEY && EMBED_KEY.indexOf('__') !== 0) key = EMBED_KEY;
        return key;
    }

    function isArray(v) {
        return Object.prototype.toString.call(v) === '[object Array]';
    }

    function hasOwn(o, k) {
        return Object.prototype.hasOwnProperty.call(o, k);
    }

    /** true when the user is signed in to CUB: then Lampa syncs bookmarks and time codes itself */
    function cubSync() {
        try {
            return !!(Lampa.Account && Lampa.Account.Permit && Lampa.Account.Permit.sync);
        } catch (e) {
            return false;
        }
    }

    function groupMode(group) {
        var m = str('movieswipe_sync_' + group, 'both');
        return m === 'both' || m === 'send' || m === 'receive' || m === 'off' ? m : 'both';
    }

    function allowed(cat, dir) {
        var group = GROUP_OF[cat];
        if (syncState.cats && syncState.cats.indexOf(cat) < 0) return false;
        if ((group == 'timeline' || group == 'favorite') && cubSync()) {
            if (!syncState.cubWarned) {
                syncState.cubWarned = true;
                try {
                    Lampa.Noty.show(tr('cub'));
                } catch (e) {
                    // no notice
                }
            }
            return false;
        }
        var m = groupMode(group);
        return m == 'both' || m == dir;
    }

    function timelineKey() {
        try {
            return Lampa.Timeline.filename() || 'file_view';
        } catch (e) {
            return 'file_view';
        }
    }

    function readObject(key) {
        var v = storage(key, '{}');
        return v && typeof v == 'object' && !isArray(v) ? v : {};
    }

    function readList(key) {
        var v = storage(key, '[]');
        return isArray(v) ? v : [];
    }

    function readFavorite() {
        var d = readObject('favorite');
        for (var i = 0; i < FAV_TYPES.length; i++) if (!isArray(d[FAV_TYPES[i]])) d[FAV_TYPES[i]] = [];
        if (!isArray(d.card)) d.card = [];
        return d;
    }

    function indexOfId(list, id) {
        for (var i = 0; i < list.length; i++) if (String(list[i]) === String(id)) return i;
        return -1;
    }

    function findCard(cards, id) {
        for (var i = 0; i < cards.length; i++) if (cards[i] && String(cards[i].id) === String(id)) return cards[i];
        return null;
    }

    /** The data of a category as {key: {v, ts}} */
    function flatten(cat) {
        var out = {};
        var i, k;
        if (cat == 'timeline') {
            var tl = readObject(timelineKey());
            for (k in tl) {
                if (hasOwn(tl, k) && tl[k] && typeof tl[k] == 'object') out[k] = { v: tl[k], ts: tl[k].updated || 0 };
            }
        } else if (cat == 'favorite') {
            var d = readFavorite();
            for (i = 0; i < FAV_TYPES.length; i++) {
                var list = d[FAV_TYPES[i]];
                for (var j = 0; j < list.length; j++) {
                    out[FAV_TYPES[i] + ':' + list[j]] = { v: { type: FAV_TYPES[i], id: list[j] } };
                }
            }
        } else if (cat == 'plugins') {
            var plugins = localPlugins();
            for (i = 0; i < plugins.length; i++) {
                var p = plugins[i];
                var url = pluginUrl(typeof p == 'string' ? p : p && p.url);
                if (!url || isOwnPlugin(url) || pluginBlocked(url)) continue;
                out[url] = { v: p && p.name ? { url: url, name: String(p.name) } : { url: url } };
            }
        } else {
            var arr = readList(cat);
            for (i = 0; i < arr.length; i++) if (typeof arr[i] == 'string') out[arr[i]] = {};
        }
        return out;
    }

    /** What changed since the snapshot of the last sync, and the snapshot after sending it */
    function localChanges(snap, now) {
        var changes = {};
        var next = {};
        var cats = ['timeline', 'favorite'].concat(LISTS, ['plugins']);
        for (var c = 0; c < cats.length; c++) {
            var cat = cats[c];
            if (!allowed(cat, 'send') && !allowed(cat, 'receive')) continue;
            var cur = flatten(cat);
            var old = snap[cat] || {};
            var list = [];
            var ns = {};
            var send = allowed(cat, 'send');
            var k;
            for (k in cur) {
                if (!hasOwn(cur, k)) continue;
                if (cat == 'timeline') {
                    ns[k] = cur[k].ts;
                    if (send && (!hasOwn(old, k) || cur[k].ts > old[k])) list.push({ k: k, v: cur[k].v, ts: cur[k].ts || 1 });
                } else {
                    ns[k] = 1;
                    if (send && !hasOwn(old, k)) list.push({ k: k, v: cur[k].v, ts: now });
                }
            }
            // plugins: a removal on this device stays on this device
            if (send && cat != 'timeline' && cat != 'plugins') {
                for (k in old) if (hasOwn(old, k) && !hasOwn(cur, k)) list.push({ k: k, ts: now, del: true });
            }
            if (list.length) changes[cat] = list;
            next[cat] = ns;
            if (cat == 'favorite' && list.length) {
                var cards = [];
                var seen = {};
                var all = readFavorite().card;
                for (var i = 0; i < list.length; i++) {
                    if (list[i].del || seen[String(list[i].v.id)]) continue;
                    seen[String(list[i].v.id)] = true;
                    var card = findCard(all, list[i].v.id);
                    if (card) cards.push({ k: String(card.id), v: card, ts: now });
                }
                if (cards.length) changes.cards = cards;
            }
        }
        return { changes: changes, next: next };
    }

    /** Applies the changes of the server; with replace the local data of the category is dropped first */
    function applyChanges(changes, snap, replace) {
        var touched = {};
        var cat, i, e, k;
        var tl = null;
        var fav = null;
        var lists = {};
        var cats = ['timeline', 'favorite', 'cards'].concat(LISTS, ['plugins']);
        for (var c = 0; c < cats.length; c++) {
            cat = cats[c];
            if (!allowed(cat, 'receive')) continue;
            var list = (changes && changes[cat]) || [];
            if (!list.length && !replace) continue;
            var s = (snap[cat] = snap[cat] || {});
            if (cat == 'plugins') {
                // union only, also after a reset: nothing is removed and no status is changed
                for (i = 0; i < list.length; i++) {
                    e = list[i];
                    var url = pluginUrl(e.v && e.v.url);
                    if (e.del || !url || isOwnPlugin(url) || pluginBlocked(url)) continue;
                    s[url] = 1;
                    if (hasPlugin(url)) continue;
                    var plugin = { url: url, status: 0 };
                    if (e.v.name) plugin.name = String(e.v.name);
                    addPlugin(plugin);
                    syncState.offers.push({ url: url, name: plugin.name || '', from: e.v.from || '' });
                }
                continue;
            }
            if (cat == 'timeline') {
                tl = replace ? {} : readObject(timelineKey());
                if (replace) snap[cat] = s = {};
                for (i = 0; i < list.length; i++) {
                    e = list[i];
                    var local = tl[e.k];
                    var lts = local && typeof local == 'object' ? local.updated || 0 : 0;
                    if (local && lts >= e.ts && !replace) continue;
                    if (e.del) {
                        delete tl[e.k];
                        delete s[e.k];
                    } else {
                        tl[e.k] = e.v;
                        s[e.k] = e.v.updated || e.ts;
                    }
                }
                touched.timeline = true;
            } else if (cat == 'favorite' || cat == 'cards') {
                if (!fav) {
                    fav = readFavorite();
                    if (replace && allowed('favorite', 'receive')) {
                        for (i = 0; i < FAV_TYPES.length; i++) fav[FAV_TYPES[i]] = [];
                        fav.card = [];
                        snap.favorite = {};
                    }
                }
                s = snap[cat] = snap[cat] || {};
                for (i = 0; i < list.length; i++) {
                    e = list[i];
                    if (cat == 'cards') {
                        if (e.v && !findCard(fav.card, e.k)) fav.card.push(e.v);
                        continue;
                    }
                    var type = e.k.slice(0, e.k.indexOf(':'));
                    var id = e.v ? e.v.id : e.k.slice(type.length + 1);
                    if (!fav[type]) continue;
                    var at = indexOfId(fav[type], id);
                    if (e.del) {
                        if (at >= 0) fav[type].splice(at, 1);
                        delete s[e.k];
                    } else {
                        if (at >= 0) fav[type].splice(at, 1);
                        fav[type].unshift(id);
                        s[e.k] = 1;
                    }
                }
                touched.favorite = true;
            } else {
                var arr = replace ? [] : readList(cat);
                if (replace) snap[cat] = s = {};
                for (i = 0; i < list.length; i++) {
                    e = list[i];
                    k = indexOfId(arr, e.k);
                    if (e.del) {
                        if (k >= 0) arr.splice(k, 1);
                        delete s[e.k];
                    } else {
                        if (k < 0) arr.push(e.k);
                        s[e.k] = 1;
                    }
                }
                if (arr.length > LIST_LIMIT) arr = arr.slice(arr.length - LIST_LIMIT);
                lists[cat] = arr;
                touched[cat] = true;
            }
        }
        try {
            if (touched.timeline) {
                Lampa.Storage.set(timelineKey(), tl, true);
                if (Lampa.Timeline && Lampa.Timeline.read) Lampa.Timeline.read();
            }
            if (touched.favorite) {
                Lampa.Storage.set('favorite', fav, true);
                if (Lampa.Favorite && Lampa.Favorite.read) Lampa.Favorite.read();
            }
            for (k in lists) if (hasOwn(lists, k)) Lampa.Storage.set(k, lists[k], true);
        } catch (err) {
            // the next sync tries again
        }
    }

    function post(url, body, timeout, ok, fail) {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        xhr.timeout = timeout;
        // text/plain: no CORS preflight
        xhr.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
        xhr.onload = function () {
            var json = null;
            try {
                json = JSON.parse(xhr.responseText);
            } catch (e) {
                json = null;
            }
            if (xhr.status >= 200 && xhr.status < 300 && json) ok(json);
            else if (fail) fail(xhr.status, json);
        };
        xhr.onerror = function () {
            if (fail) fail(0, null);
        };
        xhr.ontimeout = xhr.onerror;
        xhr.send(body);
    }

    function setLocal(key, value) {
        try {
            Lampa.Storage.set(key, value, true);
        } catch (e) {
            // storage full: the next sync starts over
        }
    }

    function lampaVersion() {
        try {
            return String(Lampa.Manifest.app_version || '');
        } catch (e) {
            return '';
        }
    }

    function syncSettings() {
        var out = {};
        for (var i = 0; i < SYNC_GROUPS.length; i++) out[SYNC_GROUPS[i]] = groupMode(SYNC_GROUPS[i]);
        if (cubSync()) out.timeline = out.favorite = 'off';
        return out;
    }

    function syncFinished(retry) {
        syncState.busy = false;
        if (retry) {
            syncState.failures++;
            scheduleSync(Math.min(5 * 60000, 15000 * syncState.failures));
        } else {
            syncState.failures = 0;
            if (syncState.again) {
                syncState.again = false;
                scheduleSync(500);
            }
        }
    }

    /** One sync: send the local changes, apply those of the other devices */
    function syncStep(round, replace) {
        var epoch = str('movieswipe_sync_epoch', '');
        var since = parseInt(str('movieswipe_sync_rev', '0'), 10) || 0;
        var snap = epoch ? readObject('movieswipe_sync_snap') : {};
        var initial = str('movieswipe_sync_init', '') !== epoch;
        var now = Date.now();
        var local = epoch && !replace ? localChanges(snap, now) : { changes: {}, next: {} };
        var body = {
            key: syncKey(),
            device: deviceId(),
            name: str('movieswipe_device', ''),
            platform: platform(),
            lampa: lampaVersion(),
            epoch: epoch,
            since: replace ? 0 : since,
            initial: initial && !replace,
            changes: local.changes,
            settings: syncSettings()
        };
        var resolved = syncState.resolved.splice(0);
        if (resolved.length) body.resolved = resolved;
        post(
            BASE + '/lampa/sync',
            JSON.stringify(body),
            SYNC_TIMEOUT_MS,
            function (res) {
                if (res.cats) syncState.cats = res.cats;
                if (res.requests && res.requests.length) resolveRequests(res.requests);
                if (res.wait) return syncFinished(false);
                if (res.stale) {
                    // first sync, or the copy on ioBroker was reset
                    setLocal('movieswipe_sync_epoch', String(res.epoch));
                    setLocal('movieswipe_sync_rev', 0);
                    setLocal('movieswipe_sync_snap', {});
                    setLocal('movieswipe_sync_init', res.replace ? String(res.epoch) : '');
                    if (round >= 3) return syncFinished(true);
                    return syncStep(round + 1, !!res.replace);
                }
                var next = local.next;
                for (var c in snap) if (hasOwn(snap, c) && !hasOwn(next, c)) next[c] = snap[c];
                applyChanges(res.changes || {}, next, replace);
                if (replace) {
                    // after taking over the copy the snapshot is the local data as it is now
                    next = localChanges({}, now).next;
                }
                setLocal('movieswipe_sync_snap', next);
                if (syncState.offers.length) setTimeout(showOffers, 1000);
                setLocal('movieswipe_sync_rev', res.rev || 0);
                setLocal('movieswipe_sync_init', String(res.epoch));
                if (replace) {
                    try {
                        Lampa.Noty.show(tr('updated'));
                    } catch (e) {
                        // no notice
                    }
                }
                syncFinished(false);
            },
            function (status) {
                // 403: the sync is off in the adapter, 401: wrong key; try again later
                syncFinished(status != 401 && status != 403);
                if (status == 401 || status == 403) scheduleSync(SYNC_PERIOD_MS);
            }
        );
    }

    function runSync() {
        if (!syncKey()) return;
        if (syncState.busy) {
            syncState.again = true;
            return;
        }
        if (syncState.timer) {
            clearTimeout(syncState.timer);
            syncState.timer = null;
        }
        syncState.busy = true;
        try {
            syncStep(0, false);
        } catch (e) {
            syncFinished(true);
        }
    }

    function scheduleSync(ms) {
        if (syncState.timer) clearTimeout(syncState.timer);
        syncState.timer = setTimeout(function () {
            syncState.timer = null;
            runSync();
        }, ms);
    }

    function watched(name) {
        return name == timelineKey() || name == 'favorite' || LISTS.indexOf(name) >= 0;
    }

    function startSync() {
        // for the console of the device and the tests: window.movieswipe_lampa_sync()
        window.movieswipe_lampa_sync = runSync;
        if (EMBED_KEY && EMBED_KEY.indexOf('__') !== 0 && !str('movieswipe_sync_key', '')) {
            setLocal('movieswipe_sync_key', EMBED_KEY);
        }
        try {
            Lampa.Storage.listener.follow('change', function (e) {
                if (e && watched(e.name) && syncKey()) scheduleSync(SYNC_DEBOUNCE_MS);
            });
        } catch (e) {
            // without the listener the periodic sync still runs
        }
        var tick = function () {
            runSync();
            syncState.period = setTimeout(tick, SYNC_PERIOD_MS);
        };
        syncState.period = setTimeout(tick, 3000);
    }


    function poll() {
        var url =
            BASE + '/lampa/poll?id=' + encodeURIComponent(deviceId()) +
            '&name=' + encodeURIComponent(storage('movieswipe_device', '') || '') +
            '&platform=' + encodeURIComponent(platform());
        current = get(
            url,
            40000,
            function (json) {
                failures = 0;
                if (json && json.commands && json.commands.length) handle(json.commands);
                setTimeout(poll, 200);
            },
            function () {
                failures++;
                setTimeout(poll, Math.min(30000, 2000 * failures));
            }
        );
    }

    /* What the player plays: the adapter keeps it in states (lampa.player.<device>.*) for automations */
    var PROGRESS_MS = 30000;
    /** Version of the player events: the adapter tells when a device still runs an older plugin */
    var PLAYER_EVENTS = 2;
    var playback = null;

    function isCard(c) {
        return !!(c && typeof c == 'object' && (c.title || c.name || c.original_title || c.original_name));
    }

    /** The card of what plays: online sources start the player without it, their page (activity) has it as movie */
    function playCard(data) {
        var list = [data && data.card, data && data.movie];
        try {
            var act = Lampa.Activity.active();
            if (act) list.push(act.card, act.movie, act.object && act.object.card, act.object && act.object.movie);
        } catch (e) {
            // no activity
        }
        for (var i = 0; i < list.length; i++) if (isCard(list[i])) return list[i];
        return null;
    }

    /** The TMDB id and type of the time code key of Lampa: movie_<id> or tv_<id> */
    function timelineCard(tl) {
        var m = /^(movie|tv)_(\d+)$/.exec(String((tl && tl.card) || ''));
        return m ? { id: Number(m[2]), tv: m[1] == 'tv' } : null;
    }

    function posterOf(card) {
        if (!card) return '';
        if (card.poster_path) return 'https://image.tmdb.org/t/p/w500' + card.poster_path;
        var img = card.img || card.poster || '';
        return typeof img == 'string' && /^https?:/.test(img) ? img : '';
    }

    function sendPlayer(state) {
        if (!playback) return;
        var p = playback;
        var c = p.card || {};
        var key = p.key || null;
        var date = String(c.release_date || c.first_air_date || '');
        var q = {
            id: deviceId(),
            name: storage('movieswipe_device', '') || '',
            state: state,
            // never the title the player got: online sources put the name of the voice-over there
            title: c.title || c.name || '',
            original: c.original_title || c.original_name || '',
            year: /^\d{4}/.test(date) ? date.slice(0, 4) : '',
            type: c.original_name || c.first_air_date || p.season || (key && key.tv) ? 'tv' : 'movie',
            season: p.season || '',
            episode: p.episode || '',
            tmdb: c.id && (!c.source || c.source == 'tmdb' || c.source == 'cub') ? c.id : key ? key.id : '',
            poster: posterOf(c),
            time: p.time >= 0 ? Math.round(p.time) : '',
            duration: p.duration > 0 ? Math.round(p.duration) : '',
            pv: PLAYER_EVENTS
        };
        var parts = [];
        for (var k in q) if (hasOwn(q, k)) parts.push(k + '=' + encodeURIComponent(q[k]));
        p.sent = Date.now();
        get(BASE + '/lampa/player?' + parts.join('&'), 10000, function () {}, null);
    }

    function startPlayer() {
        try {
            Lampa.Player.listener.follow('start', function (data) {
                // TV channels and YouTube trailers are no titles to follow
                if (data && (data.iptv || data.tv || data.youtube || /youtube\.com|youtu\.be/.test(String(data.url || '')))) {
                    playback = null;
                    return;
                }
                var tl = (data && data.timeline) || {};
                playback = {
                    card: playCard(data),
                    key: timelineCard(tl),
                    season: (data && data.season) || tl.season || 0,
                    episode: (data && data.episode) || tl.episode || 0,
                    time: tl.time > 0 ? tl.time : -1,
                    duration: tl.duration > 0 ? tl.duration : 0,
                    sent: 0
                };
                sendPlayer('play');
            });
            Lampa.Player.listener.follow('destroy', function () {
                sendPlayer('stop');
                playback = null;
            });
        } catch (e) {
            return;
        }
        try {
            var video = Lampa.PlayerVideo.listener;
            video.follow('timeupdate', function (e) {
                if (!playback || !e) return;
                if (e.duration > 0) playback.duration = e.duration;
                if (e.current >= 0) playback.time = e.current;
                if (Date.now() - playback.sent > PROGRESS_MS) sendPlayer('play');
            });
            video.follow('pause', function () {
                sendPlayer('pause');
            });
            video.follow('play', function () {
                sendPlayer('play');
            });
            video.follow('ended', function () {
                if (playback && playback.duration > 0) playback.time = playback.duration;
                sendPlayer('stop');
            });
        } catch (e) {
            // without the video events the start and the stop are still sent
        }
    }

    function settings() {
        if (!Lampa.SettingsApi) return;
        Lampa.SettingsApi.addComponent({
            component: 'movieswipe',
            name: 'MovieSwipe',
            icon:
                '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="5" width="18" ' +
                'height="14" rx="2" stroke="currentColor" stroke-width="2"/><path d="M10 9l5 3-5 3V9z" fill="currentColor"/></svg>'
        });
        Lampa.SettingsApi.addParam({
            component: 'movieswipe',
            param: { name: 'movieswipe_device', type: 'input', values: '', default: '' },
            field: {
                name: tr('deviceName'),
                description: tr('deviceNameDesc')
            },
            onChange: function () {
                // the next poll sends the new name
                if (current) current.abort();
            }
        });
        Lampa.SettingsApi.addParam({
            component: 'movieswipe',
            param: { name: 'movieswipe_sync_key', type: 'input', values: '', default: '' },
            field: {
                name: tr('syncKey'),
                description: tr('syncKeyDesc')
            },
            onChange: function () {
                runSync();
            }
        });
        var groups = [
            ['timeline', tr('timeline'), tr('timelineDesc')],
            ['favorite', tr('favorite'), tr('favoriteDesc')],
            ['viewed', tr('viewed'), tr('viewedDesc')],
            ['search', tr('search'), tr('searchDesc')],
            ['plugins', tr('plugins'), tr('pluginsDesc')]
        ];
        for (var i = 0; i < groups.length; i++) {
            Lampa.SettingsApi.addParam({
                component: 'movieswipe',
                param: { name: 'movieswipe_sync_' + groups[i][0], type: 'select', values: modeNames(), default: 'both' },
                field: { name: groups[i][1], description: groups[i][2] },
                onChange: function () {
                    runSync();
                }
            });
        }
    }

    function start() {
        try {
            settings();
        } catch (e) {
            // settings are optional
        }
        poll();
        startPlayer();
        startSync();
    }

    if (window.appready) start();
    else
        Lampa.Listener.follow('app', function (e) {
            if (e.type === 'ready') start();
        });
})();
