// Dispatcharr EPG Viewer - tiny dependency-free server (Node 18+).
// Serves the viewer page and relays EPG requests so the browser avoids CORS/mixed-content issues.
const http = require('http');
const fs = require('fs');
const path = require('path');
const settings = require('./env'); // loads settings files before anything reads process.env
const remote = require('./remote');
const dispatcharr = require('./dispatcharr');
const nowplaying = require('./nowplaying');
const mqttHub = require('./mqtt');

const PORT = parseInt(process.env.PORT || '7421', 10);
const DEFAULT_EPG_URL = process.env.EPG_URL || '';
const ALLOW_ANY_HOST = process.env.ALLOW_ANY_HOST === '1';
const INDEX = path.join(__dirname, 'index.html');

// By default only LAN / localhost targets are allowed, so this can't be used as an open proxy.
function isPrivateHost(h) {
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home')) return true;
  if (!h.includes('.') && !h.includes(':')) return true; // bare hostname such as "dispatcharr"
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
           (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return h === '[::1]';
}

function send(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > 10000) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { reject(new Error('Invalid JSON')); } });
    req.on('error', reject);
  });
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json');
const cfgUrl = () => (process.env.MQTT_URL || '').trim();
const SEARCH_MODE = (process.env.SEARCH_MODE || 'all').toLowerCase() === 'typed' ? 'typed' : 'all';

// /api/tvs...  -- list AerioTV boxes, pair, rename, and play a channel on one.
async function handleTvs(req, res, u) {
  const parts = u.pathname.split('/').filter(Boolean); // ['api','tvs',':id',action]
  try {
    if (parts.length === 2 && req.method === 'GET') {
      return json(res, 200, { tvs: remote.listTvs(), playEnabled: dispatcharr.configured(),
                              mqttEnabled: nowplaying.enabled() });
    }
    const id = decodeURIComponent(parts[2] || '');
    const action = parts[3];
    if (req.method !== 'POST' || !id || !action) return send(res, 404, 'Not found');
    const body = await readJson(req);
    if (action === 'pair-start') { await remote.pairStart(id); return json(res, 200, { ok: true }); }
    if (action === 'pair-confirm') { await remote.pairConfirm(id, body.code); return json(res, 200, { ok: true }); }
    if (action === 'unpair') { remote.unpair(id); return json(res, 200, { ok: true }); }
    if (action === 'rename') { remote.setName(id, body.name); return json(res, 200, { ok: true }); }
    if (action === 'play') {
      const hit = await dispatcharr.resolve(body.channelId, body.name);
      if (!hit) return json(res, 404, { error: `Could not match "${body.name || body.channelId}" to a Dispatcharr channel.` });
      await remote.play(id, hit.channelId, hit);
      nowplaying.refresh(id).catch(e => console.error('HA publish failed:', e.message));
      return json(res, 200, { ok: true, channel: hit.name });
    }
    // VOD: the TV resolves the stream from the uuid alone (movie uuid, or episode uuid with
    // isEpisode), so nothing needs to be in the box's synced catalogue for this to work.
    if (action === 'play-vod') {
      const videoId = String(body.videoId || '').trim();
      if (!videoId) return json(res, 400, { error: 'Missing videoId.' });
      const r = await remote.playVod(id, videoId, !!body.isEpisode, { title: body.title || '', type: body.type || '' });
      nowplaying.refresh(id).catch(e => console.error('HA publish failed:', e.message));
      return json(res, 200, { ok: true, title: body.title || '', dryRun: !!r.dryRun });
    }
    return send(res, 404, 'Not found');
  } catch (e) {
    return json(res, e.status || (e.needsPairing ? 409 : 502), { error: e.message, needsPairing: !!e.needsPairing });
  }
}

// /api/vod/...  -- browse, search and describe the Dispatcharr VOD catalogue.
// Only these paths reach Dispatcharr: the route names and ids are validated, and no caller-supplied
// URL is ever fetched, so this cannot be used as a proxy.
async function handleVod(req, res, u) {
  if (req.method !== 'GET') return send(res, 405, 'Method not allowed');
  const p = u.pathname;
  const q = u.searchParams;
  try {
    if (p === '/api/vod/categories') return json(res, 200, { categories: await dispatcharr.vodCategories() });

    if (p === '/api/vod/all' || p === '/api/vod/movies' || p === '/api/vod/series') {
      const type = p === '/api/vod/movies' ? 'movie' : p === '/api/vod/series' ? 'series'
                 : (q.get('type') === 'movie' || q.get('type') === 'series' ? q.get('type') : 'all');
      const wantDeep = q.get('deep') === '1' || SEARCH_MODE === 'typed';
      const r = await dispatcharr.vodList({
        type,
        search: (q.get('search') || '').slice(0, 200),
        category: (q.get('category') || '').slice(0, 200),
        page: parseInt(q.get('page') || '1', 10) || 1,
        pageSize: q.get('page_size'),
        deep: wantDeep,
      });
      return json(res, 200, r);
    }

    const eps = /^\/api\/vod\/series\/([^/]+)\/episodes$/.exec(p);
    if (eps) return json(res, 200, { episodes: await dispatcharr.vodEpisodes(decodeURIComponent(eps[1])) });

    if (p === '/api/vod/item') {
      const type = q.get('type') === 'series' ? 'series' : 'movie';
      return json(res, 200, await dispatcharr.vodItem(type, q.get('id')));
    }

    if (p === '/api/vod/image') {
      const img = await dispatcharr.vodImage({
        logoId: q.get('logo') || '',
        type: q.get('type') === 'series' ? 'series' : 'movie',
        id: q.get('id') || '',
        width: q.get('w') || '',
      });
      res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': img.body.length,
                           // Posters never change for a given id/logo id, so let the browser keep them
                           // for a week: a reload or a scroll back over the grid then costs nothing.
                           'Cache-Control': 'private, max-age=604800' });
      return res.end(img.body);
    }

    return send(res, 404, 'Not found');
  } catch (e) {
    return json(res, e.status || 502, { error: e.message });
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (u.pathname === '/api/tvs' || u.pathname.startsWith('/api/tvs/')) return handleTvs(req, res, u);
  if (u.pathname === '/api/vod' || u.pathname.startsWith('/api/vod/')) return handleVod(req, res, u);

  if (u.pathname === '/' || u.pathname === '/index.html') {
    return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
  }

  if (u.pathname === '/api/config') {
    return send(res, 200, JSON.stringify({
      defaultUrl: DEFAULT_EPG_URL,
      vodEnabled: dispatcharr.configured(),   // browsable VOD needs the API key; no key is ever sent
      searchMode: SEARCH_MODE,
    }), 'application/json');
  }

  if (u.pathname === '/api/now') {
    // Debug / integration helper: what the viewer currently believes each box is playing,
    // plus which settings files were read (names and value counts only, never values).
    const id = u.searchParams.get('tv');
    const state = nowplaying.snapshot(id || undefined);
    return json(res, 200, {
      mqtt: nowplaying.enabled(),
      settings: {
        tried: settings.candidates,
        read: settings.loaded,
        errors: settings.errors,
        mqttUrlSet: !!cfgUrl(),
      },
      now: state,
      // The MQTT key comes from the box's stable id (mdns txt id, or a MANUAL_TVS name), never
      // from the friendly name - so publish the exact topic here rather than let callers guess.
      tvs: remote.listTvs().map(t => ({
        id: t.id,
        name: t.name,
        nowPlaying: t.nowPlaying,
        state_topic: mqttHub.stateTopic(t),
        availability_topic: mqttHub.tvAvailTopic(t),
        entities: Object.fromEntries(['channel', 'now', 'next'].map(s =>
          [s, `sensor.epgviewer_${mqttHub.key(t.id)}_${s}`.toLowerCase()])),
      })),
    });
  }

  if (u.pathname === '/api/epg') {
    const target = u.searchParams.get('url') || DEFAULT_EPG_URL;
    let t;
    try { t = new URL(target); } catch { return send(res, 400, 'Invalid or missing EPG URL.'); }
    if (!/^https?:$/.test(t.protocol)) return send(res, 400, 'Only http(s) URLs are allowed.');
    if (!ALLOW_ANY_HOST && !isPrivateHost(t.hostname)) {
      return send(res, 403, 'Only local-network hosts are allowed (set ALLOW_ANY_HOST=1 to override).');
    }
    try {
      const upstream = await fetch(t, { signal: AbortSignal.timeout(120000) });
      if (!upstream.ok) return send(res, 502, `Dispatcharr responded with HTTP ${upstream.status}.`);
      const buf = Buffer.from(await upstream.arrayBuffer());
      return send(res, 200, buf, 'application/xml; charset=utf-8');
    } catch (e) {
      return send(res, 502, `Could not reach ${t.origin}: ${e.cause?.code || e.message}`);
    }
  }

  send(res, 404, 'Not found');
});

remote.startDiscovery();
nowplaying.start();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`EPG viewer running on http://0.0.0.0:${PORT}`);
  if (DEFAULT_EPG_URL) console.log(`Default EPG URL: ${DEFAULT_EPG_URL}`);
  console.log(dispatcharr.configured() ? 'Remote play: enabled' : 'Remote play: set DISPATCHARR_API_KEY (and DISPATCHARR_URL) to enable');
  console.log(dispatcharr.configured() ? `VOD browsing: enabled (search mode: ${SEARCH_MODE})`
                                      : 'VOD browsing: needs DISPATCHARR_API_KEY (and DISPATCHARR_URL)');
});

// Say goodbye to Home Assistant so the entities show unavailable while we are down.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { mqttHub.stop(); } catch {} process.exit(0); });
}
