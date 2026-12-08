// Server-side XMLTV lookup: "what is on <channel> right now, and what is next?".
// The browser parses the guide for display (index.html); the MQTT publisher needs the same
// information on the server, so this is a small dependency-free XMLTV reader with a cache.
// Only the fields needed for now/next are kept, and past programmes are pruned on every load.
'use strict';

const CACHE_MS = parseInt(process.env.EPG_CACHE_MS || '', 10) || 10 * 60 * 1000; // 10 min
const MAX_BYTES = 300 * 1024 * 1024;

const epgUrl = () => (process.env.EPG_URL || '').trim();
const configured = () => /^https?:\/\//i.test(epgUrl());

// ---------- tiny XML helpers ----------
function decode(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .trim();
}

function attrs(s) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = decode(m[2] !== undefined ? m[2] : m[3]);
  return out;
}

// First <tag>…</tag> inside a programme block (tags may carry a lang attribute).
function tag(block, name) {
  const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return m ? decode(m[1]) : '';
}

// XMLTV time: 20261108200000 +0000
function parseTime(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{4}|\d{6})?\s*([+-]\d{4})?/.exec(String(s || '').trim());
  if (!m) return NaN;
  const hh = (m[4] || '0000').slice(0, 2), mi = (m[4] || '0000').slice(2, 4) || '00';
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +hh, +mi);
  if (m[5]) {
    const sign = m[5][0] === '-' ? -1 : 1;
    t -= sign * (parseInt(m[5].slice(1, 3), 10) * 60 + parseInt(m[5].slice(3, 5), 10)) * 60000;
  }
  return t;
}

// ---------- parse ----------
function parse(text, now = Date.now()) {
  const keepAfter = now - 60 * 60 * 1000; // keep the last hour so "now" survives a slow EPG feed
  const byId = new Map();                 // xmltv channel id -> programmes, sorted by start
  const names = new Map();                // lowercased display-name -> xmltv channel id
  const put = (id, p) => {
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(p);
  };

  const chRe = /<channel\b([^>]*)>([\s\S]*?)<\/channel>/gi;
  let m;
  while ((m = chRe.exec(text))) {
    const id = attrs(m[1]).id;
    if (!id) continue;
    const dnRe = /<display-name\b[^>]*>([\s\S]*?)<\/display-name>/gi;
    let d;
    while ((d = dnRe.exec(m[2]))) {
      const nm = decode(d[1]).toLowerCase();
      if (nm && !names.has(nm)) names.set(nm, id);
    }
  }

  const prRe = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/gi;
  while ((m = prRe.exec(text))) {
    const a = attrs(m[1]);
    const start = parseTime(a.start), stop = parseTime(a.stop);
    if (!a.channel || isNaN(start) || isNaN(stop) || stop <= keepAfter) continue;
    put(a.channel, {
      start, stop,
      title: tag(m[2], 'title'),
      sub: tag(m[2], 'sub-title'),
      desc: tag(m[2], 'desc'),
      cat: tag(m[2], 'category'),
    });
  }

  for (const list of byId.values()) list.sort((x, y) => x.start - y.start);
  return { byId, names };
}

// ---------- cache ----------
let cache = null;      // { at, index }
let inflight = null;

async function fetchText(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`EPG responded with HTTP ${r.status}.`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error(`EPG is larger than ${MAX_BYTES / 1048576} MB.`);
  return buf.toString('utf8');
}

async function index() {
  if (!configured()) return null;
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.index;
  if (!inflight) {
    inflight = (async () => {
      const text = await fetchText(epgUrl());
      const parsed = parse(text);
      cache = { at: Date.now(), index: parsed };
      return parsed;
    })().finally(() => { inflight = null; });
  }
  try { return await inflight; } catch (e) {
    // Serve the stale copy if we have one rather than publishing nothing.
    if (cache) { console.error('EPG refresh failed, using cached guide:', e.message); return cache.index; }
    throw e;
  }
}

function pick(list, at) {
  if (!list || !list.length) return { now: null, next: null };
  let now = null, next = null;
  for (const p of list) {
    if (p.start <= at && at < p.stop) { now = p; continue; }
    if (p.start > at) { next = p; break; }
  }
  return { now, next };
}

const shape = (p, at) => p && ({
  title: p.title || '', sub: p.sub || '', description: p.desc || '', category: p.cat || '',
  start: new Date(p.start).toISOString(), stop: new Date(p.stop).toISOString(),
  duration: Math.round((p.stop - p.start) / 1000),
  progress: Math.max(0, Math.min(100, Math.round((at - p.start) / Math.max(1, p.stop - p.start) * 100))),
});

// Current + next programme for one guide channel id (tvg-id style), with a display-name fallback.
async function currentAndNext(xmltvId, fallbackName, at = Date.now()) {
  let idx;
  try { idx = await index(); } catch (e) { return { now: null, next: null, error: e.message }; }
  if (!idx) return { now: null, next: null, error: 'EPG_URL is not set.' };
  const id = String(xmltvId || '').trim();
  const byName = String(fallbackName || '').trim().toLowerCase();
  const list = (id && idx.byId.get(id)) || (byName && idx.byId.get(idx.names.get(byName))) || null;
  const { now, next } = pick(list, at);
  return { now: shape(now, at), next: shape(next, at) };
}

module.exports = { currentAndNext, configured, parse, parseTime };
