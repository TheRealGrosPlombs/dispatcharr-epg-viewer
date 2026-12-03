// Minimal .env loader so MQTT / EPG settings can live in a file next to server.js
// instead of a long `docker run -e ...` line. Real environment variables always win.
// Format: KEY=value, optional quotes, `#` comments. No expansion, no dependencies.
'use strict';

const fs = require('fs');
const path = require('path');

const file = process.env.ENV_FILE || path.join(__dirname, '.env');
let loaded = '';

try {
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '').trim();
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
  loaded = file;
} catch (e) {
  if (e.code !== 'ENOENT') console.error(`Could not read ${file}: ${e.message}`);
}

module.exports = { loaded };
