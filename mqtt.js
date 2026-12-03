// Publishes "what this box is playing right now" to Home Assistant over MQTT, using HA's
// MQTT discovery so the entities appear on their own (no YAML in Home Assistant).
//
// One HA device per AerioTV box, each with three sensors backed by ONE retained JSON state topic:
//   <prefix>/<tv>/state        { channel:{...}, now:{...}, next:{...} }
//   <prefix>/<tv>/availability online | offline      (set per box)
//   <prefix>/availability      online | offline      (whole viewer, last-will)
//
// With MQTT_URL unset this module is inert: nothing connects, nothing is published.
'use strict';

const crypto = require('crypto');
const mqtt = require('mqtt');
const { version } = require('./package.json');

const trim = (s, d) => (String(s || '').trim() || d).replace(/^\/+|\/+$/g, '');

function cfg() {
  return {
    url: (process.env.MQTT_URL || '').trim(),
    username: process.env.MQTT_USERNAME || undefined,
    password: process.env.MQTT_PASSWORD || undefined,
    prefix: trim(process.env.MQTT_PREFIX, 'epgviewer'),
    discovery: trim(process.env.MQTT_DISCOVERY_PREFIX, 'homeassistant'),
    clientId: (process.env.MQTT_CLIENT_ID || '').trim() || `epgviewer-${process.pid}`,
    retain: process.env.MQTT_RETAIN !== '0',
  };
}

const enabled = () => !!cfg().url;

// Topic-safe box key. TV ids can be mdns service names with dots/spaces, and two different
// ids can sanitize to the same string, so keep a short hash whenever we had to change anything.
function key(id) {
  const raw = String(id || 'tv');
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  if (clean === raw && clean.length <= 48) return clean;
  return `${clean.slice(0, 48)}-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 6)}`;
}

let client = null;
const announced = new Map();   // key -> { name, paired }  (what HA currently has)
const connectListeners = [];
const onConnect = cb => { connectListeners.push(cb); };

// ---------- topics ----------
const bridgeAvailTopic = () => `${cfg().prefix}/availability`;
const tvAvailTopic = tv => `${cfg().prefix}/${key(tv.id)}/availability`;
const stateTopic = tv => `${cfg().prefix}/${key(tv.id)}/state`;

function availability(tv) {
  const c = cfg();
  return [
    { topic: `${c.prefix}/availability`, payload_available: 'online', payload_not_available: 'offline' },
    { topic: tvAvailTopic(tv), payload_available: 'online', payload_not_available: 'offline' },
  ];
}

// ---------- discovery ----------
function device(tv) {
  return {
    identifiers: [`epgviewer_${key(tv.id)}`],
    name: tv.name || tv.deviceName || tv.id,
    manufacturer: 'Dispatcharr EPG Viewer',
    model: 'AerioTV companion remote',
    sw_version: version,
  };
}

function sensor(tv, id, name, icon, template, attrs) {
  return {
    name,
    unique_id: `epgviewer_${key(tv.id)}_${id}`,
    object_id: `epgviewer_${key(tv.id)}_${id}`,
    state_topic: stateTopic(tv),
    value_template: template,
    json_attributes_topic: stateTopic(tv),
    json_attributes_template: attrs,
    icon,
    availability: availability(tv),
    availability_mode: 'all',
    device: device(tv),
    origin: { name: 'Dispatcharr EPG Viewer', sw_version: version },
  };
}

function discoveryConfigs(tv) {
  const c = cfg();
  const base = `${c.discovery}/sensor/epgviewer_${key(tv.id)}`;
  return [
    [`${base}_channel/config`, sensor(tv, 'channel', 'Channel', 'mdi:television-classic',
      "{{ value_json.channel.name if value_json.channel else 'Unknown' }}",
      "{{ value_json.channel | tojson if value_json.channel else '{}' }}")],
    [`${base}_now/config`, sensor(tv, 'now', 'Now playing', 'mdi:play-circle-outline',
      "{{ value_json.now.title if value_json.now else 'Unknown' }}",
      "{{ value_json.now | tojson if value_json.now else '{}' }}")],
    [`${base}_next/config`, sensor(tv, 'next', 'Next program', 'mdi:skip-next-circle-outline',
      "{{ value_json.next.title if value_json.next else 'Unknown' }}",
      "{{ value_json.next | tojson if value_json.next else '{}' }}")],
  ];
}

// ---------- connection ----------
function ensure() {
  if (client) return client;
  const c = cfg();
  if (!c.url) return null;
  client = mqtt.connect(c.url, {
    clientId: c.clientId,
    username: c.username,
    password: c.password,
    reconnectPeriod: 5000,
    connectTimeout: 10000,
    clean: true,
    will: { topic: bridgeAvailTopic(), payload: 'offline', qos: 1, retain: true },
  });
  client.on('connect', () => {
    console.log(`MQTT: connected to ${c.url}`);
    announced.clear();   // re-publish discovery after every reconnect
    publishText(bridgeAvailTopic(), 'online');
    for (const cb of [...connectListeners]) { try { cb(); } catch (e) { console.error('MQTT connect hook failed:', e.message); } }
  });
  client.on('reconnect', () => console.log('MQTT: reconnecting…'));
  client.on('error', e => console.error('MQTT:', e.message));
  const conn = client;
  conn.on('close', () => { if (!conn.reconnecting) console.log('MQTT: disconnected'); });
  return client;
}

function publishText(topic, text) {
  if (!client || !client.connected) return false;
  client.publish(topic, text, { qos: 1, retain: cfg().retain });
  return true;
}

// Make sure HA knows this box (and knows its current name / pairing state).
// A box counts as available when it is paired OR when it has reported a channel: a manual
// MANUAL_TVS entry can still be the source of good now-playing data without a pairing token.
function ensureTv(tv, hasState = false) {
  const c = ensure();
  if (!c || !tv || !tv.id) return;
  const k = key(tv.id);
  const was = announced.get(k);
  const want = { name: tv.name || '', paired: !!tv.paired };
  if (!was || was.name !== want.name) {
    for (const [topic, payload] of discoveryConfigs(tv)) {
      c.publish(topic, JSON.stringify(payload), { qos: 1, retain: true });
    }
    announced.set(k, want);
  }
  if (c.connected) {
    c.publish(tvAvailTopic(tv), (tv.paired || hasState) ? 'online' : 'offline', { qos: 1, retain: true });
  }
}

// ---------- state ----------
function publish(tv, state) {
  const c = ensure();
  if (!c || !tv || !tv.id) return false;
  const payload = { updated: new Date().toISOString(), ...state };
  return publishText(stateTopic(tv), JSON.stringify(payload));
}

function stop() {
  if (!client) return;
  publishText(bridgeAvailTopic(), 'offline');
  try { client.end(true); } catch {}
  client = null;
  announced.clear();
}

module.exports = { enabled, ensure, ensureTv, publish, stop, onConnect, key, stateTopic, bridgeAvailTopic, tvAvailTopic, discoveryConfigs };
