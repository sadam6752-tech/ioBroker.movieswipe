# Older Changelog

### 1.13.3
- (sadam6752-tech) Review fixes for the repository PR: the PoiskKino API keys (table in the tab PoiskKino) are stored encrypted with the system secret, as the admin does it for an encrypted table column; keys saved before are encrypted once at the next start, and the adapter restarts once. Needs admin 8.3.6 and js-controller 7.0.7 or newer (repository checker W5062)
- (sadam6752-tech) The state `server.running` has the role `indicator.connected` instead of the deprecated `indicator.reachable`; existing objects are changed at start. The README lists `sync.totalMovies` and `sync.newMovies` once

### 1.13.2
- (sadam6752-tech) Settings, tab Backup (SFTP): the field of the server fingerprint has the same width on medium and large screens (repository checker E5509)

### 1.13.1
- (sadam6752-tech) Review fix: an error while planning the next automatic backup to the external server is logged as a warning; before, it could end as an unhandled rejection

### 1.13.0
- (sadam6752-tech) Backup on an external server over SFTP (tab Backup (SFTP)): the databases, the agent history, the household, the Lampa sync and the digest are saved on a NAS or another server, daily, weekly or by hand, and restored from there after a new installation
- (sadam6752-tech) The old database copy of versions up to 1.1.3 (`movies-poiskkino.backup.json`) is removed once the database is in the file storage; the agent command `help` is answered during the start too
- (sadam6752-tech) The package carries no movie database any more (it was a 50 MB Russian PoiskKino database): a new installation starts with an empty database that the first sync fills; existing installations keep their database. The MovieSwipe app loads its catalog from the adapter only and shows how to fill an empty one
- (sadam6752-tech) Page /backup.html: says where the access token comes from (the password chosen in the adapter settings, tab General), keeps it in the browser tab and explains a wrong token; the help of the setting says the same

### 1.12.1
- (sadam6752-tech) Review fixes before the repository PR: `lampa.player.<device>.season` and `.episode` are text states as stateroles.md asks (empty for a movie), existing objects are changed at start; the Telegram button reacts only to messages the telegram adapter confirmed (ack); the trailer request to youtube-remote waits with the timeout of sendTo; the README links CHANGELOG_OLD.md again

### 1.12.0
- (sadam6752-tech) New setting "Use watched and liked titles for suggestions" (off by default): agent commands `watchStats` (what was watched and liked in a year: genres, directors, countries, decades, hours) and `tonight` (titles for this evening that fit the taste, not alike each other, with the reasons); `tasteProfile` tells directors and countries, recent titles count more
- (sadam6752-tech) App: switch "Use my likes for suggestions by taste" sends the likes also without a name and the favorites from before once (they count for the taste, never for matches)
- (sadam6752-tech) App: page "My year in film" (link in Favorites) with the statistic of a year or of all time: watched, liked, hours, genres, directors, countries, decades, actors and the titles

### 1.11.1
- (sadam6752-tech) Agents: `similar` for a title of the second database (for example a PoiskKino id while TMDB is the chosen source) answered "No title with id"; the second database now answers it
- (sadam6752-tech) Telegram: matches and digest titles come with a button "📺 Open in Lampa" that opens the card on a Lampa device
- (sadam6752-tech) Weekly digest: sections Movies, Series, Cartoons and Anime with the highest rated new titles of each; settings for the sections, "Only these genres", "Titles of the last days" and "Titles per section"; each title as a poster in Telegram; titles already sent are not sent again; agent command `newTitles` takes `types` and `genres`
- (sadam6752-tech) Settings: the messenger and the youtube-remote instance are chosen from a list of the installed instances
- (sadam6752-tech) Development dependencies: @iobroker/dev-server removed (not used; it brought most of the reported vulnerabilities), the others updated within their ranges

### 1.11.0
- (sadam6752-tech) PoiskKino: the sync script makes no more requests than the key has left today; before, with "Max requests per run" it went on past the daily limit, and the refusal of the API was taken for the page limit of the demo plan (a wrong warning "Raise minVotes"). A refusal before the 10th page of a query now counts as the daily limit of the key, and the log shows the answer of the API
- (sadam6752-tech) Lampa player: states `lampa.player.*` show what each Lampa device plays (state, title, poster, position) for automations; a movie played to 90 % (settable) is marked watched in MovieSwipe; agent command `nowPlaying`
- (sadam6752-tech) Household: the app sends the swipes with a name (Settings → Household); a title two or more people liked is a match, shown in the app, in the states `household.*` and sent to a messenger (telegram.0 with the poster)
- (sadam6752-tech) Agents: `similar` (titles like one title), `tasteProfile` (what the household likes), `matches`, and `suggest` with `byTaste`
- (sadam6752-tech) Trailers: the card in the app plays the YouTube trailer on the phone, in Lampa on a TV, or in the YouTube app of a TV through ioBroker.youtube-remote; "Where to watch" shows the streaming, rent and buy offers of the country (TMDB key needed); agent commands `trailer` and `whereToWatch`
- (sadam6752-tech) Weekly digest of new titles to the messenger of the household, state `household.digest`, agent command `newTitles`; the language of match and digest notes is settable

### 1.10.1
- (sadam6752-tech) PoiskKino keys no longer wait the sync interval after a run: a key is used while it has requests left today (200 by default, counted by the sync script), rows of a used-up key are skipped. Before, with a 24-hour interval a long run made the next one wait another day, and after a restart keys with requests left were not used
- (sadam6752-tech) PoiskKino: *Year ranges automatically* builds the rows of the key table from each key entered once, a first and last year and the years per row
- (sadam6752-tech) The log names the row of the key table and its key ("PoiskKino row 5/19 (key 1/4): years 2017-2018") and after each row its result (new movies, total, requests, requests of the key today); a run ends with a summary (rows, new movies, total, requests, rows skipped), and when every key is used up the log says from when new requests are possible
- (sadam6752-tech) `sync.newMovies` counts the new movies of the whole PoiskKino run, not only of its last row
- (sadam6752-tech) PoiskKino: a row whose key synced other years before starts its own year range from the beginning; before, it took over the position or the "completed" mark of the other range and could end without loading anything
- (sadam6752-tech) PoiskKino: a row whose years have more than 2500 movies (the demo plan serves 10 pages per query) goes on with the movies below the fewest votes loaded so far, so the whole year range is loaded; before, the row stopped after 2500 movies and the log showed 0 requests for it. Every early end of the sync script now reports its requests

### 1.10.0
- (sadam6752-tech) Both databases: with the new option *Keep both databases* the adapter keeps and syncs PoiskKino and TMDB, the MovieSwipe app chooses the catalog in its settings, and AI agents search the second database locally; the settings of PoiskKino and TMDB have tabs of their own
- (sadam6752-tech) Separate sync intervals for PoiskKino and TMDB; a source whose time comes while the other one syncs waits behind it
- (sadam6752-tech) The PoiskKino database is saved once at the end of a sync run, not after every API key
- (sadam6752-tech) TMDB: a language chosen as a full code (e.g. de-DE) is no longer synced as en-US

### 1.9.2
- (sadam6752-tech) MovieSwipe app: the card of a TMDB title no longer loads its details from TMDB again and again with a key saved in the browser (a title without director and cast, or a failed request, repeated the request several times per second while the card was open)

### 1.9.1
- (sadam6752-tech) Review fixes: `sync.reloadApp` is a read-only indicator (it was a writable button nothing handled); the sync interval is kept within 1-168 hours in the code; the daily sync at a fixed time starts up to 15 minutes later per installation, so not every installation asks TMDB or PoiskKino in the same minute; waits use the delay of the adapter
- (sadam6752-tech) README: shorter Lampa sections, the app languages, how the app loads a new database, and the API keys of both sources; the PoiskKino key address in the settings and README is https://api.poiskkino.dev/documentation

### 1.9.0
- (sadam6752-tech) TMDB as a second data source, chosen in the settings: the movie database in the language of ioBroker or a chosen one, with a sync that keeps far below the TMDB rate limit and stops at a budget per run and per day; a run stopped by a budget says so in the log and in `sync.currentStep`
- (sadam6752-tech) TMDB: a database per language (a language chosen again brings its database back; "Delete the database when the language changes" removes the others) and further languages: the same titles in more languages, the app shows the database of its language
- (sadam6752-tech) TMDB online mode (checkbox): no own database, the app and AI agents ask TMDB on every request; slower than the cache of an own database
- (sadam6752-tech) AI agents: argument `language` of suggest, search and getMovie (answers in the language they are asked in), a title search finds titles written in any language of the database, and a title not in the chosen source is looked up in the other one
- (sadam6752-tech) The TMDB key is set in the adapter only: the app gets titles and descriptions in its language through the adapter (`/api/localize`); the data source block of the app shows the database of the adapter instead of the old IMDB/TMDB and Kinopoisk checkboxes (fixes "bulkAdd(): 7 of 1000 operations failed")
- (sadam6752-tech) MovieSwipe app: card titles follow the language of the loaded catalog, the settings keep every field when the theme or language changes, the labels of the swipe buttons fit in every language, the buttons of the settings have their colours again
- (sadam6752-tech) `sync.requestsUsed` / `sync.requestsRemaining` count the TMDB requests of today while the sync runs

### 1.8.1
- (sadam6752-tech) TMDB in the MovieSwipe app: when TMDB has no description in the app language, the English one is shown instead of the Russian one; director and cast come from TMDB in Latin script; the note under the description says exactly what came from TMDB

### 1.8.0
- (sadam6752-tech) Titles and descriptions in the language of the user: with a TMDB API key in the settings of the MovieSwipe app, the card of a movie shows its title and description from TMDB in the app language (cached in the browser); without a key the cards show the original title and a hint. The movie database itself stays Russian (Kinopoisk)

### 1.7.1
- (sadam6752-tech) Code documentation: lint with @iobroker/eslint-config runs without a single warning (types and parameters of every function described)

### 1.7.0
- (sadam6752-tech) Everything is translated: the MovieSwipe app speaks the eleven languages of ioBroker (the language of the browser by default), the Lampa plugin the languages of Lampa, countries are stored as language-neutral codes (older databases are read as before), and the code and the messages of the sync are English

### 1.6.1
- (sadam6752-tech) The backup token and the Lampa sync key are stored encrypted; values saved by earlier versions are encrypted once at the first start (the instance restarts once)
- (sadam6752-tech) Sync: the API key reaches the sync script through stdin instead of the environment, the script runs with the Node.js of ioBroker, its messages are English, and with "Preserve sync progress" switched off it now syncs from the beginning instead of only deleting the progress
- (sadam6752-tech) Errors of the automatic sync are logged instead of ending as unhandled rejections
- (sadam6752-tech) The adapter registers its HTTP and HTTPS ports in the used resources list of js-controller 8
- (sadam6752-tech) Object names in eleven languages, roles info.ip and info.port, lint with @iobroker/eslint-config, security updates of dependencies (body-parser, qs, follow-redirects)

### 1.6.0
- (sadam6752-tech) HTTPS for the web app: with "Use HTTPS" a second port (default 3443) serves it with a certificate of the ioBroker certificate collection; the HTTP port stays for the Lampa plugin

### 1.5.1
- (sadam6752-tech) The MovieSwipe app has its icon again when saved to the home screen: real icons from the adapter logo (the old ones were placeholders), an opaque 180 px icon for iOS embedded in the page, a maskable icon for Android, the favicon and the title "MovieSwipe"

### 1.5.0
- (sadam6752-tech) The MovieSwipe app opens the card of a title in Lampa on a TV or player and adds it to the Lampa bookmarks of all devices (new buttons in the card); TMDB titles are opened by their TMDB id
- (sadam6752-tech) Development dependency @iobroker/testing raised to 6.3.4 (tests with js-controller 8)

### 1.4.0
- (sadam6752-tech) Lampa sync of plugins (off by default): a plugin added on one device is offered to the others, arrives switched off and is switched on only when the user agrees on the device; never removed, blacklisted plugins and the MovieSwipe plugin stay out, keys are stripped from addresses; the admin lists the plugins of the copy with their device

### 1.3.0
- (sadam6752-tech) Lampa sync: the MovieSwipe plugin keeps watch progress, bookmarks, watched marks and search history the same on all Lampa devices, with one sync key, groups chosen in the adapter and on each device, a device table and a reset in the new tab "Lampa sync"
- (sadam6752-tech) AI agents can manage the Lampa bookmarks of all devices: new commands `addBookmark`, `removeBookmark`, `bookmarks` and `markWatched`
- (sadam6752-tech) `openInLampa` searches TMDB by the original title first again (it got only the Russian title)

### 1.2.2
- (sadam6752-tech) AI agents can open the card of a title in the Lampa app on a TV or player: the adapter serves a Lampa plugin (`/lampa.js`) and answers the new commands `openInLampa` and `lampaDevices`

### 1.2.1
- (sadam6752-tech) `suggest` returns the poster URL of each title, and the help tells the agent how to send it to Telegram as a photo with a caption (the poster URLs have no file extension, so the telegram adapter needs `type: "photo"`)

### 1.2.0
- (sadam6752-tech) Answers `help` for AI agents (`common.supportedMessages.help`, js-controller PR #3638) with the commands `suggest`, `search`, `getMovie`, `markMovie`, `history` and `genres`: an agent such as ioBroker.pi-agent can search the movie database and recommend what to watch, and remembers what it suggested and what the household watched or skipped
- (sadam6752-tech) The search runs in a worker thread that is started on demand and ends after ten minutes without requests
- (sadam6752-tech) `@iobroker/testing` range raised to 6.3.2

### 1.1.6
- (sadam6752-tech) Require multer 2.5.0 or newer (security fix CVE-2026-113872 in the upload of the Backup Manager); an existing installation with multer 2.4.0 gets the fixed version with this update

### 1.1.5
- (sadam6752-tech) New adapter logo (`admin/movieswipe.png` and `admin/movieswipe.svg`)

### 1.1.4
- (sadam6752-tech) The movie database is no longer kept inside the adapter package: the working copy lives in the instance data directory (`iobroker-data/movieswipe.N/`) and a durable copy in the ioBroker file storage (`movieswipe.N.storage`, type `meta.user`, so it is part of ioBroker backups). Updates no longer touch it
- (sadam6752-tech) Sync progress and API key cooldowns moved to the instance data directory as well (progress was lost on every adapter update); an existing backup and progress file are migrated on the first start, the packaged database is only used for a fresh installation
- (sadam6752-tech) The app is served with the database from the instance data directory (`/data/movies-poiskkino.json`); the Backup Manager reads and writes the same file and refreshes the stored copy after an upload
- (sadam6752-tech) Add `common.localLinks`: the instance row in the admin now has a link that opens the app
- (sadam6752-tech) Add unit tests for the database store

### 1.1.3
- (sadam6752-tech) Security: new optional "Backup access token" (`dbToken`); when set, `/api/db/download`, `/api/db/upload` and `/api/db/info` require the `X-Db-Token` header (the Backup Manager page has a token field). Without a token the endpoints stay open and a warning is logged
- (sadam6752-tech) Security: API keys are passed to the sync process via the `MOVIESWIPE_API_KEY` environment variable instead of the command line; `apiKeys` and `dbToken` are listed in `protectedNative`
- (sadam6752-tech) Database, sync progress and backups are written atomically (temp file + rename); the sync script no longer overwrites a corrupt database with only the newly fetched movies
- (sadam6752-tech) Backup restore only uses a valid backup, also replaces a corrupt database, and an uploaded database now updates the backup immediately (it was reverted by a larger old backup on the next start)
- (sadam6752-tech) Upload validates that every movie has an `id`; `/api/db/info` caches the movie count and no longer blocks the event loop
- (sadam6752-tech) Stopping a sync now waits for the process and really escalates to SIGKILL (the old check never fired); a stop also prevents switching to the next API key
- (sadam6752-tech) Switching to the next API key no longer risks an unhandled error; API key cooldowns survive adapter restarts
- (sadam6752-tech) Scheduled sync validates `HH:MM` (falls back to 03:00) and cannot fire twice in the same minute
- (sadam6752-tech) Security: for new instances the web server binds to the LAN IP by default (empty `bind`) instead of all interfaces; an unresolvable interface name no longer falls back to `0.0.0.0`. Existing instances keep their saved bind address - choose the LAN IP in the settings to apply it
- (sadam6752-tech) Add unit tests, remove unused code

### 1.1.2
- (sadam6752-tech) io-package.json (checker W1134): the `sync.stop` button is now write-only (`read: false`), like `sync.start` and `sync.reloadApp` - 1.1.1 only converted `sync.start`
- (sadam6752-tech) README: the state table marks `sync.start` and `sync.stop` as write-only buttons
- (sadam6752-tech) Trim `common.news` back to 7 entries (1.0.55 is dropped there and stays documented in this changelog)

### 1.1.1
- (sadam6752-tech) Code quality (checker E5004/E5005): the auto sync timers now use the adapter API (`adapter.setTimeout` / `adapter.setInterval`) so they are cleared automatically when the adapter is unloaded
- (sadam6752-tech) Code quality (checker E5043): built-in modules are imported with the `node:` prefix
- (sadam6752-tech) Code quality (checker E5049): removed the `process.env` usage when starting the sync script - compatible with compact mode again
- (sadam6752-tech) Repository (checker E0075): `eslint.config.js` replaced by `eslint.config.mjs`
- (sadam6752-tech) Repository (checker E5030): fixed `.releaseconfig.json` (`plugins` must be an array)
- (sadam6752-tech) Repository (checker E0036): updated the `@alcalzone/release-script` plugins to 5.2.x
- (sadam6752-tech) io-package.json (checker E1056/W1134): admin dependency `>=7.6.20`, button states are write-only (`read: false`)

### 1.1.0
- (sadam6752-tech) Maintenance release - no functional changes to the adapter
- (sadam6752-tech) CI: Node.js 26 added to the test matrix
- (sadam6752-tech) CI: restore the deploy job - releases are published automatically using npm "Trusted Publishing" (OIDC) including a provenance attestation
- (sadam6752-tech) README.md: complete MIT license text with contact address; "License" section moved to the end of the file
- (sadam6752-tech) LICENSE: add the contact address to the copyright line
- (sadam6752-tech) Update `@iobroker/testing` to 6.2.x
- (sadam6752-tech) Move older changelog entries to CHANGELOG_OLD.md

### 1.0.59
- (sadam6752-tech) Add navigation between app settings and the database backup manager: a "Open backup manager" link in the Settings tab, and a "Back to Settings" link on the backup page

### 1.0.58
- (sadam6752-tech) Add `@tsconfig/node22` and `tsconfig.json` with `extends` (checker rules S0085/S0088), matching the other adapters
- (sadam6752-tech) Add `prettier.config.mjs` required by `@iobroker/eslint-config`

> Versions 1.0.52, 1.0.53 and 1.0.54 were tagged but never published to npm — their deploy
> runs failed before Trusted Publishing was configured. The changes they describe are
> contained in 1.0.55, so they are listed below for history but are absent from `common.news`.

### 1.0.57
- (sadam6752-tech) Update `multer` to 2.x
- (sadam6752-tech) Remove the Content Filters section from the Synchronization tab: `Maximum Rating` was never read by any code, and minimum rating / minimum votes are already configured per API key
- (sadam6752-tech) Per-key filter fallbacks no longer use `||`, so a deliberate `0` in a key row is respected instead of being replaced by the default
- (sadam6752-tech) `Year To` in the API keys table no longer defaults to a hardcoded 2026; leave it empty and the current year is used
- (sadam6752-tech) Align request-limit fallbacks with the UI defaults (`dailyRequestLimit` fell back to 250 while the field default was 200)
- (sadam6752-tech) Migrate `admin/i18n` to the short format (`{lang}.json`, checker rule S5601) and extend from 3 to 11 languages
- (sadam6752-tech) Add the 8 admin strings that were never translated, including the whole Status tab; drop 3 orphaned keys
- (sadam6752-tech) Add missing Ukrainian entries to `common.titleLang` and `common.desc`
- (sadam6752-tech) Remove news entries for 1.0.52, 1.0.53, 1.0.54 and 1.0.56, which never reached npm (checker rule E2004)

### 1.0.56
- (sadam6752-tech) Update `multer` to 2.x
- (sadam6752-tech) Remove the Content Filters section from the Synchronization tab: `Maximum Rating` was never read by any code, and minimum rating / minimum votes are already configured per API key
- (sadam6752-tech) Per-key filter fallbacks no longer use `||`, so a deliberate `0` in a key row is respected instead of being replaced by the default

### 1.0.55
- (sadam6752-tech) Fix invalid dependabot schedule: with `interval: cron` the expression key is `cronjob`, not `cron`. Switched to `interval: weekly` to match the other adapters

### 1.0.54
- (sadam6752-tech) Add dependabot cooldown of 7 days (checker rule E8915) and a weekly cron schedule
- (sadam6752-tech) Ignore major `@types/node` bumps — the type definitions must stay within the Node major line the adapter runs on
- (sadam6752-tech) Add `.github/auto-merge.yml` (checker rule S8914)
- (sadam6752-tech) Restrict dependabot auto-merge: dev dependencies up to minor, runtime dependencies to patch only. The action defaults to merging everything including majors

### 1.0.53
- (sadam6752-tech) CI: bump `ioBroker/testing-action-check` to v2 (`testing-action-adapter` and `testing-action-deploy` have no v2 yet)
- (sadam6752-tech) CI: Node.js 24 for the check and deploy jobs; test matrix reduced to 22.x / 24.x (Node 20 is end-of-life)
- (sadam6752-tech) Require Node.js `>=22`, matching the other adapters

### 1.0.52
- (sadam6752-tech) Fix CI: commit `package-lock.json` — `npm ci` cannot run without it
- (sadam6752-tech) Upgrade to Express 5; SPA fallback route adapted to path-to-regexp v8 (`'*'` -> `'/{*splat}'`)
- (sadam6752-tech) Update `@iobroker/adapter-core` to `^3.4.3`, `@iobroker/eslint-config` to `^2.3.4`
- (sadam6752-tech) Remove redundant `eslint` / `mocha` devDependencies (provided by `@iobroker/eslint-config` and `@iobroker/testing`)
- (sadam6752-tech) Fix broken `npm test` script (`test:js` failed with "No test files found")
- (sadam6752-tech) Trim `common.news` to 7 entries; fill missing changelog entries

### 1.0.51
- (sadam6752-tech) Replace `timePicker` with a text field for the sync time (`timePicker` rejects `default`/`help` in the jsonConfig schema)

Older changelog entries can be found in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

### 1.0.50
- (sadam6752-tech) Fix scheduled auto sync: per-key parameters (year range, min votes, min rating) are now passed correctly instead of falling back to the global content filters

### 1.0.49
- (sadam6752-tech) Add scheduled auto sync: run daily at a fixed time (HH:MM) instead of every N hours
- (sadam6752-tech) Remove redundant global year range fields — the year range is configured per API key

### 1.0.48
- (sadam6752-tech) Per-key request tracking: each API key keeps its own daily request counter, keyed by hash

### 1.0.47
- (sadam6752-tech) Fix `sync.totalMovies`: always report the real database count instead of the per-key counter
- (sadam6752-tech) Fix `sync.requestsUsed` / `sync.requestsRemaining` parsing from the sync script output

### 1.0.46
- (sadam6752-tech) Fix year range expansion: stop at the assigned range end and switch to the next key instead of expanding backwards

### 1.0.45
- (sadam6752-tech) Per-key year range and filters: each API key can define its own year range, min votes and min rating

### 1.0.44 (2026-03-30)
- (sadam6752-tech) Add CI/CD workflow, dependabot, release-script
- (sadam6752-tech) Use node: prefix for built-in modules (path, fs, os)
- (sadam6752-tech) Fix unload: null references after cleanup
- (sadam6752-tech) Fix lint warnings in web-server.js and main.js

### 1.0.43 (2026-03-19)
- Add EU server mirror option (eu-api.poiskkino.dev) for users in Europe where main API is not accessible

### 1.0.42 (2026-03-18)
- Replace log.info with log.debug for startup/shutdown details (adapter starting, ready, cleanup, database info)

### 1.0.0 (2026-03-11)
- First stable release
- Web server for PWA hosting
- Synchronization management with Kinopoisk API
- Multi-language support (DE, EN, RU, FR, IT, ES, PL, PT, NL, ZH-CN)
- Real-time progress monitoring
- Multiple API key support with rotation
- Configurable filters (rating, votes, year range)

### 0.1.0 (2026-03-09)
- Initial development release
