// Two jobs, one Dispatcharr client:
//   1. channel lookup, so a channel clicked in the guide (identified by its XMLTV id) can be turned
//      into the id AerioTV uses for it: "disp:<channel uuid>";
//   2. the VOD catalogue: browse, search, categories, episodes and posters, for the Movies and Shows tabs.
// Needs only the API key (the same one AerioTV uses; AerioTV's username/password login just fetches it).
'use strict';

const fs = require('fs');
const path = require('path');

const EPG_URL = process.env.EPG_URL || '';
function originOf(u) { try { return new URL(u).origin; } catch { return ''; } }
const BASE = (process.env.DISPATCHARR_URL || originOf(EPG_URL)).replace(/\/+$/, '');
const API_KEY = process.env.DISPATCHARR_API_KEY || '';
const CACHE_MS = 60 * 1000;
// Dispatcharr clamps page_size to 100 whatever we ask for, so never ask for more.
const VOD_PAGE_MAX = 100;
const VOD_CAT_MS = 10 * 60 * 1000;

const configured = () => !!(BASE && API_KEY);

const httpError = (status, message) => Object.assign(new Error(message), { status });

// One request to Dispatcharr with the two auth headers the Android client and this viewer both send.
// A rejected key is reported once and never retried (Dispatcharr throttles bad keys per IP).
async function request(url, { timeoutMs = 25000, raw = false } = {}) {
  let r;
  try {
    r = await fetch(url, {
      headers: { 'X-API-Key': API_KEY, Authorization: `ApiKey ${API_KEY}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw httpError(502, `Could not reach Dispatcharr (${e.cause?.code || e.message}).`);
  }
  if (r.status === 401 || r.status === 403) throw httpError(502, 'Dispatcharr rejected the API key.');
  if (!r.ok) throw httpError(502, `Dispatcharr responded with HTTP ${r.status}.`);
  return raw ? r : r.json();
}

async function getAll(apiPath) {
  const out = [];
  let url = `${BASE}${apiPath}${apiPath.includes('?') ? '&' : '?'}page_size=${VOD_PAGE_MAX}`;
  for (let i = 0; i < 60 && url; i++) {
    const body = await request(url);
    if (Array.isArray(body)) return out.concat(body);
    out.push(...(body.results || []));
    // `next` can carry an internal hostname; keep the path and query, reuse our own base.
    url = body.next ? (() => { const n = new URL(body.next); return BASE + n.pathname + n.search; })() : '';
  }
  return out;
}

let cache = null; // { at, index }
async function loadIndex() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.index;
  const channels = await getAll('/api/channels/channels/');
  let epgTvg = new Map();
  try { for (const e of await getAll('/api/epg/epgdata/')) epgTvg.set(e.id, e.tvg_id); } catch {} // optional extra key
  const maps = { tvg: new Map(), num: new Map(), uuid: new Map(), name: new Map() };
  const add = (m, k, ch) => {
    if (k === undefined || k === null) return;
    k = String(k).trim(); if (!k) return;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(ch);
  };
  for (const c of channels) {
    if (!c.uuid) continue;
    const num = c.effective_channel_number ?? c.channel_number;
    // Keep the guide id and number on the record: the now-playing publisher needs them to look
    // programmes up in the XMLTV guide, and to publish friendly attributes to Home Assistant.
    const ch = {
      uuid: c.uuid,
      name: c.effective_name || c.name || '',
      number: num === null || num === undefined || num === '' ? null : Number(num),
      xmltvId: c.effective_tvg_id || c.tvg_id || epgTvg.get(c.effective_epg_data_id || c.epg_data_id) || '',
    };
    add(maps.tvg, ch.xmltvId, ch);
    add(maps.tvg, epgTvg.get(c.effective_epg_data_id || c.epg_data_id), ch);
    if (ch.number !== null) add(maps.num, ch.number, ch); // 5.0 -> "5"
    add(maps.uuid, c.uuid, ch);
    add(maps.name, ch.name.toLowerCase(), ch);
  }
  const index = { maps, count: channels.length };
  cache = { at: Date.now(), index };
  return index;
}

// XMLTV id (+ display name) -> AerioTV channel id, or null when it can't be matched.
async function resolve(xmltvId, name) {
  if (!configured()) throw new Error('Set DISPATCHARR_API_KEY (and DISPATCHARR_URL) on the viewer server to enable remote play.');
  const { maps } = await loadIndex();
  const nm = String(name || '').trim().toLowerCase();
  const pick = list => {
    if (!list || !list.length) return null;
    return (list.find(c => c.name.toLowerCase() === nm) || list[0]);
  };
  const id = String(xmltvId || '').trim();
  const hit = pick(maps.tvg.get(id)) || pick(maps.uuid.get(id)) ||
              (/^\d+(\.\d+)?$/.test(id) ? pick(maps.num.get(String(Number(id)))) : null) ||
              pick(maps.name.get(nm));
  return hit ? { channelId: `disp:${hit.uuid}`, name: hit.name, uuid: hit.uuid,
                 number: hit.number, xmltvId: hit.xmltvId } : null;
}

// "disp:<uuid>" (what the TV reports it is playing) -> channel details, or null when unknown.
// Returns null rather than throwing when remote play is not configured, so publishing still works
// with whatever the TV told us.
async function lookup(uuid) {
  if (!configured()) return null;
  const { maps } = await loadIndex();
  const hit = (maps.uuid.get(String(uuid || '').trim()) || [])[0];
  return hit ? { uuid: hit.uuid, name: hit.name, number: hit.number, xmltvId: hit.xmltvId } : null;
}

// ---------------------------------------------------------------------------------------------
// VOD catalogue (movies + series)
//
// Endpoints, verified against upstream Dispatcharr apps/vod/:
//   /api/vod/all/?search=&category=&page=&page_size=      unified movies+series
//   /api/vod/movies/?search=&category=&page=               DRF search over name, description, genre
//   /api/vod/series/?search=&category=&page=               same three fields
//   /api/vod/episodes/?series=<id>&page_size=100           rows carry the episode uuid to play
//   /api/vod/categories/                                   array, each with category_type movie|series
//   /api/vod/movies/<id>/image, /api/vod/series/<id>/image  poster bytes (AllowAny upstream)
//
// Search differs per endpoint and that is deliberate: `/all/` is a hand-written LIKE over the
// NAME only, while the typed lists match name, description and genre. The UI's "deep" toggle picks
// the typed lists; the default browse+search path is `/all/`.

const qs = params => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    p.set(k, String(v));
  }
  return p.toString();
};

// `category` accepts a name, but upstream splits it on the LAST pipe, so a provider group literally
// named "|DE| NETFLIX" needs the type pinned: "|DE| NETFLIX|movie".
function typedCategory(category, type) {
  const name = String(category || '').trim();
  if (!name) return '';
  if (/\|(movie|series)$/i.test(name)) return name;
  return type === 'movie' || type === 'series' ? `${name}|${type}` : name;
}

const VOD_IMAGE_PATH = { movie: 'movies', series: 'series' };

// `custom_properties` arrives as an object on the typed list endpoints but as a JSON *string* on
// /api/vod/all/, so parse defensively either way.
function propsOf(row) {
  const cp = row.custom_properties;
  if (!cp) return {};
  if (typeof cp === 'string') { try { return JSON.parse(cp) || {}; } catch { return {}; } }
  return typeof cp === 'object' ? cp : {};
}

// Movies and episodes carry `duration_secs`; older fields are checked too so a schema tweak upstream
// does not silently empty the runtime label.
const durationOf = row => {
  for (const k of ['duration_secs', 'duration', 'duration_in_seconds']) {
    const v = row[k];
    if (v !== undefined && v !== null && v !== '') return Number(v);
  }
  return null;
};

function normalizeVod(row, hint) {
  const type = row.content_type === 'series' || row.content_type === 'movie' ? row.content_type
             : (hint || (row.episode_count !== undefined && row.duration === null && !row.movie_count ? 'series' : 'movie'));
  const t = type === 'series' ? 'series' : 'movie';
  const props = propsOf(row);
  const logo = row.logo && typeof row.logo === 'object' ? row.logo : {};
  const logoId = logo.id === undefined || logo.id === null ? '' : String(logo.id);
  // Posters go through this server: logo URLs point at image.tmdb.org or at 127.0.0.1, neither of
  // which a phone browser can be relied on to fetch.
  const img = new URLSearchParams();
  if (logoId) img.set('logo', logoId);
  if (row.id !== undefined && row.id !== null) { img.set('type', t); img.set('id', String(row.id)); }
  return {
    type: t,
    id: row.id,
    uuid: row.uuid || '',
    name: row.name || '',
    year: row.year || null,
    rating: (() => {
      const n = Number(row.rating);
      return Number.isFinite(n) && n > 0 ? String(Math.round(n * 10) / 10) : '';
    })(),
    genre: row.genre || '',
    duration: durationOf(row),
    description: row.description || props.plot || '',
    added: row.created_at || '',
    categoryId: props.category_id === undefined ? null : props.category_id,
    poster: img.toString() ? `/api/vod/image?${img}` : '',
    logoUrl: logo.url || row.logo_url || '',
  };
}

async function vodPage(listPath, { search = '', category = '', page = 1, pageSize = VOD_PAGE_MAX, type = '', hint = '' } = {}) {
  pageSize = Math.max(1, Math.min(VOD_PAGE_MAX, parseInt(pageSize, 10) || VOD_PAGE_MAX));
  page = Math.max(1, parseInt(page, 10) || 1);
  const query = qs({ search, category: typedCategory(category, type), page, page_size: pageSize });
  const body = await request(`${BASE}${listPath}${query ? '?' + query : ''}`);
  const rows = Array.isArray(body) ? body : (body.results || []);
  return {
    items: rows.map(r => normalizeVod(r, hint)),
    count: Array.isArray(body) ? rows.length : (typeof body.count === 'number' ? body.count : rows.length),
    hasMore: !Array.isArray(body) && !!body.next,
  };
}

// Browse/search one type (or both), merged. `deep` searches the typed lists, which also match
// description and genre; the unified list only matches the name.
async function vodList({ type = 'all', search = '', category = '', page = 1, pageSize = VOD_PAGE_MAX, deep = false } = {}) {
  if (!configured()) throw httpError(503, 'Set DISPATCHARR_API_KEY (and DISPATCHARR_URL) on the viewer server to browse VOD.');
  const wantsMovie = type !== 'series';
  const wantsSeries = type !== 'movie';
  const typed = deep && !!String(search).trim();

  if (!typed) {
    const listPath = type === 'movie' ? '/api/vod/movies/' : type === 'series' ? '/api/vod/series/' : '/api/vod/all/';
    const r = await vodPage(listPath, { search, category, page, pageSize, type: type === 'all' ? '' : type, hint: type === 'all' ? '' : type });
    return { ...r, mode: 'all' };
  }

  // Deep search: ask both typed lists for the same page and merge. Each half is paged by Dispatcharr,
  // so nothing is duplicated and "more" stays honest.
  const per = Math.max(20, Math.floor(pageSize / 2));
  const jobs = [];
  if (wantsMovie) jobs.push(vodPage('/api/vod/movies/', { search, category, page, pageSize: per, type: 'movie', hint: 'movie' }));
  if (wantsSeries) jobs.push(vodPage('/api/vod/series/', { search, category, page, pageSize: per, type: 'series', hint: 'series' }));
  const parts = await Promise.all(jobs);
  return {
    items: parts.flatMap(p => p.items),
    count: parts.reduce((n, p) => n + p.count, 0),
    hasMore: parts.some(p => p.hasMore),
    mode: 'deep',
  };
}

let catCache = null; // { at, rows }
async function vodCategories() {
  if (!configured()) throw httpError(503, 'Set DISPATCHARR_API_KEY (and DISPATCHARR_URL) on the viewer server to browse VOD.');
  if (catCache && Date.now() - catCache.at < VOD_CAT_MS) return catCache.rows;
  const body = await request(`${BASE}/api/vod/categories/`);
  const rows = (Array.isArray(body) ? body : (body.results || []))
    .map(c => ({
      id: c.id,
      name: c.name || '',
      type: c.category_type === 'series' ? 'series' : c.category_type === 'movie' ? 'movie' : '',
      count: typeof c.vod_count === 'number' ? c.vod_count : null,
    }))
    .filter(c => c.name)
    .sort((a, b) => a.name.localeCompare(b.name));
  catCache = { at: Date.now(), rows };
  return rows;
}

// Every page of one series' episodes, oldest-first as Dispatcharr returns them. Dispatcharr only
// learns a series' episodes from that series' provider detail, so a show opened for the first time
// answers /episodes/ with an empty list until something asks for the detail; the drawer then said
// "no episodes" and the same show listed them the next time. So on an empty list: ask for the
// detail (in the background - a slow provider must not hold this response) and read the list again.
// The background ask is throttled per series, so the drawer's retries do not re-trigger it.
const ensureAt = new Map();            // series id -> when we last asked Dispatcharr for its detail
const ENSURE_EVERY = 10 * 60 * 1000;
async function vodEpisodes(seriesId) {
  if (!configured()) throw httpError(503, 'Set DISPATCHARR_API_KEY (and DISPATCHARR_URL) on the viewer server to browse VOD.');
  const id = String(seriesId || '').trim();
  if (!/^\d+$/.test(id)) throw httpError(400, 'Invalid series id.');
  const path = `/api/vod/episodes/?series=${encodeURIComponent(id)}`;
  let rows = await getAll(path);
  if (!rows.length) {
    if (Date.now() - (ensureAt.get(id) || 0) > ENSURE_EVERY) {
      ensureAt.set(id, Date.now());
      // A generous timeout: this fills Dispatcharr's episode table, it is not a request the UI waits on.
      providerInfo('series', id, 20000).catch(() => {});
    }
    rows = await getAll(path);
  }
  return rows.map(e => ({
    id: e.id,
    uuid: e.uuid || '',
    name: e.name || '',
    season: e.season_number === undefined || e.season_number === null ? null : Number(e.season_number),
    episode: e.episode_number === undefined || e.episode_number === null ? null : Number(e.episode_number),
    duration: durationOf(e),
    description: e.description || '',
  })).sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
}

// Provider detail (plot, cast, backdrop…) is nice-to-have: it is an extra upstream call per item and
// its shape differs between movies and series, so only the handful of fields worth showing are
// picked out and a failure costs nothing. Movies use `actors`, series use `cast`.
function pickProviderInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const cast = raw.actors || raw.cast;
  if (typeof cast === 'string' && cast.trim()) out.cast = cast.trim();
  else if (Array.isArray(cast) && cast.length) out.cast = cast.filter(x => typeof x === 'string').join(', ');
  for (const k of ['plot', 'description', 'director', 'genre', 'release_date', 'year', 'rating', 'youtube_trailer']) {
    const v = raw[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    else if (typeof v === 'number') out[k] = String(v);
  }
  const secs = durationOf(raw);
  if (secs) out.runtime = secs;
  return Object.keys(out).length ? out : null;
}

// Provider detail, straight from Dispatcharr, one in-flight request per item: the drawer asks for the
// detail and for the episode list at the same time, and both need this same provider call.
const detailInflight = new Map();
function providerInfo(t, vid, timeoutMs = 8000) {
  const key = `${t}:${vid}`;
  if (detailInflight.has(key)) return detailInflight.get(key);
  const p = request(`${BASE}/api/vod/${VOD_IMAGE_PATH[t]}/${vid}/provider-info/`, { timeoutMs })
    .then(raw => pickProviderInfo(raw && raw.data && typeof raw.data === 'object' ? raw.data : raw))
    .catch(() => null)
    .finally(() => detailInflight.delete(key));
  detailInflight.set(key, p);
  return p;
}

async function vodItem(type, id) {
  if (!configured()) throw httpError(503, 'Set DISPATCHARR_API_KEY (and DISPATCHARR_URL) on the viewer server to browse VOD.');
  const t = type === 'series' ? 'series' : 'movie';
  const vid = String(id || '').trim();
  if (!/^\d+$/.test(vid)) throw httpError(400, 'Invalid item id.');
  return { type: t, id: Number(vid), providerInfo: await providerInfo(t, vid) };
}

// Poster bytes, streamed through this server so a phone never has to reach a loopback or CDN URL.
// The paths are built here (never taken from the client), so this cannot become an open proxy.
// `/api/vod/<movies|series>/<id>/image/` is the real endpoint (a missing trailing slash 404s), and
// the cached logo id is the fallback for items without a provider image.
// Posters, streamed through this server so a phone never has to reach a loopback or CDN URL. The paths
// are built here (never taken from the client), so this cannot become an open proxy.
//
// Which upstream wins matters: `/api/vod/<type>/<id>/image/` is usually a 1280x720 backdrop, while
// `/api/vod/vodlogos/<logoId>/cache/` is a 600x900 portrait poster. The cards are 2:3, so the portrait
// one is the right picture (a 16:9 backdrop gets cropped to a third of its width), it is smaller for
// series, and it exists for items whose item image 404s. So try the logo cache first, item image second.
//
// Bytes are kept in memory: a page of 100 posters is ~11 MB, Dispatcharr serves them at ~12 a second,
// and scrolling back or opening the page again used to pay for every one of them again. Misses are
// remembered for a few minutes so a show without a poster is not re-asked on every scroll.
const IMG_CACHE_BYTES = 128 * 1024 * 1024;
const IMG_MISS_MS = 10 * 60 * 1000;
const imgCache = new Map();      // key -> { body, type }  (Map order = LRU order)
const imgMiss = new Map();       // key -> when we learned there is no poster
const imgInflight = new Map();   // key -> promise, so parallel cards share one upstream fetch
let imgCacheBytes = 0;

// Posters are shrunk once and kept on disk. How big depends on the screen: the Poster size control
// makes a desktop grid show 5-6 large cards instead of 16 small ones, and a large tile needs a large
// source. The client asks for the width it needs in device pixels (`&w=`) and gets the nearest size
// below kept per size, so a phone's 134 px tile still gets a ~20 KB file while a zoomed desktop gets
// the sharp one. <DATA_DIR>/posters/ means the resize happens once per poster per box, not per view.
const POSTER_WIDTHS = [200, 300, 450, 600, 750];
const POSTER_QUALITY = 72;
const POSTER_DIR = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'posters');
let sharp = null;
try { sharp = require('sharp'); }   // optional: without it posters are passed through untouched
catch { /* keep sharp = null */ }

const posterWidth = want => POSTER_WIDTHS.find(w => w >= (parseInt(want, 10) || 0)) || POSTER_WIDTHS[POSTER_WIDTHS.length - 1];
const posterFile = key => path.join(POSTER_DIR, key.replace(/[^\w.-]+/g, '_') + '.jpg');

async function shrinkPoster(body, w) {
  if (!sharp) return body;
  try {
    // cover, not inside: the cards and the drawer are 2:3, so a 16:9 backdrop crop is done here once
    // instead of being re-cropped by the browser on every paint.
    const out = await sharp(body).resize(w, Math.round(w * 1.5), { fit: 'cover', position: 'centre', withoutEnlargement: true })
      .jpeg({ quality: POSTER_QUALITY, progressive: true, mozjpeg: true }).toBuffer();
    return out.length < body.length ? out : body;   // never make a file bigger
  } catch { return body; }                          // an odd format is still better than no poster
}

async function fetchPoster(t, vid, logoId, w) {
  const tries = [];
  if (/^\d+$/.test(logoId)) tries.push(`${BASE}/api/vod/vodlogos/${logoId}/cache/`);
  if (/^\d+$/.test(vid)) tries.push(`${BASE}/api/vod/${VOD_IMAGE_PATH[t]}/${vid}/image/`);
  if (!tries.length) throw httpError(400, 'Invalid item id.');
  let last = '';
  for (const url of tries) {
    try {
      const r = await request(url, { raw: true, timeoutMs: 15000 });
      const ct = r.headers.get('content-type') || '';
      if (!ct.startsWith('image/')) { last = `HTTP ${r.status} ${ct}`; continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      // A poster this big is a provider original: it is worth shrinking, not worth shipping, so the
      // limit only rejects things no poster could be (sharp turns a 5 MB original into ~15 KB).
      if (buf.length > 12 * 1024 * 1024) { last = 'poster too large'; continue; }
      return { body: await shrinkPoster(buf, w), type: 'image/jpeg' };
    } catch (e) { last = e.message; }
  }
  throw httpError(404, `No poster for this item${last ? ` (${last})` : ''}.`);
}

async function vodImage({ logoId = '', type = 'movie', id = '', width = '' } = {}) {
  if (!configured()) throw httpError(503, 'Set DISPATCHARR_API_KEY (and DISPATCHARR_URL) on the viewer server to load posters.');
  const t = type === 'series' ? 'series' : 'movie';
  const w = posterWidth(width);
  const vid = String(id || '').trim(), logo = String(logoId || '').trim();
  const key = `${t}:${vid}:${logo}:${w}`;   // one cached file per size

  const hit = imgCache.get(key);
  if (hit) { imgCache.delete(key); imgCache.set(key, hit); return { body: hit.body, type: hit.type }; }
  const missed = imgMiss.get(key);
  if (missed && Date.now() - missed < IMG_MISS_MS) throw httpError(404, 'No poster for this item.');
  if (imgInflight.has(key)) return imgInflight.get(key);

  const p = (async () => {
    // Disk first: it survives restarts and is shared by every browser that asks.
    const file = posterFile(key);
    try {
      const body = await fs.promises.readFile(file);
      return { body, type: 'image/jpeg' };
    } catch { /* not cached yet */ }
    const img = await fetchPoster(t, vid, logo, w);
    // Fire and forget: the response should not wait for the disk.
    fs.promises.mkdir(POSTER_DIR, { recursive: true })
      .then(() => fs.promises.writeFile(file, img.body))
      .catch(() => {});
    return img;
  })().then(img => {
    imgCache.set(key, img);
    imgCacheBytes += img.body.length;
    while (imgCacheBytes > IMG_CACHE_BYTES && imgCache.size > 1) {
      const [oldKey, old] = imgCache.entries().next().value;
      imgCache.delete(oldKey);
      imgCacheBytes -= old.body.length;
    }
    return img;
  }).catch(e => {
    if (e.status === 404) {
      if (imgMiss.size > 5000) imgMiss.delete(imgMiss.keys().next().value);
      imgMiss.set(key, Date.now());
    }
    throw e;
  }).finally(() => imgInflight.delete(key));
  imgInflight.set(key, p);
  return p;
}

module.exports = {
  resolve, lookup, configured,
  vodList, vodCategories, vodEpisodes, vodItem, vodImage,
};

// `node dispatcharr.js` prints what the VOD endpoints actually return, so a wrong URL or key shows up
// here rather than as an empty grid in the browser.
if (require.main === module) {
  (async () => {
    if (!configured()) {
      console.error('Set DISPATCHARR_URL (or EPG_URL) and DISPATCHARR_API_KEY first.');
      process.exit(1);
    }
    console.log('Dispatcharr base:', BASE.replace(/\/\/[^@/]*@/, '//***@'));
    const cats = await vodCategories();
    console.log(`Categories: ${cats.length} (first: ${cats.slice(0, 5).map(c => `${c.name} [${c.type}]`).join(', ') || 'none'})`);
    const page = await vodList({ pageSize: 5 });
    console.log(`/api/vod/all: count=${page.count} hasMore=${page.hasMore}`);
    for (const it of page.items) console.log(`  ${it.type.padEnd(6)} ${String(it.year || '').padEnd(5)} ${it.name} (id ${it.id})`);
    const firstSeries = page.items.find(i => i.type === 'series');
    if (firstSeries) {
      const eps = await vodEpisodes(firstSeries.id);
      console.log(`Episodes of ${firstSeries.name}: ${eps.length}` + (eps[0] ? ` (first: S${eps[0].season}E${eps[0].episode} ${eps[0].name})` : ''));
    }
  })().catch(e => { console.error('Selftest failed:', e.message); process.exit(1); });
}
