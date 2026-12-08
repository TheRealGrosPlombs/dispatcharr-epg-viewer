// Remote play: discover AerioTV boxes on the LAN (mDNS `_aeriotv._tcp`), pair with them once,
// and tell them to tune a channel. Speaks AerioTV's existing "companion remote" WebSocket
// protocol (ws://<tv>:<port>/remote), so the Android app needs no changes.
//
// Flow on the wire (see AerioTV core/cast/companion/CompanionProtocol.kt):
//   TV -> {"t":"hello","device":"<name>",...}
//   us -> {"t":"auth","token":"<saved>","code":""}      TV -> {"t":"authOk","token":"..."} | {"t":"authFail",...}
//   us -> {"cmd":"setChannel","channelId":"disp:<dispatcharr channel uuid>"}
'use strict';
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { Bonjour } = require('bonjour-service');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'tvs.json');
const WS_PATH = '/remote';
const IDLE_MS = 5 * 60 * 1000;      // close an unused TV connection after 5 min
const PING_MS = 45 * 1000;          // websocket keepalive for an attached box
const LINK_RETRY_MS = 5000;         // reconnect delay when a box drops us
// The box pushes a position tick every second while a session is attached, so a minute of
// silence on an "open" socket means it is dead (Fire TV sleep leaves a half-open TCP socket
// that never fires close). Env override keeps the tests fast.
const SILENCE_MS = parseInt(process.env.TV_SILENCE_MS || '', 10) || 90 * 1000;
const PAIR_MS = 3 * 60 * 1000;      // how long a pairing attempt waits for the code
const STEP_MS = 6000;               // timeout for any single request/reply with a TV
// DRY_RUN=1 logs the frame that would go to the TV instead of sending it, so the VOD UI can be
// exercised with no box present.
const DRY_RUN = process.env.DRY_RUN === '1';

// ---------- saved state: pairing tokens + friendly names, keyed by the TV's stable id ----------
let state = { tokens: {}, names: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch (e) { console.error('Could not save', STATE_FILE, e.message); }
}

// ---------- discovery ----------
const tvs = new Map(); // id -> { id, serviceName, host, port, seen }

// ---------- what each box is playing ----------
// AerioTV pushes a now-playing frame whenever its channel changes, whether the change came from
// us (setChannel) or from the TV's own remote. We keep the latest per box so the MQTT publisher
// and the HTTP API can answer "what is on that TV right now?".
const nowPlaying = new Map();   // tv id -> { tvId, channelId, channelName, source, at }
const npListeners = [];
let loggedRaw = false;

// Show each message type the box sends once, so a differing frame name is loud rather than silent.
// authOk/authFail carry the pairing token, so their payload is never echoed.
const seenTypes = new Set();
function seenFrame(msg) {
  if (!msg) return;
  // Session messages are typed by `t`; the playback frames (position/state) are typed by `cmd`.
  const key = msg.t ? `t=${msg.t}` : msg.cmd ? `cmd=${msg.cmd}` : '';
  if (!key || seenTypes.has(key)) return;
  seenTypes.add(key);
  const secret = msg.t === 'authOk' || msg.t === 'authFail';
  console.log(`TV frame ${key}` + (secret ? '' : ' ' + JSON.stringify(msg).slice(0, 240)));
}

const onNowPlaying = cb => { npListeners.push(cb); };

function setNowPlaying(tvId, patch) {
  const prev = nowPlaying.get(tvId) || {};
  const next = { ...prev, ...patch, tvId, at: Date.now() };
  // A VOD position/state frame carries neither a channel id nor a channel name (the box only echoes
  // the vod videoId), so keep the title we set when the movie was started: without this, HA's channel
  // sensor blanks out the moment the first tick arrives.
  if (!next.channelName && !next.channelId && prev.channelName) next.channelName = prev.channelName;
  // Ignore repeats: the box ticks ~1 Hz, and it also echoes our own setChannel back as a push.
  if (prev.channelId === next.channelId && prev.channelName === next.channelName &&
      prev.playing === next.playing) { nowPlaying.set(tvId, next); return next; }
  nowPlaying.set(tvId, next);
  for (const cb of [...npListeners]) { try { cb(tvId, next); } catch (e) { console.error('now-playing listener failed:', e.message); } }
  return next;
}

const getNowPlaying = tvId => nowPlaying.get(tvId) || null;

// What AerioTV actually pushes (see core/cast/CompanionHostController.kt + CastControl.kt):
//   {"cmd":"position","isPlaying":true,"positionWallMs":...,"channelId":"disp:<uuid>"}  ~1 Hz
//   {"cmd":"state",...}    full snapshot after every command
//   {"t":"hello","nowPlaying":"<title>"}   once per connection, before auth
// Shaped like this rather than guessed: the position/state frames are keyed by `cmd`, carry only
// the channel id, and are the only signal that a channel was changed with the TV's own remote.
function nowPlayingFrom(msg) {
  let channelId = '', channelName = '';
  let playing;
  let position;
  if (msg.cmd === 'position' || msg.cmd === 'state') {
    channelId = msg.channelId || '';
    if (typeof msg.isPlaying === 'boolean') playing = msg.isPlaying;
    if (msg.cmd === 'position' && Number.isFinite(msg.positionWallMs)) position = msg.positionWallMs;
  } else if (msg.t === 'nowPlaying' || msg.t === 'now_playing') {
    channelId = msg.channelId || msg.id || msg.channel || msg.uuid || '';
    channelName = msg.name || msg.channelName || msg.title || msg.channel_name || '';
  } else if (msg.nowPlaying && typeof msg.nowPlaying === 'object') {
    channelId = msg.nowPlaying.channelId || msg.nowPlaying.id || '';
    channelName = msg.nowPlaying.name || msg.nowPlaying.channelName || msg.nowPlaying.title || '';
  } else if (typeof msg.nowPlaying === 'string') {
    const s = msg.nowPlaying.trim();
    if (/^disp:/i.test(s) || /^[0-9a-f-]{36}$/i.test(s)) channelId = s; else channelName = s;
  }
  // An idle tick has no channel id: keep the last channel (avoiding flapping during a flip)
  // but do record that nothing is playing.
  if (!channelId && !channelName && playing === undefined) return null;
  if (!loggedRaw && channelId) {
    loggedRaw = true;
    console.log('AerioTV now-playing frame:', JSON.stringify(msg).slice(0, 300));
  }
  const patch = { channelId: String(channelId || ''), channelName: String(channelName || ''), source: 'tv' };
  if (playing !== undefined) patch.playing = playing;
  if (position !== undefined) patch.position = position;
  return patch;
}

// ---------- mDNS ----------
let bonjour = null;
function startDiscovery() {
  // Fallback when mDNS can't reach us (e.g. Docker without host networking): MANUAL_TVS="Bedroom=192.168.0.50:41234,..."
  // The TV's port changes each time AerioTV starts, so prefer mDNS when possible.
  for (const item of (process.env.MANUAL_TVS || '').split(',').map(x => x.trim()).filter(Boolean)) {
    const m = /^(.*)=([^:]+):(\d+)$/.exec(item);
    if (m) {
      tvs.set(m[1], { id: m[1], serviceName: m[1], host: m[2], port: +m[3], seen: Date.now() });
      startLink(tvs.get(m[1]), 'manual');
    }
  }
  try {
    bonjour = new Bonjour();
    const browser = bonjour.find({ type: 'aeriotv', protocol: 'tcp' });
    const add = svc => {
      const ipv4 = (svc.addresses || []).find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a));
      const host = ipv4 || (svc.addresses || [])[0] || svc.host;
      if (!host || !svc.port) return;
      const id = (svc.txt && svc.txt.id) || svc.name;
      tvs.set(id, { id, serviceName: svc.name, host, port: svc.port, seen: Date.now() });
      startLink(tvs.get(id), 'mdns');
    };
    browser.on('up', add);
    browser.on('down', svc => {
      for (const [id, t] of tvs) if (t.serviceName === svc.name) tvs.delete(id);
    });
    // Re-ask periodically: NSD announcements are not always repeated on their own.
    setInterval(() => { try { browser.update(); } catch {} }, 30000);
  } catch (e) { console.error('mDNS discovery unavailable:', e.message); }
}

function listTvs() {
  return [...tvs.values()].map(t => ({
    id: t.id,
    name: state.names[t.id] || t.serviceName,
    deviceName: t.serviceName,
    paired: !!state.tokens[t.id],
    address: `${t.host}:${t.port}`,
    nowPlaying: nowPlaying.get(t.id) || null,
  })).sort((a, b) => a.name.localeCompare(b.name));
}

function setName(id, name) {
  name = String(name || '').trim().slice(0, 40);
  if (name) state.names[id] = name; else delete state.names[id];
  saveState();
}

// ---------- one WebSocket conversation with a TV ----------
// Opens the socket and waits for the hello. NOTE: AerioTV rejects WebSocket upgrades that carry an
// Origin header (anti drive-by hardening), so this must be a plain server-side client, never a browser.
function connect(tv) {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://${tv.host}:${tv.port}${WS_PATH}`, { handshakeTimeout: STEP_MS });
    const conn = { sock, waiters: [], authed: false };
    let done = false;
    const fail = err => { if (!done) { done = true; try { sock.terminate(); } catch {} reject(err); } };
    sock.on('error', e => fail(new Error(`Cannot reach TV (${e.code || e.message}).`)));
    sock.on('close', () => { conn.closed = true; if (!done) fail(new Error('TV closed the connection.')); });
    sock.on('message', data => {
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      conn.lastSeen = Date.now();
      seenFrame(msg);
      if (msg.t === 'hello') conn.hello = msg;
      if (msg.t !== 'hello') { const np = nowPlayingFrom(msg); if (np) setNowPlaying(tv.id, np); }
      else if (conn.hello && conn.hello.nowPlaying) {
        const np = nowPlayingFrom(conn.hello); if (np) setNowPlaying(tv.id, np);
      }
      for (const w of [...conn.waiters]) if (w.match(msg)) { conn.waiters.splice(conn.waiters.indexOf(w), 1); w.resolve(msg); }
      if (msg.t === 'hello' && !done) { done = true; resolve(conn); }
    });
    setTimeout(() => fail(new Error('TV did not answer (is AerioTV open on it?).')), STEP_MS);
  });
}
// Wait for the next message of one of the given types.
function waitFor(conn, types, ms = STEP_MS) {
  return new Promise((resolve, reject) => {
    const w = { match: m => types.includes(m.t), resolve };
    conn.waiters.push(w);
    setTimeout(() => {
      const i = conn.waiters.indexOf(w);
      if (i >= 0) { conn.waiters.splice(i, 1); reject(new Error('TV did not reply.')); }
    }, ms);
  });
}
const sendJson = (conn, obj) => conn.sock.send(JSON.stringify(obj));
// mDNS entries carry serviceName; MANUAL_TVS entries carry the name itself. Prefer a rename.
const tvName = tv => state.names[tv.id] || tv.name || tv.serviceName || tv.id;
function close(conn) { try { conn.sock.close(); } catch {} }

// ---------- authenticated connection pool (one socket per paired TV, closed when idle) ----------
const pool = new Map(); // tv id -> conn
function touch(id, conn) {
  clearTimeout(conn.idle);
  if (conn.keep) return;   // an attached box keeps its socket until it closes it itself
  conn.idle = setTimeout(() => { pool.delete(id); close(conn); }, IDLE_MS);
}
async function authedConn(tv) {
  const cached = pool.get(tv.id);
  if (cached && !cached.closed && cached.sock.readyState === WebSocket.OPEN) { touch(tv.id, cached); return cached; }
  pool.delete(tv.id);
  const token = state.tokens[tv.id];
  if (!token) { const e = new Error('This TV is not paired yet.'); e.needsPairing = true; throw e; }
  const conn = await connect(tv);
  const reply = waitFor(conn, ['authOk', 'authFail']);
  sendJson(conn, { t: 'auth', token, code: '' });
  const r = await reply.catch(e => { close(conn); throw e; });
  if (r.t !== 'authOk') {
    close(conn);
    delete state.tokens[tv.id]; saveState(); // stale token: force a fresh pairing
    const e = new Error('The TV no longer accepts this pairing. Pair it again.'); e.needsPairing = true; throw e;
  }
  conn.authed = true;
  conn.ping = setInterval(() => {
    try { if (conn.sock.readyState === WebSocket.OPEN) conn.sock.ping(); } catch {}
  }, PING_MS);
  conn.ping.unref?.();
  conn.sock.on('close', () => {
    clearInterval(conn.ping);
    if (pool.get(tv.id) === conn) pool.delete(tv.id);
  });
  pool.set(tv.id, conn); touch(tv.id, conn);
  return conn;
}

async function play(tvId, appChannelId, info) {
  const tv = tvs.get(tvId);
  if (!tv) throw Object.assign(new Error('TV not found on the network.'), { status: 404 });
  const conn = await authedConn(tv);
  sendJson(conn, { cmd: 'setChannel', channelId: appChannelId });
  // Record it here as well: the TV's own push confirms it a moment later, but this keeps the
  // state correct even if a build does not push while it is busy tuning.
  setNowPlaying(tvId, {
    channelId: appChannelId,
    channelName: (info && info.name) || '',
    number: info && info.number !== undefined ? info.number : null,
    xmltvId: (info && info.xmltvId) || '',
    source: 'remote',
  });
  return { nowPlayingBefore: conn.hello && conn.hello.nowPlaying || '' };
}

// VOD playback. AerioTV's companion remote already carries this: CastControl.kt defines
//   CMD_PLAY_VOD = "playVod", KEY_VIDEO_ID = "videoId", KEY_IS_EPISODE = "isEpisode"
// and CompanionHostController maps it to PlayRequest.Vod(videoId, isEpisode), which the app resolves
// to GET /proxy/vod/movie/<uuid> -> 301 session URL -> its own ExoPlayer. `videoId` is the movie uuid,
// or the EPISODE uuid when isEpisode is true. Nothing in the Android app needs to change.
async function playVod(tvId, videoId, isEpisode, info) {
  const tv = tvs.get(tvId);
  if (!tv) throw Object.assign(new Error('TV not found on the network.'), { status: 404 });
  const id = String(videoId || '').trim();
  if (!id) throw Object.assign(new Error('No video id to play.'), { status: 400 });
  const frame = { cmd: 'playVod', videoId: id, isEpisode: !!isEpisode };
  const title = (info && info.title) || '';
  if (DRY_RUN) {
    console.log(`DRY_RUN playVod -> ${tvName(tv)} at ${tv.host}:${tv.port}: ${JSON.stringify(frame)}`);
    return { dryRun: true };
  }
  const conn = await authedConn(tv);
  sendJson(conn, frame);
  console.log(`playVod -> ${tvName(tv)}: ${isEpisode ? 'episode' : 'movie'} ${id}${title ? ` (${title})` : ''}`);
  // Record it locally too; the box's own push confirms it a moment later.
  setNowPlaying(tvId, {
    channelId: '',
    channelName: title,
    vod: { videoId: id, isEpisode: !!isEpisode, type: (info && info.type) || '' },
    number: null,
    xmltvId: '',
    source: 'remote',
  });
  return { nowPlayingBefore: conn.hello && conn.hello.nowPlaying || '' };
}

// ---------- pairing: the TV shows a 6-digit code once it sees an auth with no valid token/code ----------
const pending = new Map(); // tv id -> { conn, timer }
function dropPending(id) {
  const p = pending.get(id); if (!p) return;
  clearTimeout(p.timer); pending.delete(id); close(p.conn);
}
async function pairStart(tvId) {
  const tv = tvs.get(tvId);
  if (!tv) throw Object.assign(new Error('TV not found on the network.'), { status: 404 });
  dropPending(tvId);
  const conn = await connect(tv);
  const reply = waitFor(conn, ['authOk', 'authFail']);
  sendJson(conn, { t: 'auth', token: '', code: '' }); // blank auth makes the TV display a code
  await reply.catch(e => { close(conn); throw e; });
  // The code lives only while this socket stays open, so keep it until the user types the code.
  pending.set(tvId, { conn, timer: setTimeout(() => dropPending(tvId), PAIR_MS) });
}
async function pairConfirm(tvId, code) {
  const p = pending.get(tvId);
  if (!p || p.conn.closed) throw Object.assign(new Error('Pairing expired. Start again.'), { status: 410 });
  const reply = waitFor(p.conn, ['authOk', 'authFail']);
  sendJson(p.conn, { t: 'auth', token: '', code: String(code || '').trim() });
  const r = await reply;
  if (r.t !== 'authOk') {
    // A wrong code rotates it on the TV (and the TV drops us after 5 misses); the socket stays open.
    throw Object.assign(new Error('Wrong code. A new code is now on the TV screen.'), { status: 403 });
  }
  state.tokens[tvId] = r.token; saveState();
  const conn = p.conn; clearTimeout(p.timer); pending.delete(tvId);
  conn.authed = true;
  conn.sock.on('close', () => { if (pool.get(tvId) === conn) pool.delete(tvId); });
  pool.set(tvId, conn); touch(tvId, conn);
  startLink(tvs.get(tvId), 'paired');
}
function unpair(tvId) {
  delete state.tokens[tvId]; saveState();
  stopLink(tvId);
  const c = pool.get(tvId); if (c) { pool.delete(tvId); close(c); }
}

// ---------- persistent links ----------
// A socket that only exists during play() cannot see the box's own channel changes, so every
// paired box gets one attached, authenticated socket for as long as the server runs. The TV then
// pushes its now-playing frames to us and the MQTT state follows the real remote, not just our clicks.
const LINKS = new Map();   // tv id -> { conn, timer }

function stopLink(tvId) {
  const l = LINKS.get(tvId); if (!l) return;
  LINKS.delete(tvId);
  clearInterval(l.silence);
  if (l.timer) clearTimeout(l.timer);
  if (l.conn) { l.conn.keep = false; if (pool.get(tvId) === l.conn) pool.delete(tvId); close(l.conn); }
}

function startLink(tv, why) {
  if (!tv || !tv.id) return;
  const tvId = tv.id;
  if (!state.tokens[tvId]) return stopLink(tvId);
  const existing = LINKS.get(tvId);
  if (existing && existing.conn && !existing.conn.closed) return;
  if (existing && existing.timer) return;          // a retry is already scheduled; it re-resolves
  const entry = { conn: null, timer: null, silence: null, addr: '' };
  LINKS.set(tvId, entry);

  const run = async () => {
    entry.timer = null;
    if (!LINKS.has(tvId)) return;
    // Re-resolve from the live map on EVERY attempt. AerioTV binds a new random port each time
    // it starts (a Fire TV going to sleep and waking does exactly that, and the mDNS record is
    // replaced). A closure that captured the original object would keep dialling the dead port
    // forever, which is precisely how a link dies silently for hours.
    const cur = tvs.get(tvId) || tv;
    const addr = `${cur.host}:${cur.port}`;
    entry.addr = addr;
    try {
      const conn = await authedConn(cur);
      conn.keep = true;                            // no idle close: the box can push to us
      touch(tvId, conn);
      entry.conn = conn;
      console.log(`TV link up: ${tvName(cur)}${why ? ` (${why})` : ''}`);
      clearInterval(entry.silence);
      entry.silence = setInterval(() => {
        if (!LINKS.has(tvId) || conn.closed) { clearInterval(entry.silence); return; }
        const quiet = Date.now() - (conn.lastSeen || 0);
        if (quiet > SILENCE_MS) {
          console.warn(`TV link: ${tvName(cur)} silent for ${Math.round(quiet / 1000)}s at ${addr}, reconnecting`);
          try { conn.sock.terminate(); } catch {}
        }
      }, Math.max(1000, Math.min(15000, Math.floor(SILENCE_MS / 3))));
      entry.silence.unref?.();
      conn.sock.on('close', () => {
        clearInterval(entry.silence);
        if (!LINKS.has(tvId)) return;
        entry.conn = null;
        entry.timer = setTimeout(run, LINK_RETRY_MS);
      });
    } catch (e) {
      if (e.needsPairing) { stopLink(tvId); return; }
      if (!LINKS.has(tvId)) return;
      if (entry.addr !== `${tvs.get(tvId)?.host}:${tvs.get(tvId)?.port}`) {
        console.log(`TV link: address changed for ${tvName(cur)}, retrying now`);
      }
      entry.timer = setTimeout(run, LINK_RETRY_MS);
    }
  };
  run();
}

module.exports = {
  startDiscovery, listTvs, setName, play, playVod, pairStart, pairConfirm, unpair,
  getNowPlaying, setNowPlaying, onNowPlaying, startLink, stopLink,
};
