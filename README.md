# Dispatcharr EPG Viewer

> **AI-assisted:** The recent additions to this project, including parts of this README, were produced with the help of an AI coding assistant.

A small browser-based viewer for the XMLTV guide that [Dispatcharr](https://github.com/Dispatcharr/Dispatcharr) outputs (e.g. `http://192.168.0.154:9191/output/epg`).

- Classic dark EPG grid: channels down the left, time across the top, programs as cells (title + description) sized by duration
- **Movies** and **Shows:** two separate VOD tabs that browse and search the Dispatcharr catalogue as a poster grid — a movie search returns movies only, a show search returns shows only — open a movie or a series' episodes and play them on an AerioTV box
- Red "now" line, `‹ ›` / `« »` navigation, selectable 2/4/6/12-hour window; tap a program for full details
- Search **channel names, program titles and program descriptions** (toggle each on/off)
- Multi-word search (all words must match), highlighted results; tap a result to jump to it in the guide
- Works on PC, Android and iPad browsers on your local network, channel logos included (loopback logo URLs from the guide are rewritten to the Dispatcharr host, so they load on a phone or tablet too)
- **Remote play:** send a channel to an [AerioTV](https://github.com/jonzey231/AerioTV-Android) box on your network with one click (see below)
- **Home Assistant:** publishes what each box is playing (channel, now, next) over MQTT with auto-discovery (see below)
- You can also open a saved `.xml` file directly

## Movies and Shows (VOD)

The **Movies** and **Shows** tabs browse the same Dispatcharr catalogue AerioTV shows under *On Demand*:
poster grid, search, category filter, a detail drawer per title, and a season/episode list for series.
The two tabs are separate on purpose: **Movies** lists and searches `/api/vod/movies/` only and
**Shows** does the same with `/api/vod/series/`, so a search never mixes the two, and the category
drop-down only offers that type's categories.
The search box keeps a separate text per side: a movie title typed in **Movies** does not follow you back to
the guide (where it would have turned the channel grid into a list of unrelated programme matches), and a
channel search does not filter the catalogue. Pressing **Guide** after a `?mode=movie` / `?mode=series`
session loads the guide then and there, so the tab is never blank.
Everything you press **▶** on is played **on the AerioTV box**, not in the browser: Dispatcharr VOD is
normally MKV behind a one-time 301 session URL, which browsers cannot play reliably. A remux or
transcode proxy would be a different, much bigger project.

It needs the same `DISPATCHARR_API_KEY` as remote play, because browsing reads
`/api/vod/all/`, `/api/vod/movies/`, `/api/vod/series/`, `/api/vod/episodes/` and
`/api/vod/categories/` on your Dispatcharr. Posters are relayed through this server
(`/api/vod/image?type=movie&id=…`) so a phone never has to reach a loopback or provider-CDN URL.

The **Poster size** control in the catalogue sets how large a card may be, which is what fixes the
grid: on a 2350 px desktop the Small default gives 15 per line (4-5 rows on screen), Large 8, Huge 6
(about two rows) and Giant 5; a phone stays on small tiles because the CSS caps them at 102 px. The
choice is remembered per device, and the poster is fetched at the size that screen really shows (a
zoom of 2x of the tile), so a phone still asks for a 300 px file (~18 KB) while a zoomed desktop asks
for 600 px (~55 KB); each size is cached separately, so switching back is instant.

The poster proxy prefers Dispatcharr's `vodlogos/<id>/cache/` (a 600x900 portrait, the 2:3 shape of
the cards) over `/vod/<type>/<id>/image/` (usually a 1280x720 backdrop that the cards would crop
anyway), shrinks each poster once to a JPEG of the requested width (`sharp`, quality 72), writes it to
`<DATA_DIR>/posters/` and keeps the bytes in memory (LRU, 128 MB). So the resize costs one CPU blip the
first time a size of a poster is seen on that box and nothing afterwards, not even across restarts;
recent misses are remembered for ten minutes. Without `sharp` installed posters are passed through
unshrunk, so the app still runs. Dispatcharr serves posters at roughly a dozen a second and has none
at all for a good share of the catalogue: those cards show the title's initials instead of an empty
tile (`A+ - The Changeling (2023)` is one, on the upstream side).

How playback works, with no change to the AerioTV app: the viewer sends the companion remote's own VOD
command, `{"cmd":"playVod","videoId":"<uuid>","isEpisode":false}` (or `true` with an episode's
uuid). The box resolves the stream from the uuid alone, so a title that is not in its synced
catalogue still plays — only the on-screen title falls back to "On Demand".

Search matches **titles** by default (the typed list's own search). Tick **Match descriptions** (or set
`SEARCH_MODE=typed`) to search names, descriptions and genres together, inside the current tab's type
only. Categories are pinned to their type (`name|movie` / `name|series`) because Dispatcharr splits on
the last pipe and provider groups are literally named things like `|DE| NETFLIX`.

If you would rather keep the catalogue out of the guide, leave `DISPATCHARR_API_KEY` unset: the tabs
then say so and the guide behaves exactly as before. `http://<ip-of-that-machine>:7421/?mode=movie`
(or `?mode=series`) opens straight into one catalogue tab without loading the guide first; `?mode=vod`
still works and opens Movies.

Check the API from a shell before blaming the browser:

```bash
curl -s localhost:7421/api/vod/categories | head -c 300
curl -s "localhost:7421/api/vod/all?page=1&page_size=5"
curl -s "localhost:7421/api/vod/all?search=matrix&page=1"
```

## Why a server?

Browsers block pages from reading another host's XML (CORS), and an `https` page can't call an `http` address. The tiny Node server in this repo serves the page and relays the EPG request, so everything works from any device. It has only three small dependencies (`ws`, `bonjour-service`, `mqtt`).

## Run it

Requires Node 18+.

```bash
npm install
node server.js
# or with your EPG URL pre-filled:
EPG_URL=http://192.168.0.154:9191/output/epg node server.js
```

Then open `http://<ip-of-that-machine>:7421` from any device on your network.

### Docker

```bash
docker build -t epg-viewer .
docker run -d --name epg-viewer --network host -v epg-viewer-data:/data \
  -e EPG_URL=http://192.168.0.154:9191/output/epg \
  -e DISPATCHARR_API_KEY=your-api-key epg-viewer
```

`--network host` lets the container see AerioTV boxes (mDNS does not cross Docker's default bridge). The volume keeps the pairing tokens.

## Remote play on AerioTV

> Companion to [**AerioTV for Android**](https://github.com/jonzey231/AerioTV-Android), an open-source IPTV client for phones, tablets, and Google TV / Android TV. This viewer is the browse-and-send side; AerioTV is the playback side.

Click **▶** on a channel row (or open a program and press **Play this channel on TV**) to make an AerioTV box tune that channel. No change to the AerioTV app is needed: the viewer server uses the app's built-in companion-remote feature.

1. AerioTV must be running on the box. Give each box a name in Android (Settings > Device name), or rename it in the viewer (**📺 TVs > Rename**), e.g. "Bedroom" or "Living Room".
2. Set `DISPATCHARR_API_KEY` (and `DISPATCHARR_URL` unless it is the same host as `EPG_URL`) so the viewer can look up each channel's id. It is the same API key AerioTV uses (Dispatcharr user settings).
3. Open **📺 TVs**, press **Pair** next to a box, and type the 6-digit code shown on its screen. Pairing is remembered in `DATA_DIR`.
4. Pick the target box in the drop-down next to **📺 TVs**, then use ▶.

Channels are matched by tvg-id, EPG data id, channel number, then name. If a channel can't be matched you get a message instead of a silent failure.

## Home Assistant over MQTT

The viewer publishes the currently playing channel and programme to Home Assistant, so you can
show it on a dashboard or trigger automations (e.g. dim the lights when the news starts). It uses
MQTT with Home Assistant's discovery, so **nothing needs to be added in HA by hand**: one device
per AerioTV box appears under Settings > Devices & services > MQTT, each with three sensors:

| Entity | State | Attributes |
|---|---|---|
| `sensor.<tv>_channel` | channel name | `number`, `uuid`, `xmltv_id` |
| `sensor.<tv>_now_playing` | programme title | `description`, `sub`, `category`, `start`, `stop`, `duration`, `progress` |
| `sensor.<tv>_next_program` | next programme title | same fields |

The channel comes from the AerioTV box itself: it pushes a now-playing update whenever its channel
changes, whether the change came from the guide's ▶ button or from the TV's own remote.

All it needs is the address of the same MQTT broker Home Assistant already uses, plus credentials:

```bash
docker run -d --name epg-viewer --network host -v epg-viewer-data:/data   -e EPG_URL=http://192.168.0.154:9191/output/epg   -e DISPATCHARR_API_KEY=your-api-key   -e MQTT_URL=mqtt://192.168.0.10:1883   -e MQTT_USERNAME=mqtt -e MQTT_PASSWORD=your-mqtt-password   epg-viewer
```

Since it runs in the Dispatcharr container, the same settings go in that container's `environment:`
block (or its `.env`). Prefer a file over long command lines: copy `.env.example` to `.env` next to
`server.js` and fill it in. `.env` is git-ignored.

Settings files are read in this order, and a key that is already set is never overwritten:

1. real environment variables (`docker run -e`, compose `environment:`, systemd `Environment=`)
2. `.env` next to `server.js`
3. `epg-viewer.env` next to `server.js` — same folder, non-hidden name, for installs that keep it there
4. `/etc/epg-viewer.env` — still read, so older installs keep working unchanged

`ENV_FILE=/one.env,/two.env` replaces that list. At startup the log names each file it read and how
many values came from it, e.g. `Settings files: /opt/dispatcharr-epg-viewer/epg-viewer.env (4 values)`,
and `GET /api/now` repeats that (file names and counts only, never values).

Only one instance of a key is used: the first one seen wins, so delete a blank `KEY=` line you no
longer want rather than adding a second one below it.

Notes:

- `MQTT_URL` must be reachable **from inside the container**: the broker's LAN IP or a compose
  service name, not `localhost` (that would be the container itself).
- If your broker uses TLS, use `mqtts://host:8883` and make sure the CA is trusted in the image.
- Leave `MQTT_URL` empty and the feature stays completely off (no connection is attempted).
- State is published with the retained flag, so HA shows the right thing immediately after a restart
  of either side, and the entities go `unavailable` when the viewer stops.
- Topics: `epgviewer/<box>/state` (JSON), `epgviewer/<box>/availability`, `epgviewer/availability`.
- `GET /api/now` shows the same state as plain JSON, handy for checking before HA is involved.

## Wall display (Cheap Yellow Display)

`esphome/cyd-now-playing.yaml` is a reference ESPHome config for an ESP32-2432S028R ("Cheap Yellow
Display"): channel, now playing with a live progress bar, next up and a clock, all from the retained
`epgviewer/<tv id>/state` topic, plus a dimmable backlight whose level survives a reboot.
`GET /api/now` prints the exact `state_topic` for each box.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `7421` | Port to listen on |
| `EPG_URL` | empty | Pre-filled EPG URL |
| `DISPATCHARR_URL` | origin of `EPG_URL` | Dispatcharr base URL, e.g. `http://192.168.0.154:9191` |
| `DISPATCHARR_API_KEY` | empty | Enables remote play (channel lookup) and the Movies / Shows tabs |
| `SEARCH_MODE` | `all` | `all` searches titles via `/api/vod/all/`; `typed` searches movies+series (names, descriptions, genres) |
| `DRY_RUN` | off | Set to `1` to log the `playVod` frame instead of sending it — lets you exercise the VOD UI with no TV present |
| `DATA_DIR` | `./data` | Where pairing tokens and TV names are stored |
| `MANUAL_TVS` | empty | Fallback if mDNS can't find a box: `Bedroom=192.168.0.50:41234` (the port changes whenever AerioTV restarts) |
| `ALLOW_ANY_HOST` | off | Set to `1` to allow non-LAN EPG URLs (by default only private/local hosts can be fetched) |
| `MQTT_URL` | empty | Enables Home Assistant publishing, e.g. `mqtt://192.168.0.10:1883` |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | empty | Broker credentials |
| `MQTT_PREFIX` | `epgviewer` | State topic prefix |
| `MQTT_DISCOVERY_PREFIX` | `homeassistant` | Must match HA's discovery prefix |
| `MQTT_CLIENT_ID` | `epgviewer-<pid>` | Only needed with several instances |
| `NOW_PLAYING_TICK_MS` | `30000` | How often "now"/"next" are re-checked for programme rollovers |
| `EPG_CACHE_MS` | `600000` | How long the server-side parsed guide is cached |
| `ENV_FILE` | not set | Comma-separated list of settings files, replacing the default `.env` + `/etc/epg-viewer.env` |

Do not expose this server to the internet: anyone who can reach it can change channels on your paired TVs
and start movies on them.

## Contributors

- **Marc Grosplombs** — the application: guide grid, remote play on AerioTV, Home Assistant publishing,
deployment.
- **Particle-1** — a large language model by Particle AI, driving the code through the free-pi
coding-agent CLI (December 2026): the Movies / Shows catalogue split, the guide and drawer fixes,
episode loading through the series detail call, and the poster pipeline (portrait source, `sharp`
resize with an on-disk cache, the poster size control) with the measurements quoted above.

Commit messages describe what each change does and why; they are authored by the repository owner.
AI-assisted work is noted at the top of this file, and nothing here was written by an AI unnoticed —
every change was reviewed against the running instance before it was deployed.
