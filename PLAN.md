# Dispatcharr VOD Viewer — plan

> **Status: built, on branch `vod` of `dispatcharr-epg-viewer`.** It became a second tab of the EPG
> viewer rather than a new repo (same server, port **7421**, guide untouched), branching off
> `remote-play-HA`. Steps 1–7 below were all done; the §9 open decision was resolved as **TV-only
> playback**. Facts that turned out differently from this plan are listed in `AGENTS.md` §13 —
> notably `duration_secs`, the poster trailing slash, category filtering by name, and `actors`.

Goal: a small LAN server, like `dispatcharr-epg-viewer`, that lets you **browse, search and play
Dispatcharr VOD (movies / TV shows / episodes) on an AerioTV box** from a PC, phone or iPad browser.

Status of this document: research done against both repos as they are today
(`TheRealGrosPlombs/dispatcharr-epg-viewer`, `jonzey231/AerioTV-Android`) plus upstream
`Dispatcharr/Dispatcharr` source. Nothing written, nothing committed.

---

## 1. The headline finding

**No change to AerioTV-Android is needed.** The companion remote protocol that the EPG viewer
already drives has a VOD command today:

`core/cast/CastControl.kt`
```
CMD_PLAY_VOD = "playVod"
KEY_VIDEO_ID = "videoId"     // the Dispatcharr movie / episode uuid
KEY_IS_EPISODE = "isEpisode"
```

`core/cast/companion/CompanionHostController.kt` (handleControl) →
`PlayRequest.Vod(videoId, isEpisode)` → `MainActivity` → `DeepLinkTarget.VodPlay` →
`Routes.vodPlayer(uuid)` or `Routes.vodEpisodePlayer(uuid)` → `OnDemandViewModel.resolveMovieUrl(uuid)`
→ `GET /proxy/vod/movie/<uuid>` → 301 to the one-time session URL → the TV's own ExoPlayer.

So the whole job is **one new repo, server-side only**, and it is the same shape as the EPG viewer:

| Piece | EPG viewer today | VOD viewer |
|---|---|---|
| Discover + pair TVs | `remote.js` (mDNS + 6-digit code + token) | **verbatim reuse** |
| Send play command | `{cmd:"setChannel",channelId:"disp:<uuid>"}` | `{cmd:"playVod",videoId:"<uuid>",isEpisode:false}` |
| Dispatcharr client | channel list only (`dispatcharr.js`) | VOD endpoints (§3) |
| UI | EPG grid | poster grid + search + detail drawer |

The `playVod` path also works when the movie is **not** in the TV's synced catalog: `resolveMovieUrl`
falls back to the uuid alone and resolves the stream over the API. The only cost in that case is the
on-screen title ("On Demand" instead of the real name) and no resume position.

---

## 2. Constraints that shape the design

1. **`DISPATCHARR_API_KEY` becomes mandatory.** The EPG viewer only needs it for remote play; a VOD
   viewer needs it for browsing too (`X-API-Key`, same key AerioTV uses).
2. **The TV must have AerioTV open in the foreground.** `CompanionHostController.start()` is gated on
   `isTv()` and `stopAdvertising()` tears the WebSocket server down on `onStop`, so the port (ephemeral,
   changes every launch) is only live while the app is foregrounded. Same constraint as today's ▶ button.
3. **Pairing is still needed once per TV** (📺 TVs → Pair → 6-digit code). Tokens persist in `DATA_DIR`.
4. **`ws` from Node works; a browser cannot do it** — AerioTV rejects upgrades carrying an `Origin`
   header. The EPG viewer's `remote.js` already documents and handles this.

---

## 3. Dispatcharr endpoints the server will use

Verified from upstream `apps/vod/api_views.py` + `api_urls.py` (not from memory):

| Purpose | Endpoint | Notes |
|---|---|---|
| Unified browse + search | `GET /api/vod/all/?search=&category=&page=&page_size=` | rows carry `id`, `uuid`, `name`, `year`, `rating`, `content_type` (`movie`/`series`), `logo_url`, `custom_properties`. **`page_size` max 100** |
| Movies only | `GET /api/vod/movies/?search=&category=&ordering=&year=&page_size=` | DRF search over `name`, `description`, `genre` |
| Series only | `GET /api/vod/series/?search=&category=&ordering=&year=` | same |
| Episodes of a series | `GET /api/vod/episodes/?series=<id>&page_size=100` | the response carries each episode **uuid** |
| Categories (id ↔ name) | `GET /api/vod/categories/` | plain array, `category_type` movie/series |
| Rich detail | `GET /api/vod/movies/<id>/provider-info/`, `/providers/` | plot, cast, backdrop, trailer, versions |
| Posters | `GET /api/vod/movies/<id>/image`, `/api/vod/series/<id>/image` | `permission_classes=[AllowAny]`, so usually fetchable without a key |

Only items with an **active M3U account relation** are listed — the same subset the TV shows.

---

## 4. Architecture of the new repo (`dispatcharr-vod-viewer`, port 7422)

```
server.js       routes + LAN guard, mirrors the existing server.js
remote.js       copied from dispatcharr-epg-viewer, + playVod(tv, uuid, isEpisode)
dispatcharr.js  extended: vodAll/vodSearch/vodCategories/vodSeriesEps + uuid passthrough
index.html      poster grid, category rail, search, detail drawer, ▶ Play on TV
Dockerfile      same as today (--network host for mDNS)
README.md
```

Server API surface:

- `GET /api/config` → `{defaultUrl, configured}`
- `GET /api/vod/all?search=&category=&page=&type=movie|series`
- `GET /api/vod/series/:id/episodes`
- `GET /api/vod/categories`
- `GET /api/vod/item?type=movie|series&id=` (detail + provider-info)
- `GET /api/tvs` → TV list, paired flags, `playEnabled` (same as today)
- `POST /api/tvs/:id/{pair-start,pair-confirm,unpair,rename}`
- `POST /api/tvs/:id/play-vod` → `{videoId, isEpisode, title}`
- `GET /api/img?u=` → optional server-side image proxy (key + LAN guard), only if some `logo_url`s turn out to need auth

---

## 5. UI (one page, dark, no dependencies)

- Search box (debounced) → `/api/vod/all?search=`; results show type badge (Movie / Series) + year.
- Category rail (movies / series, from `/api/vod/categories`) with the `name|movie` / `name|series` typed value.
- Poster grid, infinite scroll on `page` (100 per page).
- Click a **movie** → drawer with plot/cast/backdrop + **▶ Play on TV**
  (`{cmd:"playVod", videoId: uuid, isEpisode: false}`) + a target-TV drop-down + 📺 TV pairing panel.
- Click a **series** → episode list (season → episode) → ▶ per episode
  (`{cmd:"playVod", videoId: episodeUuid, isEpisode: true}`).
- Two extra buttons per item, cheap to add: `aeriotv://vodplay/<uuid>?episode=1` deep link (opens it on a
  phone that has AerioTV installed) and "copy stream URL" for debugging.

---

## 6. Risks and unknowns to verify against the real box

1. **Series uuid ≠ playable item.** `playVod` with a series uuid and `isEpisode:false` will probably
   fail or resolve nothing — that is why the UI must list episodes and send the episode uuid with
   `isEpisode:true`. Verify once on the TV.
2. **`/api/vod/all/` is a hand-written raw-SQL view** that logs at `error` level on every call. It is
   fine for browsing, but if it is slow on a 100k-movie account I'll switch the browse path to
   `/api/vod/movies/` + `/api/vod/series/` (which are plain DRF + indexed) and keep `/all/` for search only.
3. **Page size is capped at 100** server-side — pagination is mandatory, no "download the whole catalog".
4. **Whether the TV needs the catalog row for a decent title.** Cosmetic; the fallback is "On Demand".
5. **`isTv()` + foreground** — a TV that is showing a different app (or the launcher) cannot be reached.
   `MANUAL_TVS` remains the fallback if mDNS does not cross a Docker bridge.
6. **Dispatcharr throttles bad API keys per IP (10/min)** — the existing code already avoids retrying a
   rejected key; keep that behaviour for image fetches.

---

## 7. Build order (each step ends with something testable)

1. Scaffold `dispatcharr-vod-viewer/{package.json,server.js,Dockerfile,README.md}`, copy `remote.js`.
2. `dispatcharr.js`: ping `/api/vod/categories/` and `/api/vod/all/` with the key; print counts.
   → **gate: server lists real titles from your Dispatcharr.**
3. `/api/vod/*` routes + LAN/host guard + 60 s cache for categories.
4. `index.html`: grid + search + drawer, no TV code yet. → **gate: browsing/search works on a laptop and a phone.**
5. `playVod` in `remote.js` + `/api/tvs/:id/play-vod` + ▶ buttons. → **gate: a movie starts on the TV.**
6. Series → episodes → episode playback. → **gate: an episode starts on the TV.**
7. README (env table, pairing steps), Dockerfile, optional image proxy. Commit locally.

Rough size: ~900–1200 lines total, all four files small enough to read in one sitting, same as the EPG viewer.

---

## 8. What I can and cannot do from here

**Can do, end to end:** write all the files, run the server on this machine, self-test the API against
your Dispatcharr (I need `DISPATCHARR_URL` and `DISPATCHARR_API_KEY`, ideally reachable from here — a
`curl` of `/api/vod/all/?page_size=1` is enough to confirm), test pairing/play against a real TV on this
network, and commit to a local git repo.

**Cannot do without you:** push to GitHub — no `gh` CLI and no stored credentials in this environment, so
I'd prepare the commits and you push (or hand me a PAT stored in a credential helper). And I cannot verify
picture quality or the "did it actually tune" moment; that needs your eyes on the TV.

**Deliberately out of scope:** playing VOD *in the browser*. Dispatcharr serves MKV/MP4 from provider
CDNs behind a 301 session URL; browsers cannot play most of it and a transcode proxy is a different,
much bigger project. TV playback via the companion remote is the right answer, and it is free.

## 9. Open decision

Default: **TV-only playback** (§8), which is what I recommend and what all the steps above assume.
If you also want in-browser playback, say so before step 1 — it changes the architecture (a transcode
or remux proxy, and a much larger scope), not just one file.
