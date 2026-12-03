// Settings files, read once at startup before anything else looks at process.env.
//
// Order of precedence (highest first):
//   1. real environment variables  (docker -e, compose `environment:`, systemd Environment=)
//   2. the files below, in order    (.env next to server.js, epg-viewer.env next to server.js,
//                                    then /etc/epg-viewer.env)
// Keys already set are never overwritten, so a value in .env beats one left in epg-viewer.env,
// which beats one left in /etc/epg-viewer.env.
// ENV_FILE=/one.env,/two.env replaces the list entirely.
//
// Format: KEY=value, optional quotes, `#` comments. No expansion, no dependencies.
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_FILES = [
  path.join(__dirname, '.env'),            // hidden, conventional
  path.join(__dirname, 'epg-viewer.env'),  // same folder, non-hidden, for installs that keep it here
  '/etc/epg-viewer.env',                   // older installs
];
const files = (process.env.ENV_FILE || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const candidates = files.length ? files : DEFAULT_FILES;
const loaded = [];
const errors = [];

for (const file of candidates) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') errors.push(`${file}: ${e.message}`);
    continue;
  }
  const set = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '').trim();
    if (process.env[m[1]] === undefined) { process.env[m[1]] = v; set.push(m[1]); }
  }
  loaded.push({ file, keys: set.length });
}

if (loaded.length) {
  console.log('Settings files: ' + loaded.map(f => `${f.file} (${f.keys} values)`).join(', '));
}
for (const e of errors) console.error('Settings file error:', e);

module.exports = { loaded, errors, candidates };
