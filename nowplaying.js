// Glue between the three moving parts:
//   remote.js     -> which channel this AerioTV box is on (our click, or the TV's own remote)
//   dispatcharr.js-> that channel's XMLTV id / number / friendly name
//   epg.js        -> what is on now and next on that channel
//   mqtt.js       -> publish it to Home Assistant (discovery + retained state)
//
// Publishing happens on every now-playing change reported by the TV, plus a slow tick so
// "now"/"next" roll over at programme boundaries even when nothing else happens.
'use strict';

const remote = require('./remote');
const dispatcharr = require('./dispatcharr');
const epg = require('./epg');
const hub = require('./mqtt');

const TICK_MS = parseInt(process.env.NOW_PLAYING_TICK_MS || '', 10) || 30000;
const REPUBLISH_MS = 60 * 1000;   // keep `progress` fresh without chattering

const enabled = () => hub.enabled();
const sent = new Map();           // tvId -> { sig, at, state }

async function resolveChannel(np) {
  const channel = {
    name: np.channelName || '',
    number: np.channelNumber === undefined ? null : np.channelNumber,
    uuid: np.uuid || '',
    xmltvId: np.xmltvId || '',
  };
  const raw = String(np.channelId || '');
  if (raw) {
    const uuid = raw.replace(/^disp:/, '');
    if (uuid && uuid !== raw || /^[0-9a-f-]{36}$/i.test(uuid)) {
      channel.uuid = uuid;
      try {
        const hit = await dispatcharr.lookup(uuid);
        if (hit) {
          channel.name = hit.name || channel.name;
          channel.number = hit.number === undefined ? channel.number : hit.number;
          channel.xmltvId = hit.xmltvId || channel.xmltvId;
        }
      } catch (e) { /* API key not set: fall back to whatever the TV told us */ }
    }
  }
  return channel;
}

// Build and (if it changed) publish the state of one box. Returns the state, or null.
async function refresh(tvId) {
  const tv = remote.listTvs().find(t => t.id === tvId);
  if (!tv || !enabled()) return null;
  const np = remote.getNowPlaying(tvId);
  hub.ensureTv(tv, !!np);
  if (!np) return null;

  const channel = await resolveChannel(np);
  const { now, next } = await epg
    .currentAndNext(channel.xmltvId, channel.name || np.channelName)
    .catch(() => ({ now: null, next: null }));

  const state = {
    source: np.source || '',
    playing: np.playing === undefined ? null : !!np.playing,
    channel: { name: channel.name, number: channel.number, uuid: channel.uuid, xmltv_id: channel.xmltvId },
    now: now || null,
    next: next || null,
  };

  const sig = JSON.stringify([tv.name, state.source, state.playing,
    state.channel, state.now && state.now.title, state.next && state.next.title]);
  const prev = sent.get(tvId);
  if (prev && prev.sig === sig && Date.now() - prev.at < REPUBLISH_MS) return state;

  if (hub.publish(tv, state)) {
    sent.set(tvId, { sig, at: Date.now(), state });
    const label = state.now ? state.now.title : '(no programme data)';
    console.log(`HA: ${tv.name} → ${channel.name || '?'} · ${label}`);
  }
  return state;
}

// Current state for the HTTP API / debugging.
function snapshot(tvId) {
  if (tvId) return sent.get(tvId)?.state || null;
  return Object.fromEntries([...sent].map(([id, v]) => [id, v.state]));
}

function start() {
  if (!enabled()) {
    console.log('Home Assistant: set MQTT_URL to publish now-playing over MQTT');
    return;
  }
  const all = () => {
    for (const tv of remote.listTvs()) {
      if (!remote.getNowPlaying(tv.id)) { try { hub.ensureTv(tv); } catch {} continue; }
      refresh(tv.id).catch(e => console.error('HA publish failed:', e.message));
    }
  };
  hub.onConnect(all);                       // re-announce and re-publish after every reconnect
  hub.ensure();
  remote.onNowPlaying(tvId => { refresh(tvId).catch(e => console.error('HA publish failed:', e.message)); });
  const timer = setInterval(all, TICK_MS);
  timer.unref?.();
  console.log(`Home Assistant: publishing now-playing over MQTT (tick ${TICK_MS / 1000}s)`);
}

module.exports = { start, refresh, snapshot, enabled };
