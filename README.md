# Dispatcharr EPG Viewer

A small browser-based viewer for the XMLTV guide that [Dispatcharr](https://github.com/Dispatcharr/Dispatcharr) outputs (e.g. `http://192.168.0.154:9191/output/epg`).

- Classic dark EPG grid: channels down the left, time across the top, programs as cells (title + description) sized by duration
- Red "now" line, `‹ ›` / `« »` navigation, selectable 2/4/6/12-hour window; tap a program for full details
- Search **channel names, program titles and program descriptions** (toggle each on/off)
- Multi-word search (all words must match), highlighted results; tap a result to jump to it in the guide
- Works on PC, Android and iPad browsers on your local network, channel logos included (loopback logo URLs from the guide are rewritten to the Dispatcharr host, so they load on a phone or tablet too)
- **Remote play:** send a channel to an [AerioTV](https://github.com/jonzey231/AerioTV-Android) box on your network with one click (see below)
- **Home Assistant:** publishes what each box is playing (channel, now, next) over MQTT with auto-discovery (see below)
- You can also open a saved `.xml` file directly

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
| `DISPATCHARR_API_KEY` | empty | Enables remote play (channel lookup) |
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

Do not expose this server to the internet: anyone who can reach it can change channels on your paired TVs.
