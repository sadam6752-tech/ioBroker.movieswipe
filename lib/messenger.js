'use strict';

/**
 * Notes of the household (matches, digest) to the messenger of the settings. Telegram gets posters as photos and a
 * button "Open in Lampa" under each title; the press of the button opens the card on a Lampa device.
 */

/** callback_data of the button: prefix and the id of the title (Telegram allows 64 bytes) */
const CALLBACK = 'movieswipe:lampa:';

const BUTTON = {
    en: '📺 Open in Lampa',
    de: '📺 In Lampa öffnen',
    ru: '📺 Открыть в Lampa',
    pt: '📺 Abrir no Lampa',
    nl: '📺 Openen in Lampa',
    fr: '📺 Ouvrir dans Lampa',
    it: '📺 Apri in Lampa',
    es: '📺 Abrir en Lampa',
    pl: '📺 Otwórz w Lampa',
    uk: '📺 Відкрити в Lampa',
    'zh-cn': '📺 在 Lampa 中打开',
};

const OPENED = {
    en: 'Lampa "{device}" opens {title}',
    de: 'Lampa „{device}“ öffnet {title}',
    ru: 'Lampa «{device}» открывает {title}',
    pt: 'Lampa "{device}" abre {title}',
    nl: 'Lampa "{device}" opent {title}',
    fr: 'Lampa « {device} » ouvre {title}',
    it: 'Lampa "{device}" apre {title}',
    es: 'Lampa "{device}" abre {title}',
    pl: 'Lampa „{device}” otwiera {title}',
    uk: 'Lampa «{device}» відкриває {title}',
    'zh-cn': 'Lampa“{device}”正在打开 {title}',
};

const NO_LAMPA = {
    en: 'No Lampa device is online',
    de: 'Kein Lampa-Gerät ist online',
    ru: 'Ни одно устройство Lampa не в сети',
    pt: 'Nenhum dispositivo Lampa está online',
    nl: 'Geen Lampa-apparaat is online',
    fr: 'Aucun appareil Lampa n’est en ligne',
    it: 'Nessun dispositivo Lampa è online',
    es: 'Ningún dispositivo Lampa está en línea',
    pl: 'Żadne urządzenie Lampa nie jest online',
    uk: 'Жоден пристрій Lampa не в мережі',
    'zh-cn': '没有在线的 Lampa 设备',
};

/** Telegram allows 1024 characters in a caption */
const CAPTION_MAX = 1000;

/** Sends the notes of the household and answers the Lampa button */
class Messenger {
    /**
     * @param {ioBroker.Adapter} adapter adapter
     * @param {{ target: () => string, language: () => string, lampa: () => import('./lampa-bridge').LampaBridge | null, search: () => { run: (op: string, args: Record<string, unknown>) => Promise<unknown> } }} deps messenger instance, language of the notes, Lampa bridge, search
     */
    constructor(adapter, deps) {
        this.adapter = adapter;
        this.deps = deps;
        this.watched = '';
    }

    /** @returns {string} the messenger instance, or '' */
    target() {
        const t = String(this.deps.target() || '').trim();
        return /^[\w-]+\.\d+$/.test(t) ? t : '';
    }

    /** @returns {boolean} the messenger is Telegram */
    telegram() {
        return this.target().startsWith('telegram.');
    }

    /**
     * Text in the language of the notes
     *
     * @param {Record<string, string>} texts texts by language
     * @returns {string} text
     */
    say(texts) {
        return texts[this.deps.language()] || texts.en;
    }

    /**
     * The button under a title: only with a Lampa connection and an id that fits into callback_data
     *
     * @param {unknown} id id of the title
     * @returns {Record<string, unknown> | undefined} reply_markup
     */
    button(id) {
        const data = `${CALLBACK}${String(id || '')}`;
        if (!id || !this.deps.lampa() || Buffer.byteLength(data) > 64) {
            return undefined;
        }
        return { inline_keyboard: [[{ text: this.say(BUTTON), callback_data: data }]] };
    }

    /**
     * Sends a note; Telegram gets the poster as a photo with the text below and the Lampa button
     *
     * @param {{ text: string, poster?: string, id?: string }} note text, poster URL, id of the title
     */
    async send(note) {
        const target = this.target();
        if (!target) {
            return;
        }
        if (this.telegram() && note.poster) {
            const message = { text: note.poster, type: 'photo', caption: note.text.slice(0, CAPTION_MAX) };
            const markup = this.button(note.id);
            if (markup) {
                message.reply_markup = markup;
            }
            await this.adapter.sendToAsync(target, 'send', message);
            return;
        }
        await this.adapter.sendToAsync(target, 'send', { text: note.text, message: note.text, subject: 'MovieSwipe' });
    }

    /**
     * Sends a digest: to Telegram the head, the title of each section and each title as a photo with its button,
     * to others one text
     *
     * @param {{ text: string, head: string, movies: Record<string, unknown>[], sections?: { title: string, movies: Record<string, unknown>[] }[] }} digest digest
     * @param {(m: Record<string, unknown>) => string} lineOf line of a title
     */
    async sendDigest(digest, lineOf) {
        const target = this.target();
        if (!target) {
            return;
        }
        if (!this.telegram()) {
            await this.send({ text: digest.text });
            return;
        }
        await this.adapter.sendToAsync(target, 'send', { text: digest.head });
        const sections =
            digest.sections && digest.sections.length ? digest.sections : [{ title: '', movies: digest.movies }];
        for (const section of sections) {
            if (sections.length > 1 && section.title) {
                await this.adapter.sendToAsync(target, 'send', { text: section.title });
            }
            for (const m of section.movies) {
                await this.send({ text: lineOf(m), poster: m.poster ? String(m.poster) : '', id: String(m.id) });
            }
        }
    }

    /** Listens for the Lampa button of the Telegram instance */
    watch() {
        const id = this.telegram() ? `${this.target()}.communicate.request` : '';
        if (id === this.watched) {
            return;
        }
        if (this.watched) {
            this.adapter.unsubscribeForeignStates(this.watched);
        }
        this.watched = id;
        if (id) {
            this.adapter.subscribeForeignStates(id);
        }
    }

    /**
     * A state the adapter does not own; true when it was the press of a Lampa button
     *
     * @param {string} id state id
     * @param {ioBroker.State | null | undefined} state state
     * @returns {Promise<boolean>} handled
     */
    async onForeignState(id, state) {
        // the telegram adapter writes a received message with ack: true; a command (ack: false) is no message
        if (!this.watched || id !== this.watched || !state || !state.ack) {
            return false;
        }
        const m = /^\[([^\]]*)\]\/?(.*)$/s.exec(String(state.val || ''));
        if (!m || !m[2].startsWith(CALLBACK)) {
            return false;
        }
        const user = m[1];
        const titleId = m[2].slice(CALLBACK.length).trim();
        let answer;
        try {
            const lampa = this.deps.lampa();
            if (!lampa || !lampa.online().length) {
                answer = this.say(NO_LAMPA);
            } else {
                const movie = await this.deps.search().run('brief', { id: titleId });
                if (!movie) {
                    throw new Error(`No title with id ${titleId}`);
                }
                const res = await lampa.open(movie);
                answer = this.say(OPENED)
                    .replace('{device}', String(res.device || ''))
                    .replace('{title}', String(movie.title || ''));
                this.adapter.log.info(`Telegram button: ${answer} (${res.status || 'sent'})`);
            }
        } catch (e) {
            answer = e.message;
            this.adapter.log.warn(`Telegram button "Open in Lampa": ${e.message}`);
        }
        try {
            await this.adapter.sendToAsync(this.target(), 'send', {
                user,
                answerCallbackQuery: { text: answer, showAlert: false },
            });
        } catch {
            // the button shows its progress until Telegram gives up
        }
        return true;
    }

    /** Stops listening */
    stop() {
        if (this.watched) {
            this.adapter.unsubscribeForeignStates(this.watched);
            this.watched = '';
        }
    }
}

module.exports = { Messenger, CALLBACK, BUTTON };
