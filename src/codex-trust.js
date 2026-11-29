'use strict';
// Codex runs a hook from hooks.json only after the user trusted it, and skips untrusted hooks
// without any message. Trust is stored in $CODEX_HOME/config.toml:
//
//   [hooks.state.'<abs path of hooks.json>:<event_snake_case>:<group index>:<handler index>']
//   trusted_hash = "sha256:<hex>"
//
// The hash (codex-rs hooks/src/engine/discovery.rs `hook_hash` + config/src/fingerprint.rs
// `version_for_toml`) is sha256 over the compact JSON, keys sorted, of the normalized identity
//   { event_name, matcher?, hooks: [{ type, command, timeout, async, statusMessage? }] }
// where command is commandWindows on Windows, the timeout is normalized (default 600 s;
// SessionEnd is clamped to a small maximum that differs between Codex versions) and unset
// fields are left out. Verified against hashes written by Codex CLI 0.171.
//
// This module only reads config.toml, except pruneOrphans(), which `install --migrate` uses to
// drop trust entries of hooks that no longer exist (after a backup).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const snake = ev => String(ev).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const sortKeys = o => Array.isArray(o) ? o.map(sortKeys)
  : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map(k => [k, sortKeys(o[k])])) : o;
const sha = s => 'sha256:' + crypto.createHash('sha256').update(s).digest('hex');
const CLAMPED = new Set(['session_end', 'interrupt']);

function hookKey(file, ev, gi, hi) { return `${file}:${snake(ev)}:${gi}:${hi}`; }

// Every hash Codex may have stored for this handler (more than one only for clamped timeouts).
function candidateHashes(ev, group, h, { win = process.platform === 'win32' } = {}) {
  const name = snake(ev);
  const command = win && typeof h.commandWindows === 'string' ? h.commandWindows : h.command;
  const t = Number.isFinite(h.timeout) ? h.timeout : null;
  const timeouts = CLAMPED.has(name)
    ? [...new Set([...Array.from({ length: 10 }, (_, i) => i + 1).filter(m => t === null || m <= t), t].filter(x => x !== null && x >= 1))]
    : [Math.max(1, t === null ? 600 : t)];
  const out = new Set();
  for (const timeout of timeouts) {
    const handler = { type: 'command', command, timeout, async: !!h.async };
    if (typeof h.statusMessage === 'string') handler.statusMessage = h.statusMessage;
    if (h.onFailure !== undefined) handler.onFailure = h.onFailure;
    const id = { event_name: name, hooks: [handler] };
    if (group && typeof group.matcher === 'string') id.matcher = group.matcher;
    out.add(sha(JSON.stringify(sortKeys(id))));
  }
  return out;
}

function unquote(q, s) { return q === "'" ? s : s.replace(/\\(["\\])/g, '$1'); }

// [hooks.state.'key'] tables → Map key → { hash, from, to, plain } (line range; plain = holds
// nothing but trust fields, so it can be removed safely).
function readStates(text) {
  const lines = String(text || '').split(/\r?\n/);
  const states = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*\[\s*hooks\.state\.(['"])(.*)\1\s*\]\s*(#.*)?$/);
    if (!m) continue;
    let j = i + 1; let hash = null; let plain = true;
    for (; j < lines.length && !/^\s*\[/.test(lines[j]); j++) {
      const l = lines[j].trim();
      if (!l || l.startsWith('#')) continue;
      const hm = l.match(/^trusted_hash\s*=\s*"([^"]*)"/);
      if (hm) hash = hm[1];
      else if (!/^(trusted_content_hash|enabled)\s*=/.test(l)) plain = false;
    }
    states.set(unquote(m[1], m[2]), { hash, from: i, to: j, plain });
  }
  return states;
}

function eachHandler(data, fn) {
  for (const [ev, groups] of Object.entries((data && data.hooks) || {})) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((g, gi) => (g && Array.isArray(g.hooks) ? g.hooks : []).forEach((h, hi) => fn(ev, g, h, gi, hi)));
  }
}

// Trust of the handlers `isOurs` selects: { trusted, untrusted, changed } lists of event names.
// untrusted = no trust entry; changed = an entry whose hash belongs to a different hook (e.g. the
// one that was at that position before a migration).
function check(data, { file, toml, isOurs, win }) {
  const states = readStates(toml);
  const r = { trusted: [], untrusted: [], changed: [] };
  eachHandler(data, (ev, g, h, gi, hi) => {
    if (!isOurs(h)) return;
    const st = states.get(hookKey(file, ev, gi, hi));
    if (!st || !st.hash) r.untrusted.push(ev);
    else if (candidateHashes(ev, g, h, { win }).has(st.hash)) r.trusted.push(ev);
    else r.changed.push(ev);
  });
  return r;
}

// Removes trust tables for `file` whose hook position no longer exists in `data`.
function pruneOrphans(toml, { file, data }) {
  const live = new Set();
  eachHandler(data, (ev, g, h, gi, hi) => live.add(hookKey(file, ev, gi, hi)));
  const lines = String(toml).split(/\r?\n/);
  const eol = /\r\n/.test(toml) ? '\r\n' : '\n';
  const drop = new Set(); const removed = [];
  for (const [key, st] of readStates(toml)) {
    if (!key.startsWith(file + ':') || live.has(key) || !st.plain) continue;
    // the blank lines that followed the table go with it
    for (let k = st.from; k < st.to; k++) drop.add(k);
    removed.push(key);
  }
  if (!removed.length) return { text: toml, removed };
  return { text: lines.filter((_, i) => !drop.has(i)).join(eol), removed };
}

function configToml(codexHome) { return path.join(codexHome, 'config.toml'); }
function readToml(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }

module.exports = { snake, hookKey, candidateHashes, readStates, check, pruneOrphans, configToml, readToml };
