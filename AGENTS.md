# AGENTS.md — dispatcharr-vod-viewer

> **Implemented on branch `vod` of `dispatcharr-epg-viewer`, not as a separate repo.**
> The VOD work landed inside the EPG viewer as a second tab ("Movies & Shows") off
> `remote-play-HA`, default port **7421**, nothing removed from the guide. The module map below
> therefore reads: `dispatcharr.js` = VOD client + channel lookup, `remote.js` = + `playVod`,
> `server.js` = guide + `/api/vod/*` + `/api/tvs/:id/play-vod`, `index.html` = guide + catalogue.
> See "Wire facts verified on this build" at the end before trusting any shape in §5.

Build a small LAN-only Node server that browses, searches and plays **Dispatcharr VOD**
(movies, series, episodes) on **AerioTV** Android TV boxes from a normal web browser.

It is the sibling of `dispatcharr-epg-viewer` and must stay the same shape: no build step, no
framework, no bundler, two npm dependencies, a few hundred lines per file, a dark one-page UI.

**This document is self-contained.** Every protocol and API fact in it was verified against
`jonzey231/AerioTV-Android`, `TheRealGrosPlombs/dispatcharr-epg-viewer` and
`Dispatcharr/Dispatcharr` source. Do not re-derive them; do not "improve" them from memory.
If a fact here contradicts what you see on the wire, stop and report it — do not improvise.

---

## 1. The single most important fact

**Do not modify AerioTV-Android. Nothing in the Android app needs to change.**

AerioTV's LAN companion remote already implements VOD playback. `core/cast/CastControl.kt`:

```
CMD_PLAY_VOD = "playVod"
KEY_VIDEO_ID = "videoId"        // Dispatcharr movie uuid, or episode uuid
KEY_IS_EPISODE = "isEpisode"    // boolean
```

`CompanionHostController.handleControl()` maps it to `PlayRequest.Vod(videoId, isEpisode)` →
`MainActivity` collects `playRequests` → `DeepLinkTarget.VodPlay` → `Routes.vodPlayer(uuid)` or
`Routes.vodEpisodePlayer(uuid)` → `OnDemandViewModel.resolveMovieUrl(uuid)` →
`GET /proxy/vod/movie/<uuid>` → 301 to a one-time session URL → the TV's own ExoPlayer.

It resolves **by uuid alone**, so a movie the TV has never catalogued still plays. A missing catalog
row only costs the on-screen title (falls back to "On Demand") and resume position. Both are cosmetic.

Related, already-verified command set on the same socket (all take `"cmd"`):
`setChannel` (`channelId`), `playVod`, `playRecording` (`url`, `title`), `play`, `pause`, `toggle`,
`stop`, `goLive`, `seekBy` (`deltaMs`), `seekWall` (`targetWallMs`), `setSpeed`, `setAspect`,
`getState`, `hello`; the TV answers `receiverInfo` and `state`.

---

## 2. Constraints that dictate the design

1. **`DISPATCHARR_API_KEY` is mandatory** here (unlike the EPG viewer, where it was optional).
   Browsing needs it, not just playback.
2. **The TV must be foregrounded with AerioTV open.** `CompanionHostController.start()` is gated on
   `isTv()`, and `stopAdvertising()` closes the WebSocket server on `onStop`. The listen port is
   **ephemeral** and changes on every app launch, so mDNS discovery (or `MANUAL_TVS`) is required.
3. **The socket must be opened by Node, never by a browser.** AerioTV rejects WebSocket upgrades that
   carry an `Origin` header. The `ws` client sends none.
4. **Pairing once per TV** with a 6-digit code shown on the TV; the issued token is remembered in
   `DATA_DIR` (`tvs.json`). A wrong code rotates the code on the TV and counts against a per-connection
   budget (the TV drops the connection after 5 misses).
5. **LAN only.** Never expose this server to the internet: anyone who can reach it can drive the TV.

---

## 3. Repo layout (exact)

```
dispatcharr-vod-viewer/
  package.json          name + start script, deps: bonjour-service ^1.3.0, ws ^8.18.0, engines node>=18
  server.js             HTTP routes, LAN guard, static page
  remote.js             mDNS discovery + pairing + authed socket pool + playVod
  dispatcharr.js        Dispatcharr REST client for VOD (X-API-Key)
  index.html            the whole UI: inline CSS + JS, no CDN, no framework
  Dockerfile            node:20-alpine, --network host in the run command
  .gitignore            node_modules/, data/
  .dockerignore         node_modules, data, .git
  README.md             env table, pairing steps, Docker, screenshot-free
```

Default port **7422** (7421 is the EPG viewer). Repo/branch: `main`, one commit per build step is fine.

---

## 4. Server HTTP surface

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | serves `index.html` |
| GET | `/api/config` | `{dispatcharrUrl, gap: "playEnabled" bool, categoryCount}` — **no key, ever** |
| GET | `/api/vod/all?search=&category=&page=&type=movie\|series` | unified browse + search |
| GET | `/api/vod/movies?...`, `/api/vod/series?...` | typed browse (fallback path, see §5.4) |
| GET | `/api/vod/series/:id/episodes` | episode list for the drawer |
| GET | `/api/vod/categories` | id ↔ name, `category_type` |
| GET | `/api/vod/item?type=movie\|series&id=` | detail (+ provider-info when cheap) |
| GET | `/api/tvs` | `{tvs:[{id,name,deviceName,paired,address}], playEnabled}` |
| POST | `/api/tvs/:id/pair-start` | TV displays a code |
| POST | `/api/tvs/:id/pair-confirm` `{code}` | saves the token |
| POST | `/api/tvs/:id/unpair` | forgets the token |
| POST | `/api/tvs/:id/rename` `{name}` | friendly name |
| POST | `/api/tvs/:id/play-vod` `{videoId, isEpisode, title}` | sends `playVod` |

Rules for every route:

- Responses `Cache-Control: no-store` unless explicitly cached (§5.5).
- Upstream failures → HTTP 502 with `{error: "<human readable>"}`; never leak the API key.
- Request bodies capped at 10 KB, JSON parsed defensively (mirror the EPG viewer's `readJson`).
- `path` traversal is impossible: only these routes exist, and `/` serves one fixed file.

---

## 5. Dispatcharr VOD API (verified from upstream `apps/vod/`)

Base: `DISPATCHARR_URL` (defaults to the origin of `DISPATCHARR_URL`/whatever is configured).
Auth headers, both sent, exactly like the Android client and the EPG viewer:

```
X-API-Key: <key>
Authorization: ApiKey <key>
Accept: application/json
```

### 5.1 Endpoints

| Purpose | Endpoint |
|---|---|
| Unified movies+series | `GET /api/vod/all/?search=&category=&page=&page_size=` |
| Movies | `GET /api/vod/movies/?search=&category=&ordering=&year=&page=&page_size=` |
| Series | `GET /api/vod/series/?search=&category=&ordering=&year=&page=&page_size=` |
| Episodes of a series | `GET /api/vod/episodes/?series=<id>&page_size=100` |
| All categories | `GET /api/vod/categories/` |
| Rich detail | `GET /api/vod/movies/<id>/provider-info/`, `GET /api/vod/series/<id>/provider-info/` |
| Provider copies | `GET /api/vod/movies/<id>/providers/` |
| Poster | `GET /api/vod/movies/<id>/image`, `GET /api/vod/series/<id>/image` |

### 5.2 Pagination and limits

- `VODPagination`: `page_size` default 20, **`max_page_size` 100**, query params `page` and `page_size`.
  Any `page_size` you send is silently clamped to 100. Paginate; never try to slurp the catalog.
- List endpoints return either `{count,next,previous,results:[…]}` or a bare array depending on the
  endpoint — handle both (`Array.isArray(body) ? body : body.results || []`), and follow `body.next`
  by keeping only `pathname + search` and re-attaching your own base (the server may emit an internal
  hostname for `next`). The EPG viewer's `getAll()` already does exactly this; reuse it.

### 5.3 Row shape (what the UI may rely on)

`/api/vod/all/` rows: `id`, `uuid`, `name`, `description`, `year`, `rating`, `genre`, `duration`
(null for series), `created_at`, `updated_at`, `custom_properties`, `logo_id`, `logo_name`,
`logo_url`, `content_type` (`"movie"` | `"series"`).

`/api/vod/movies/`, `/api/vod/series/` rows additionally nest `logo: {id,name,url}` and carry
`custom_properties.category_id`. **The movie/series list rows do not carry the category name** — join
`custom_properties.category_id` against `/api/vod/categories` if you want a group chip on a card.

`/api/vod/episodes/?series=<id>` rows carry `id`, `uuid`, `name`, `season_number`, `episode_number`,
`description`, `duration`, and a nested `series` object. **The episode `uuid` is the value to send with
`isEpisode:true`.**

### 5.4 Search semantics (differ per endpoint — respect this)

- `/api/vod/all/?search=` does a **case-insensitive LIKE against `name` only** (movies.name,
  series.name). Hand-written raw SQL, and it logs at ERROR level on every call.
- `/api/vod/movies/?search=` uses DRF SearchFilter over **`name`, `description`, `genre`**.
- `/api/vod/series/?search=` same three fields.

Therefore: use `/api/vod/all/` for the default grid and the search box, and fall back to
`/api/vod/movies/` + `/api/vod/series/` when (a) the user asks for description/genre matching, or
(b) the box's library is large and `/api/vod/all/` is measurably slow. Put the choice behind
`SEARCH_MODE=all|typed` (default `all`) and document it in the README.

`category` accepts `name` or `name|movie` / `name|series`. **Always pin the type** — upstream splits on
the LAST pipe, so a provider group literally called `|DE| NETFLIX` needs `|movie` appended too.

### 5.5 Caching

- `/api/vod/categories/` — cache 10 minutes in memory (it also lazily creates "Uncategorized").
- Categories/`playEnabled` are cheap; do **not** cache list or search responses.
- Do not retry a key that Dispatcharr rejected: the server throttles bad keys per IP (10/minute), and
  the EPG viewer's approach of marking a rejected key and skipping it is the right one.

### 5.6 Posters

`/api/vod/movies/<id>/image` and `/api/vod/series/<id>/image` are declared
`permission_classes=[AllowAny]`, so they normally work without a key. `logo.url` may however point at
an external provider CDN. Plan for a lazy-loading `<img>` with an `onerror` placeholder; only add the
optional `/api/img?u=` proxy (LAN-guarded, key-attached, allowlisted host) if real poster URLs turn out
to 401. Never inline the API key into the page.

---

## 6. Companion remote wire protocol (reuse, do not redesign)

Start from the EPG viewer's `remote.js` and change as little as possible. Recap of what it does, so a
rewrite stays compatible:

**Discovery** — browse `_aeriotv._tcp` (Bonjour/NSD) with `bonjour-service`, prefer an IPv4 address,
key TVs by the TXT record `id` (stable per TV), re-ask `browser.update()` every 30 s.
Fallback `MANUAL_TVS="Bedroom=192.168.0.50:41234,Living Room=192.168.0.61:41235"` for Docker bridges
that do not forward multicast. The port changes whenever AerioTV restarts, so always prefer mDNS.

**Connection** — plain `ws` client to `ws://<host>:<port>/remote`. No `Origin` header. Per-step timeout
6 s, idle socket closed after 5 min, one pooled socket per paired TV.

**Frames**

```
TV  -> us   {"t":"hello","v":1,"device":"<name>","needsPairing":<bool>,"nowPlaying":"<title|>"}
us  -> TV   {"t":"auth","token":"<remembered|>","code":"<typed|>"}
TV  -> us   {"t":"authOk","token":"<token>"} | {"t":"authFail","reason":"badCode"|"badToken"}
us  -> TV   {"cmd":"playVod","videoId":"<uuid>","isEpisode":false}
```

Discriminator: a frame is a session message when it has a non-blank `"t"`, otherwise it is a command
carrying `"cmd"`. Everything except `t:"auth"`/`t:"hello"` is refused until authenticated.

**Pairing** — `pair-start` opens the socket and sends `{"t":"auth","token":"","code":""}`; the TV then
shows a 6-digit code on screen and keeps it alive only while that socket stays open (budget 3 min).
`pair-confirm` sends the typed code on the **same** socket; `authOk` returns the token to persist.
A wrong code rotates the displayed code ("Wrong code. A new code is now on the TV screen."). A stale
token is deleted and surfaces as `needsPairing` → HTTP 409 so the UI can offer Pair again.

**The only new code** is `playVod(tvId, videoId, isEpisode)`: same auth+pool path, then
`sendJson(conn, {cmd:'playVod', videoId, isEpisode: !!isEpisode})`. Log which TV and which uuid was
asked for. Mirror the EPG viewer's error surface: unknown TV → 404, not paired → 409, TV unreachable →
502 with a readable message ("TV did not answer (is AerioTV open on it?)").

**State** — `DATA_DIR/tvs.json`, `{tokens:{tvId:token}, names:{tvId:name}}`, written `0600`. Never log
tokens or the API key.

---

## 7. UI spec (single `index.html`, inline CSS + JS)

Same visual language as the EPG viewer: `#000` background, `#0d0f14` panels, `#23262e` lines,
`#e8eaf0` text, `#4da3ff` accent, `system-ui`, `16px` inputs (no iOS zoom), works from 320 px to desktop.

- **Header row 1** — search input (debounced ~250 ms, Enter submits), Movie / Series / All segmented
  filter, and the TV target drop-down + 📺 TVs button.
- **Header row 2** — category rail (horizontal scroll of pills from `/api/vod/categories`, typed values
  `name|movie` / `name|series`), a status line (`N titles`, errors in red).
- **Body** — responsive CSS grid of poster cards: poster 2:3 with `loading="lazy"`, title, year, type
  badge, rating. Infinite scroll, 100 per page, "Load more" fallback button.
- **Drawer** (click a card, closes with Esc / backdrop):
  - movie → plot, cast (from `provider-info` if it loads), a big **▶ Play on TV** button.
  - series → season selector + episode list, each row with its own ▶
    (`videoId = episode.uuid`, `isEpisode: true`).
  - Always show which TV is targeted; if none paired, show "Pair a TV first" instead of a dead button.
- **📺 TVs panel** — list discovered boxes with paired state, Pair (6-digit code input), Rename, Unpair,
  plus a MANUAL_TVS hint when the list is empty. Reuse the EPG viewer's flow and wording.
- **Feedback** — on ▶, disable the button, show "Starting on Living Room…", then the server's returned
  title or a red reason. Never a silent failure.
- Optional extra button per item: copy `aeriotv://vodplay/<uuid>?episode=1` (opens it on a phone that
  has AerioTV installed). Same deep link the TV app already parses.
- No external assets, no fonts, no analytics. Assume a touch screen and a keyboard.

---

## 8. Build order — one gate at a time, do not skip ahead

**Step 1 — scaffold.** `package.json`, `.gitignore`, `.dockerignore`, `Dockerfile`, `README.md` stub,
`server.js` serving a placeholder page on 7422 with the LAN guard in place.
Gate: `npm install && node server.js` → `curl localhost:7422/` returns HTML.

**Step 2 — Dispatcharr client.** `dispatcharr.js` with `configured()`, `getAll(path)`, `categories()`,
`all/search/movies/series/episodes`. Add a `--selftest` flag (or `node dispatcharr.js`) that prints
category count, first page of `/api/vod/all/`, and one movie title.
Gate: `DISPATCHARR_URL=… DISPATCHARR_API_KEY=… node dispatcharr.js` prints real titles. **Stop here if
it does not** — the rest is guesswork.

**Step 3 — VOD routes.** `/api/vod/*` + `/api/config` + the private-host guard (only LAN/localhost
targets reachable, `ALLOW_ANY_HOST=1` to override — copy `isPrivateHost` from the EPG viewer).
Gate: the five curl calls in §9.1 return sane JSON.

**Step 4 — the browsing UI.** Grid, search, categories, drawer, infinite scroll. No TV code yet.
Gate: browse and search on a laptop **and** a phone on the same LAN; a page of 100 renders in under a
second; posters load or show the placeholder.

**Step 5 — TVs and playback.** Copy `remote.js`, add `playVod`, expose `/api/tvs*`.
Gate: pair a real TV, then play a movie — it starts on the TV. (Needs a human in front of the TV;
ask for confirmation rather than assuming success.)

**Step 6 — series/episodes.** Episode list in the drawer, `isEpisode:true` playback.
Gate: an episode starts on the TV.

**Step 7 — polish.** README (env table, pairing, Docker with `--network host`, the foreground
requirement), error paths (no key, wrong key, TV asleep, no TV), `data/tvs.json` permissions,
final commit.

---

## 9. Verification commands

### 9.1 Server-side, no TV needed

```bash
BASE=http://localhost:7422
curl -s "$BASE/api/config"                              # no secrets in the payload
curl -s "$BASE/api/vod/categories" | head -c 400
curl -s "$BASE/api/vod/all?page=1&page_size=5"          # rows with uuid + content_type
curl -s "$BASE/api/vod/all?search=matrix&page=1"
curl -s "$BASE/api/vod/series/1/episodes"               # pick an id that exists
curl -s -o /dev/null -w "%{http_code}\n" "$BASE/api/vod/all?url=http://example.com"   # must NOT proxy
```

Check by hand that: no response contains the API key; `page_size=1000` is clamped, not honoured;
a bad key returns 502 with a readable message, not a stack trace; `tvs.json` is `0600`.

### 9.2 Directly against Dispatcharr (to sanity-check before blaming the server)

```bash
curl -s -H "X-API-Key: $KEY" "$DISPATCHARR_URL/api/vod/all/?page_size=2"
curl -s -H "X-API-Key: $KEY" "$DISPATCHARR_URL/api/vod/categories/" | head -c 300
curl -s -H "X-API-Key: $KEY" "$DISPATCHARR_URL/api/vod/series/1/episodes/?page_size=5"
```

### 9.3 Protocol dry run without hardware

Support `DRY_RUN=1` in `remote.js`: log the exact frame that would be sent
(`{cmd:'playVod',videoId:…,isEpisode:…}` plus the target host/port) and return success. This is how the
UI can be exercised with no TV present, and it is worth the ten lines.

---

## 10. Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `7422` | HTTP port |
| `DISPATCHARR_URL` | — | base URL, e.g. `http://192.168.0.154:9191` |
| `DISPATCHARR_API_KEY` | — | required; Dispatcharr user settings → API key |
| `DATA_DIR` | `./data` | pairing tokens + TV names |
| `MANUAL_TVS` | — | `Bedroom=192.168.0.50:41234,…` when mDNS cannot reach |
| `ALLOW_ANY_HOST` | off | `1` allows non-LAN upstream hosts |
| `SEARCH_MODE` | `all` | `all` = `/api/vod/all/`, `typed` = movies+series merge |
| `DRY_RUN` | off | `1` logs frames instead of sending them |

Startup log, in the EPG viewer's tone: port, Dispatcharr base (host only, never the key),
"Dispatcharr: configured / set DISPATCHARR_API_KEY", "Remote play: enabled".

---

## 11. Do not

- Do not touch, clone-and-patch, or open a PR against `AerioTV-Android`. Every capability needed is
  already in the released companion protocol.
- Do not open the TV WebSocket from the browser, and do not add an `Origin` header when you do it from
  Node.
- Do not add npm dependencies beyond `ws` and `bonjour-service`; do not add a build step, bundler,
  TypeScript, or a UI framework.
- Do not attempt in-browser playback (transcode/remux proxy). Dispatcharr VOD is usually MKV behind a
  one-time 301 session URL; browsers cannot play it reliably. TV playback only, and say so in the README.
- Do not cache list/search responses, do not request more than `page_size=100`, do not walk a whole
  catalog into memory.
- Do not log or embed the API key, pairing tokens, or full upstream URLs with query strings.
- Do not expose the server beyond the LAN; state the risk in the README in one sentence, like the EPG
  viewer does.

---

## 12. Definition of done

1. `node server.js` with `DISPATCHARR_URL` + `DISPATCHARR_API_KEY` set serves a browsable, searchable
   VOD grid at `http://<lan-ip>:7422`.
2. A paired AerioTV box starts a movie from the drawer's ▶, and starts a specific episode of a series.
3. Unpaired / unreachable / wrong-key / no-key each produce a clear, specific message in the UI.
4. `README.md` covers run, Docker (`--network host`), pairing, the env table, and the
   "AerioTV must be in the foreground" caveat.
5. `git log` shows the build steps; `node_modules/` and `data/` are ignored; nothing secret is committed.

---

## 13. Wire facts verified on this build (supersede §5 where they differ)

Probed against the live Dispatcharr at `192.168.0.154:9191` (112,946 titles, 19,833 series, 608
categories) and a mock companion host on 2026-12-07. Every point below was observed, not inferred:

1. **Runtime is `duration_secs`**, not `duration` — for movies, for `/api/vod/all/` rows (which also
   carry a `duration: null`) and for episodes. Series have no runtime.
2. `/api/vod/all/` rows carry `content_type: "movie"|"series"` and a nested
   `logo {id, name, url, cache_url}`. On that endpoint `custom_properties` is a **JSON string**
   (`"{\"youtube_trailer\": …}"`), while the typed list endpoints send an **object**. Parse both.
   `custom_properties.category_id` is a string (`"676"`).
3. **Posters:** `GET /api/vod/movies/<numeric id>/image/` works (JPEG) — the **trailing slash matters**,
   without it the same URL 404s. With a `<uuid>` instead of an id it answers **200 `text/html`** (the
   SPA shell), so check `Content-Type`, not the status. `logo.cache_url` →
   `GET /api/vod/vodlogos/<logo id>/cache/` also returns the JPEG and needs no key; it is the fallback
   this build uses when the provider image is missing. `POST /api/vod/...` is 405.
4. **`category=` filters by NAME, not id** (`category=64` → 0 results, `category=4K NETFLIX MOVIES`
   → 38). The typed form `name|movie` works; keep pinning it.
5. **Search:** `/api/vod/all/?search=matrix` → 26 (names only). `/api/vod/movies/?search=matrix` → 26,
   `/api/vod/series/?search=matrix` → 1 (names, descriptions, genres). `SEARCH_MODE=typed` / the UI's
   "Match descriptions" merges the two typed lists; `deep=1` on `/api/vod/all` does the same per request.
6. **`/api/vod/episodes/`** without `series=` ignores the filter and returns **every** episode (663 here).
   With `series=36164` it correctly returns that show's 10. Rows carry `uuid`, `season_number`,
   `episode_number`, `duration_secs`, `description`.
7. **`provider-info`** (movies): `plot`, `description`, `genre`, `director`, **`actors`** (there is no
   `cast`), `duration_secs`, `youtube_trailer`, `backdrop_path`. Series: `description`, `genre`,
   `rating`, `episodes[]`. It is cheap enough to call per drawer open.
8. **`/api/vod/categories/`** rows look like `{id, name, category_type, m3u_accounts[]}`; ids are not
   usable for filtering (see 4).
9. **Pagination `next` links carry the internal hostname without the port**
   (`http://192.168.0.154/api/vod/series/?page=2…`), so re-base every `next` on `DISPATCHARR_URL`.
   `page_size` is clamped to 100 (asking for 1000 returns 100).
10. Ratings are floats (`7.068`) — round for display. A rating of `0.0` means "unknown".
11. The `playVod` frame was confirmed byte-for-byte against a mock companion host:
    `{"cmd":"playVod","videoId":"80eaf118-…","isEpisode":true}`. It has **not** been exercised
    against a real TV yet (that needs someone pressing Pair and watching the screen).
