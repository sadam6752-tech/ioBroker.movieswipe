![Logo](admin/movieswipe.png)

# ioBroker.movieswipe

![Stable](https://iobroker.live/badges/movieswipe-stable.svg)
[![NPM version](https://img.shields.io/npm/v/iobroker.movieswipe.svg)](https://www.npmjs.com/package/iobroker.movieswipe)
[![Downloads](https://img.shields.io/npm/dm/iobroker.movieswipe.svg)](https://www.npmjs.com/package/iobroker.movieswipe)
[![License](https://img.shields.io/github/license/sadam6752-tech/ioBroker.movieswipe.svg)](LICENSE)

[![NPM](https://nodei.co/npm/iobroker.movieswipe.png?downloads=true)](https://nodei.co/npm/iobroker.movieswipe/)

[![Test and Release](https://github.com/sadam6752-tech/ioBroker.movieswipe/actions/workflows/test-and-release.yml/badge.svg)](https://github.com/sadam6752-tech/ioBroker.movieswipe/actions/workflows/test-and-release.yml)
![Number of Installations](https://iobroker.live/badges/movieswipe-installed.svg)

## MovieSwipe PWA Adapter for ioBroker

This adapter integrates the MovieSwipe Progressive Web Application (PWA) into ioBroker, providing:

- **Web Server** - Hosts the MovieSwipe PWA application
- **Database Synchronization** - Manages movie database updates from Kinopoisk API
- **Configuration** - Easy setup through ioBroker admin interface
- **Monitoring** - Real-time sync status and progress tracking

## Features

### 🎬 MovieSwipe PWA
- Swipe-based movie discovery interface
- Mood-based movie recommendations
- Advanced filtering (genres, countries, content types, ratings)
- Favorites management
- Multi-language support (Russian, English, German)
- Dark theme optimized
- Offline-capable PWA

### 🔄 Synchronization Management
- Multiple API key support with automatic rotation
- Configurable search criteria (rating, votes, year range)
- Real-time progress monitoring
- Automatic error handling and retry logic
- Manual and scheduled synchronization

### 📊 Monitoring
- Connection status
- Sync progress (0-100%)
- Total movies in database
- API requests usage
- Last sync timestamp
- Error reporting

## Installation

1. Open the ioBroker Admin interface
2. Go to the "Adapters" tab
3. Search for "movieswipe"
4. Click "Install"

> The adapter is not part of the official ioBroker repository yet, so it may not show up in the
> adapter search. In that case install it by name from the ioBroker console with
> `iobroker install iobroker.movieswipe`.

## Configuration

### Basic Settings

| Setting | Description | Default |
|---------|-------------|---------|
| **Bind IP address** | Interface/IP the web server listens on. Empty = first LAN IPv4 address, `0.0.0.0` = all interfaces | empty (LAN IP) |
| **Port** | Web server port for PWA | 3000 |
| **Use HTTPS** | The web app also answers over HTTPS on its own port (see below) | off |
| **HTTPS port** | Port of the web app over HTTPS; must differ from the HTTP port | 3443 |
| **Backup access token** | Optional token required by `/backup.html` and `/api/db/*` (download/upload of the database). Empty = unprotected, so set it if the server is reachable from untrusted networks | empty |
| **API Keys** | Kinopoisk API keys (one or more) | [] |
| **Min Rating** | Minimum movie rating (0-10) | 5.0 |
| **Min Votes** | Minimum number of votes | 500 |
| **Year Range** | Start and end year for movies | 2020-2026 |

### HTTPS

iOS keeps a web app on the home screen with its offline data only when it comes from a secure origin. With **Use
HTTPS** the web server opens a second port (default 3443) that answers over HTTPS with a certificate of the
certificate collection of ioBroker (**Admin → Settings → Certificates**, the same pair the web adapter uses): choose
the public certificate, the private key and, if there is one, the chain. The address is in `server.httpsUrl`.

The HTTP port stays open: the Lampa plugin on TVs and players loads from it, and those devices do not accept a
self-signed certificate. With a self-signed certificate the phone asks once to trust it; after that, add the app to the
home screen from the HTTPS address. When the certificate cannot be loaded (none chosen, missing in the collection, the
port is taken), the HTTPS port stays closed and the log says why; HTTP keeps working.

### Advanced Settings

| Setting | Description | Default |
|---------|-------------|---------|
| **Auto Sync** | Enable automatic synchronization | false |
| **Sync Interval** | Hours between auto-sync | 24 |

## Usage

### Accessing the Application

After installation and configuration:

1. Start the adapter instance
2. Open the application URL (shown in `server.url` state)
3. Default: `http://YOUR_IOBROKER_IP:3000`

### Starting Synchronization

Set the `sync.start` state to `true` in the Objects tab to start synchronization.

### Updating the Application After Sync

After synchronization completes:

1. The `sync.reloadApp` state will be set to `true`
2. Open the MovieSwipe application in your browser
3. Press **F5** (or Ctrl+R) to refresh and clear the cache
4. Click "Update Catalog" button to reload movies from the database

**Important:** The application caches data in IndexedDB. You must refresh the page to see newly synchronized movies.

### Monitoring Progress

Monitor synchronization progress through the following states:
- `sync.status` - Current status (idle, running, completed, error)
- `sync.progress` - Progress percentage (0-100%)
- `sync.foundMovies` - Number of movies found in current sync
- `sync.newMovies` - Number of new movies added to database
- `sync.totalMovies` - Total movies in database
- `sync.totalMovies` - Total movies in database
- `sync.newMovies` - New movies added

## AI agents

The adapter answers `help` (`common.supportedMessages.help`), so an AI agent such as
[ioBroker.pi-agent](https://github.com/sadam6752-tech/ioBroker.pi-agent) finds its commands and can recommend what to
watch from the movie database. All commands are sent with `sendTo("movieswipe.0", command, {...})`:

| Command | Changes | What it does |
|---------|---------|--------------|
| `help` | no | Description for the agent and the list of commands |
| `suggest` | history | Random well rated titles of a type (`movie`, `series`, `cartoon`, `anime`, `any`) with optional genres, moods, rating, duration, years and country; leaves out what was watched, skipped or suggested in the last 30 days and logs the result as suggested. Each title has its poster URL, which the agent can send to Telegram as a photo (`type: "photo"`). Without a type it asks the agent to ask the user first |
| `search` | no | Search by words of the title, director or actors and by the same filters, sorted by rating, year or relevance |
| `getMovie` | no | Full card of a title (description, cast, poster) |
| `markMovie` | history | Mark a title as `watched` or `skipped` (never suggested again), or `clear` the mark |
| `history` | no | What was suggested, watched or skipped in a period (`days`, or `from` / `to`) |
| `genres` | no | Genre and mood keys of the database |
| `openInLampa` | TV screen | Opens the card of a title in the Lampa app on a TV or player (see below); `device` names the device when several are online |
| `lampaDevices` | no | Lampa devices that are online now |
| `addBookmark` | Lampa bookmarks | Adds a title (`id` from suggest/search, or a title in words) to a Lampa list (`list`: `book` default, `like`, `wath` = later, or a mark `look`, `viewed`, `scheduled`, `continued`, `thrown`) on all devices; needs the [Lampa sync](#lampa-sync) with bookmarks |
| `removeBookmark` | Lampa bookmarks | Removes a title from one list, or from all lists but the history |
| `bookmarks` | no | The titles in the Lampa lists, newest first |
| `markWatched` | Lampa bookmarks, history | Sets the Lampa mark `viewed` on all devices and marks the title watched in MovieSwipe |

The history is shared by the household. It lives in the instance data directory and in the ioBroker file storage
(`movieswipe.N.storage/agent-history.json`), so it is part of ioBroker backups. Swipes in the app itself stay in the
browser and are not part of it.

The search runs in a worker thread that loads the database on the first request and ends after ten minutes without
requests, so the adapter does not keep the large database in memory. The first answer after a pause takes a few
seconds.

### Data sources

In the settings (tab **General**, *Data source*) the movie database comes from one of two sources; each keeps its own database file:

- **PoiskKino** (default): Kinopoisk data in Russian, with a seed database in the package; API keys and their daily limit of 200 requests as described below.
- **TMDB**: titles and descriptions in the chosen language (or the language of ioBroker), director, cast and countries; a free API key (v3) of your account at themoviedb.org, non-commercial use. The first sync loads the database, later runs go on where the last one stopped; once everything is loaded, a run refreshes the last two years once a day.

The TMDB sync can not exceed the limits of TMDB: it sends one request at a time, at most 4 per second (TMDB allows about 40), waits for `Retry-After` when TMDB answers 429 and ends the run after three of them, and stops at the budgets of the tab **Synchronization** (requests per run 50-5000, per day 100-20000, counted over all runs of the day). Values outside these ranges are clamped.

Each language has a TMDB database of its own (`movies-tmdb-de-DE.json`, `movies-tmdb-ru-RU.json` …). A changed language loads a new database in that language; the database of the old language stays and is used again, without a new sync, when its language is chosen again. With **Delete the database when the language changes** the databases of the other languages are removed at the next start. The daily request budget counts the requests of all languages together.

**Further languages** keep the same titles in more languages: after the main language, each further language loads the titles of the main database by their ids (one request per title, no lists). While a further language misses titles, the requests of a run are shared between the languages. The MovieSwipe app loads the database of its own language when there is one (otherwise the main one) and switches when its language changes; favourites and marks stay, the ids are the same. AI agents pass the language they are spoken to in (`language` of `suggest`, `search`, `getMovie`) and get titles and descriptions in it; a title search also finds a title written in another language of the database.

**Online mode** (TMDB only, checkbox *Online mode*): no own database and no sync. AI agents ask TMDB on every request (search, suggest, details) and the app gets a list of popular titles of the filters, asked from TMDB. This is slower than with the own database and its cache: every answer waits for TMDB (about a second), the app has a smaller selection and shows director and cast only with a TMDB key in its own settings, and nothing works without internet. The same limits apply: one request at a time, at most 4 per second, the budget per day of the tab Synchronization (kept across restarts); answers are cached in memory (lists 6 hours, details 24 hours).

**Second source for AI agents.** When an agent looks for a title by name and the database of the chosen source does not have it, the adapter looks in the other source; such answers carry `source`. With PoiskKino as source this needs a TMDB API key (optional field). With TMDB as source, TMDB online is asked first (an own TMDB database may not be complete yet), then PoiskKino with its first API key and a budget of its own (*PoiskKino lookups per day*, 0-50, default 20), because the sync shares the 200 requests per day of that key. Suggestions always come from the chosen source only. The online mode exists for TMDB only: with 200 requests per day per key, PoiskKino can not answer every request of an agent.

### Languages

The MovieSwipe app speaks the eleven languages of ioBroker (the language of the browser by default). With the source PoiskKino the movie database is Russian; with TMDB it is in the language of the database and of its further languages, and the app loads the one of its own language. When the app is in a language the database does not have, the cards show the original title; with the TMDB API key of the adapter settings the card of a movie shows title and description from TMDB in the language of the app (the adapter asks TMDB, `/api/localize`; the app needs no key of its own). A key saved in the app by an older version is still used while the adapter has none.

### Lampa on the TV

The agent can open the card of a suggested title in [Lampa](https://github.com/yumata/lampa-source) on an Android TV,
a Dune HD player or any other device that runs it, so the user only has to press play. No Lampac server is needed:

1. In Lampa open **Settings → Extensions → Add plugin** and enter `http://<ioBroker address>:<port>/lampa.js` (the
   address of the MovieSwipe web server, see `server.url`).
2. Restart Lampa. Under **Settings → MovieSwipe** give the device a name, for example `Living room TV` or `Dune`.
3. Ask the agent for a movie and say "open it in Lampa".

The plugin keeps a request to the adapter open and receives the command at once. Lampa finds the title on TMDB by
its original title and year (MovieSwipe uses Kinopoisk ids) and opens its card; without an exact match it shows its
search for the title. The device must have Lampa open: a TV in standby or Lampa in the background does not answer.

**From the MovieSwipe app.** The card of a title in the MovieSwipe app has the button **Open in Lampa** while a Lampa
device is online; with several devices the app asks which one. Titles loaded from TMDB carry their TMDB id, so Lampa
opens exactly that title. With Lampa sync of bookmarks switched on, the button **Lampa bookmark** adds the title to the
Lampa bookmarks of all devices (or removes it); without a Lampa open, the bookmark waits as described under Lampa sync.
Only pages of the MovieSwipe web server itself may send these requests.

### Lampa sync

The same plugin keeps the Lampa data of all devices of the household the same, without a CUB account: watch progress
(time codes), bookmarks with history and marks, the "watched" marks of online sources and torrents, and the search
history. The copy lives in the file storage of ioBroker (`movieswipe.0.storage/lampa-sync.json`, next to the agent history), so backups take it along.

1. In the adapter settings, tab **Lampa sync**: switch it on, set a **sync key** (one for all devices), choose what is
   synced and save.
2. On each device add the plugin as `http://<ioBroker address>:<port>/lampa.js?key=<sync key>`, or keep the plugin
   address you already have and enter the key under **Settings → MovieSwipe → Sync key**.
3. Under **Settings → MovieSwipe** each device can choose per group: send and receive, only send, only receive, or
   off. For example a children's TV that receives bookmarks but keeps its search history to itself.

A device sends what changed a few seconds after the change and gets the changes of the other devices at once while
Lampa is open (through the request the plugin keeps open), otherwise when Lampa starts and every ten minutes.

How changes are merged:

- **Time codes:** per file the newer time code wins (Lampa stamps each one with the time of the change).
- **Bookmarks, watched marks, search history:** additions and removals are passed on; when two devices changed the same
  entry, the later change wins. Changes made while a device was offline are sent when it is back, so two devices that
  changed different things offline both keep their changes.
- **A new device** merges its data with the copy: nothing is lost, but an entry another device has removed before stays
  removed.
- Removals are remembered for 180 days; a device that stays offline longer may bring an old entry back.

The tab **Lampa sync** shows the devices with their last sync and their settings. **Reset sync copy** starts over:
with a device chosen, its data replaces the copy and then the data of the other devices (they keep their data until
that device has synced); with **All devices** the copy is built again from the data of every device. The state
`lampa.syncReset` does the same (write the device name or `all`).

**Bookmarks from the AI agent.** `addBookmark` writes into the same copy, so the bookmark shows on every device. The
copy only knows the Lampa cards (TMDB) of titles some device has bookmarked before; for a new title a device with
Lampa open looks it up on TMDB, the way `openInLampa` does, and the agent gets the answer within a few seconds. When
no Lampa is open, the bookmark waits (answer `queued`, `bookmarks` lists it as `pending`) and is added when a device
opens Lampa.

When a device is signed in to CUB, Lampa syncs its bookmarks and time codes through CUB; the plugin then leaves these
two groups alone on that device and syncs only the rest. The settings of Lampa are not synced.

**Plugins** (off by default, switch on "Plugins" in the tab): a plugin added on one device is offered to the others.

- It arrives **switched off**. When Lampa is open (and no video plays), the device asks "New plugin from <device>: …
  — switch it on?" in the language of Lampa; **Switch on** switches it on and loads it at once, **Not now** leaves it off (it can be switched on
  later under Settings → Extensions).
- Only additions travel: a plugin removed or switched off on one device stays as it is on the others, and the sync never
  changes the status of a plugin a device already has.
- Plugins Lampa refuses (its built-in list and `plugins_blacklist` of CUB) are neither sent nor taken.
- The MovieSwipe plugin itself is never synced, and a `key` parameter is removed from every address, so no key travels
  to other devices.
- The tab lists the plugins of the copy and the device each came from. **Remove from the copy** stops offering one to
  other devices; devices that have it keep it.

## States

### info.*
| State | Type | Description |
|-------|------|-------------|
| `info.connection` | boolean | Adapter connection status |

### sync.*
| State | Type | R/W | Description |
|-------|------|-----|-------------|
| `sync.start` | boolean | W | Start synchronization trigger (write-only button) |
| `sync.stop` | boolean | W | Stop synchronization trigger (write-only button) |
| `sync.status` | string | R | Current status (idle/running/error/completed) |
| `sync.progress` | number | R | Progress percentage (0-100) |
| `sync.currentStep` | string | R | Current synchronization step |
| `sync.totalMovies` | number | R | Total movies in database |
| `sync.newMovies` | number | R | New movies added in last sync |
| `sync.requestsUsed` | number | R | API requests used |
| `sync.requestsRemaining` | number | R | API requests remaining today |
| `sync.lastSync` | string | R | Last sync timestamp (ISO 8601) |
| `sync.error` | string | R | Error message (if any) |

### server.*
| State | Type | Description |
|-------|------|-------------|
| `server.url` | string | Application URL |
| `server.httpsUrl` | string | Application URL over HTTPS (empty when HTTPS is off or unavailable) |
| `server.port` | number | Server port |
| `server.running` | boolean | Server running status |

### lampa.*
| State | Type | R/W | Description |
|-------|------|-----|-------------|
| `lampa.syncDevices` | string | R | Devices of the Lampa sync with last sync and settings (JSON) |
| `lampa.syncLastChange` | string | R | Time of the last change of the sync copy |
| `lampa.syncReset` | string | W | Reset the sync copy: name of the device whose data is taken, or `all` |

## API Keys

Get your Kinopoisk API key at https://api.kinopoisk.dev/ and add it to the adapter configuration.

Free tier provides 200 requests per day per key. You can add multiple keys for extended limits.

## Troubleshooting

### Web Server Not Starting
- Check if port is already in use
- Try changing port in configuration
- Check adapter logs for errors

### Synchronization Fails
- Verify API key is valid
- Check internet connection
- Review error message in `sync.error` state
- Check adapter logs

### PWA Not Loading
- Ensure web server is running (`server.running` = true)
- Check firewall settings
- Verify URL in `server.url` state

## Changelog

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

Older changes are in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

## Credits

- **MovieSwipe PWA** - Original application
- **Kinopoisk API** - Movie database provider
- **ioBroker** - Smart home platform

## Support

- **GitHub Issues**: https://github.com/sadam6752-tech/ioBroker.movieswipe/issues
- **ioBroker Forum**: https://forum.iobroker.net/

---

**Made with ❤️ for ioBroker community**

## License

MIT License

Copyright (c) 2026 sadam6752-tech <sadam6752@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
