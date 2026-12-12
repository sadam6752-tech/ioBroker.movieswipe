'use strict';

/**
 * What the household watched and likes: the statistic of a period (genres, directors, countries, decades), the taste
 * profile (recent titles count more) and the titles for tonight that fit it.
 *
 * Signals: titles marked watched (agents, Lampa player at 90 %), the Lampa list "viewed", likes in the MovieSwipe
 * app (with or without a name, and its favorites from before) and the Lampa list "like". Watched titles may come from both databases, so the details are asked by id.
 */

const { profileFrom, titleKeys } = require('./movie-search');
const { localTime, parseDay } = require('./agent-history');

const DAY = 24 * 60 * 60 * 1000;
/** A title watched this many days ago counts half as much for the taste */
const HALF_LIFE_DAYS = 180;
/** Weight of a signal for the taste */
const WEIGHTS = { watched: 1, 'lampa-viewed': 1, liked: 0.7, 'lampa-like': 0.5 };
/** Signals that mean the title was watched */
const WATCHED = ['watched', 'lampa-viewed'];
/** Fewer watched titles than this give a thin statistic */
const FEW = 5;
const SERIES_TYPES = ['tv-series', 'animated-series'];

/**
 * The signals of the household, one per title (the strongest; for watched the time it was watched)
 *
 * @param {{ history: import('./agent-history').AgentHistory, household?: import('./household').Household | null, lampaSync?: { marks?: (lists: string[]) => { id: string, list: string, ts: number }[] } | null }} ctx history, household, Lampa sync
 * @returns {{ id: string, kind: string, ts: number }[]} signals, newest first
 */
function signalsOf(ctx) {
    const all = [];
    for (const [id, e] of ctx.history.statuses()) {
        if (e.status === 'watched') {
            all.push({ id, kind: 'watched', ts: e.ts });
        }
    }
    try {
        const marks =
            ctx.lampaSync && typeof ctx.lampaSync.marks === 'function' ? ctx.lampaSync.marks(['viewed', 'like']) : [];
        for (const m of marks) {
            all.push({ id: m.id, kind: m.list === 'viewed' ? 'lampa-viewed' : 'lampa-like', ts: m.ts });
        }
    } catch {
        // the Lampa sync is optional
    }
    for (const e of ctx.household ? ctx.household.likes() : []) {
        all.push({ id: e.id, kind: 'liked', ts: e.ts });
    }
    const order = Object.keys(WEIGHTS);
    const best = new Map();
    for (const s of all) {
        const had = best.get(s.id);
        if (!had || order.indexOf(s.kind) < order.indexOf(had.kind)) {
            best.set(s.id, s);
        }
    }
    return [...best.values()].sort((a, b) => b.ts - a.ts);
}

/**
 * What the household did not want: dislikes of the app (nobody liked the title) and titles marked skipped, newest
 * first; titles that were watched or liked are left out
 *
 * @param {{ history: import('./agent-history').AgentHistory, household?: import('./household').Household | null }} ctx context
 * @param {{ id: string }[]} signals watched and liked titles
 * @returns {{ id: string, kind: 'disliked' | 'skipped', ts: number }[]} titles
 */
function dislikesOf(ctx, signals) {
    const taken = new Set(signals.map(s => s.id));
    const best = new Map();
    for (const [id, e] of ctx.history.statuses()) {
        if (e.status === 'skipped' && !taken.has(id)) {
            best.set(id, { id, kind: 'skipped', ts: e.ts });
        }
    }
    const dislikes = ctx.household && typeof ctx.household.dislikes === 'function' ? ctx.household.dislikes() : [];
    for (const e of dislikes) {
        if (!taken.has(e.id) && !best.has(e.id)) {
            best.set(e.id, { id: e.id, kind: 'disliked', ts: e.ts });
        }
    }
    return [...best.values()].sort((a, b) => b.ts - a.ts);
}

/**
 * The most frequent keys of a count map
 *
 * @param {Record<string, number>} map counts
 * @param {number} n how many
 * @param {number} [min] at least this count
 * @returns {[string, number][]} keys and counts
 */
function topOf(map, n, min = 1) {
    return Object.entries(map || {})
        .filter(([, c]) => c >= min)
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([k, c]) => [k, Math.round(c * 10) / 10]);
}

/**
 * Details of the titles of some signals, from the databases
 *
 * @param {{ search: { run: (op: string, args: Record<string, unknown>, exclude?: string[]) => Promise<unknown> } }} ctx search
 * @param {{ id: string }[]} signals signals
 * @returns {Promise<Map<string, Record<string, unknown>>>} details by id
 */
async function detailsOf(ctx, signals) {
    if (!signals.length) {
        return new Map();
    }
    const res = await ctx.search.run('details', { ids: signals.map(s => s.id) });
    return new Map((Array.isArray(res) ? res : []).map(d => [String(d.id), d]));
}

/**
 * The taste of the household: recent titles count more, watched more than liked
 *
 * @param {Parameters<typeof signalsOf>[0] & Parameters<typeof detailsOf>[0]} ctx context
 * @param {number} [now] timestamp, for tests
 * @returns {Promise<{ taste: ReturnType<typeof profileFrom> & { counts: ReturnType<typeof profileFrom> }, signals: { id: string, kind: string, ts: number }[], found: number }>} profile
 */
async function tasteOf(ctx, now = Date.now()) {
    const signals = signalsOf(ctx);
    const details = await detailsOf(ctx, signals);
    const weighted = [];
    const counted = [];
    for (const s of signals) {
        const d = details.get(s.id);
        if (!d) {
            continue;
        }
        const age = s.ts > 0 ? Math.max(0, now - s.ts) / DAY : HALF_LIFE_DAYS;
        weighted.push({ s: d, w: WEIGHTS[s.kind] * Math.pow(0.5, age / HALF_LIFE_DAYS) });
        counted.push({ s: d, w: 1 });
    }
    const taste = { ...profileFrom(weighted), counts: profileFrom(counted) };
    return { taste, signals, details, found: counted.length };
}

/**
 * The taste for an agent: what it is based on and the most frequent genres, moods, directors, countries, actors
 *
 * @param {Parameters<typeof tasteOf>[0]} ctx context
 * @param {number} [now] timestamp, for tests
 * @returns {Promise<Record<string, unknown>>} answer
 */
async function tasteProfile(ctx, now = Date.now()) {
    const { taste, signals, found } = await tasteOf(ctx, now);
    const c = taste.counts;
    const named = map => topOf(map, 5).map(([k, n]) => ({ name: c.names[k] || k, titles: n }));
    const answer = {
        basedOn: basedOn(signals),
        titles: found,
        genres: topOf(c.genres, 8).map(([genre, titles]) => ({ genre, titles })),
        moods: topOf(c.moods, 6).map(([mood, titles]) => ({ mood, titles })),
        directors: named(c.directors),
        countries: topOf(c.countries, 5).map(([country, titles]) => ({ country, titles })),
        actors: topOf(c.people, 8, 2)
            .filter(([k]) => !c.directors[k])
            .map(([k, titles]) => ({ name: c.names[k] || k, titles })),
    };
    if (!found) {
        answer.note = 'Nothing is marked watched or liked yet, there is no taste to tell.';
    }
    return answer;
}

/**
 * How many titles of each kind of signal
 *
 * @param {{ kind: string }[]} signals signals
 * @returns {Record<string, number>} counts
 */
function basedOn(signals) {
    const out = { watched: 0, liked: 0 };
    for (const s of signals) {
        out[WATCHED.includes(s.kind) ? 'watched' : 'liked']++;
    }
    return out;
}

/**
 * The period of a statistic: year (default this year), from/to (YYYY-MM-DD) or days
 *
 * @param {Record<string, unknown>} args arguments
 * @param {number} now timestamp
 * @returns {{ from: number, to: number, label: string }} period
 */
function periodOf(args, now) {
    const from = parseDay(args.from, false);
    const to = parseDay(args.to, true);
    if (from !== undefined || to !== undefined) {
        return {
            from: from ?? 0,
            to: to ?? now,
            label: `${args.from || '…'} – ${args.to || 'today'}`,
        };
    }
    const days = Number(args.days);
    if (Number.isFinite(days) && days > 0) {
        return { from: now - days * DAY, to: now, label: `last ${days} days` };
    }
    if (String(args.year ?? '').toLowerCase() === 'all') {
        return { from: 0, to: now, label: 'all time' };
    }
    const year = Number(args.year) || new Date(now).getFullYear();
    return {
        from: new Date(year, 0, 1).getTime(),
        to: new Date(year + 1, 0, 1).getTime() - 1,
        label: String(year),
    };
}

/**
 * What the household watched and liked in a period: number of titles and hours, genres, directors, countries,
 * decades, actors, average rating and the titles
 *
 * @param {Parameters<typeof tasteOf>[0]} ctx context
 * @param {Record<string, unknown>} args year (number or "all"), from/to (YYYY-MM-DD) or days; kind: watched | liked | all (default all); limit of the title list (default 20, max 100)
 * @param {number} [now] timestamp, for tests
 * @returns {Promise<Record<string, unknown>>} statistic
 */
async function watchStats(ctx, args = {}, now = Date.now()) {
    const period = periodOf(args, now);
    const signals = signalsOf(ctx);
    const inPeriod = signals.filter(s => s.ts >= period.from && s.ts <= period.to);
    const kind = ['watched', 'liked'].includes(String(args.kind)) ? String(args.kind) : 'all';
    const chosen = inPeriod.filter(s => kind === 'all' || (kind === 'watched') === WATCHED.includes(s.kind));
    const details = await detailsOf(ctx, chosen);
    const titles = chosen.map(s => ({ s, d: details.get(s.id) })).filter(x => x.d);
    const watchedCount = titles.filter(x => WATCHED.includes(x.s.kind)).length;
    const counts = profileFrom(titles.map(x => ({ s: x.d })));
    const types = {};
    const decades = {};
    let minutes = 0;
    let ratingSum = 0;
    let rated = 0;
    for (const { s, d } of titles) {
        const type = String(d.type || 'movie');
        const key = SERIES_TYPES.includes(type) ? 'series' : type;
        types[key] = (types[key] || 0) + 1;
        if (d.year) {
            const decade = `${Math.floor(Number(d.year) / 10) * 10}s`;
            decades[decade] = (decades[decade] || 0) + 1;
        }
        if (WATCHED.includes(s.kind) && !SERIES_TYPES.includes(type) && Number(d.duration) > 0) {
            minutes += Number(d.duration);
        }
        if (typeof d.rating === 'number') {
            ratingSum += d.rating;
            rated++;
        }
    }
    const named = (map, n) => topOf(map, n).map(([k, c]) => ({ name: counts.names[k] || k, titles: c }));
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 500);
    // what the household did not want: swiped left in the app (and nobody liked) or marked skipped
    const dislikedSignals = dislikesOf(ctx, signals).filter(s => s.ts >= period.from && s.ts <= period.to);
    const dislikedDetails = await detailsOf(ctx, dislikedSignals);
    const disliked = dislikedSignals.map(s => ({ s, d: dislikedDetails.get(s.id) })).filter(x => x.d);
    const answer = {
        period: period.label,
        kind,
        titles: titles.length,
        watched: watchedCount,
        liked: titles.length - watchedCount,
        types,
        movieHours: Math.round(minutes / 6) / 10,
        averageRating: rated ? Math.round((ratingSum / rated) * 10) / 10 : null,
        genres: topOf(counts.genres, 8).map(([genre, n]) => ({ genre, titles: n })),
        directors: named(counts.directors, 5),
        countries: topOf(counts.countries, 5).map(([country, n]) => ({ country, titles: n })),
        decades: topOf(decades, 5).map(([decade, n]) => ({ decade, titles: n })),
        actors: topOf(counts.people, 5, 2)
            .filter(([k]) => !counts.directors[k])
            .map(([k, n]) => ({ name: counts.names[k] || k, titles: n })),
        list: titles.slice(0, limit).map(({ s, d }) => ({
            date: s.ts > 0 ? localTime(s.ts).slice(0, 10) : '',
            how: WATCHED.includes(s.kind) ? 'watched' : 'liked',
            id: d.id,
            title: d.title,
            originalTitle: d.originalTitle || undefined,
            year: d.year,
            type: d.type,
            rating: d.rating,
        })),
        disliked: disliked.length,
        dislikedList: disliked.slice(0, limit).map(({ s, d }) => ({
            date: s.ts > 0 ? localTime(s.ts).slice(0, 10) : '',
            how: s.kind,
            id: d.id,
            title: d.title,
            originalTitle: d.originalTitle || undefined,
            year: d.year,
            type: d.type,
            rating: d.rating,
        })),
    };
    // the years with titles, for a choice of the year
    answer.years = [
        ...new Set(
            [...signals, ...dislikesOf(ctx, signals)].filter(x => x.ts > 0).map(x => new Date(x.ts).getFullYear()),
        ),
    ].sort((x, y) => y - x);
    if (chosen.length > titles.length) {
        answer.notInDatabase = chosen.length - titles.length;
    }
    if (titles.length < FEW) {
        answer.note =
            'Few titles in this period. Titles count as watched when an agent marks them (markMovie), when the ' +
            'Lampa player played 90 % of a movie, or when they are in the Lampa list "viewed"; likes (swipes right) ' +
            'in the MovieSwipe app count as liked.';
    }
    return answer;
}

/**
 * A few titles for tonight that fit the taste and are not alike each other, with the reasons
 *
 * @param {Parameters<typeof tasteOf>[0] & { history: import('./agent-history').AgentHistory }} ctx context
 * @param {Record<string, unknown>} args count (default 3, max 5) and the filters of suggest (type, genres, moods, maxDuration, country, years …)
 * @param {number} [now] timestamp, for tests
 * @returns {Promise<Record<string, unknown>>} answer
 */
async function tonightFor(ctx, args = {}, now = Date.now()) {
    const { taste, signals, details, found } = await tasteOf(ctx, now);
    // the same title in the other database has another id: original title and year
    const keysOf = list => [...new Set(list.flatMap(m => (m ? titleKeys(m) : [])))];
    const watchedTitles = keysOf([
        ...signals.filter(s => WATCHED.includes(s.kind)).map(s => details.get(s.id)),
        ...(Array.isArray(ctx.history.entries) ? ctx.history.entries.filter(e => e.action === 'watched') : []),
    ]);
    const likedTitles = keysOf(signals.filter(s => !WATCHED.includes(s.kind)).map(s => details.get(s.id)));
    const exclude = [
        ...new Set([
            ...ctx.history.excluded(now),
            ...signals.filter(s => WATCHED.includes(s.kind)).map(s => s.id),
            ...(ctx.household && typeof ctx.household.dislikedIds === 'function' ? ctx.household.dislikedIds() : []),
        ]),
    ];
    const query = { ...args };
    delete query.taste;
    const res = await ctx.search.run(
        'tonight',
        { ...query, excludeTitles: watchedTitles, likedTitles, ...(found ? { taste } : {}) },
        exclude,
    );
    const movies = (res && res.movies) || [];
    if (movies.length) {
        await ctx.history.add(movies, 'suggested', now);
    }
    const answer = { basedOn: basedOn(signals), total: res ? res.total : 0, movies };
    if (!found) {
        answer.note = 'Nothing is marked watched or liked yet: these are just well rated titles, not by taste.';
    } else if (found < FEW) {
        answer.note = `The taste rests on only ${found} titles; it gets better with more titles marked watched.`;
    }
    if (!movies.length) {
        answer.hint = 'Nothing new matches: loosen the filters (genres, minRating, maxDuration, years).';
    }
    return answer;
}

module.exports = { signalsOf, tasteOf, tasteProfile, watchStats, tonightFor, periodOf, WEIGHTS, HALF_LIFE_DAYS };
