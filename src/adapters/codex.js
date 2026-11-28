'use strict';
// OpenAI Codex adapter (CLI, IDE extension and desktop app share the same hook system).
// Source of truth: Codex lifecycle hooks in $CODEX_HOME/hooks.json and the rollout JSONL
// (token_count events) whose path the hooks receive as transcript_path.
// Codex asks the user to trust new hooks once (`/hooks` in the CLI).
const path = require('path');
const { categorize } = require('./categorize');
const { home } = require('../common');

const id = 'codex';
const displayName = 'Codex';

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'];
const ASYNC = new Set(['PreToolUse', 'PostToolUse']);
const TAG = 'AI Presence';

function parse(event, input) {
  if (!input || typeof input !== 'object') return null;
  const name = input.hook_event_name || event;
  const base = {
    sessionId: input.session_id,
    cwd: input.cwd,
    transcript: input.transcript_path,
    turn: typeof input.turn_id === 'string' ? input.turn_id : undefined,
    model: typeof input.model === 'string' ? input.model : undefined,
  };
  switch (name) {
    case 'SessionStart': return { ...base, type: 'session_start', source: input.source };
    case 'UserPromptSubmit': return { ...base, type: 'prompt' };
    case 'PreToolUse': return { ...base, type: 'tool', activity: categorize(input.tool_name) };
    case 'PostToolUse': return { ...base, type: 'tool_done' };
    case 'PermissionRequest': return { ...base, type: 'approval' };
    case 'Stop': return { ...base, type: 'turn_end' };
    case 'SessionEnd': return { ...base, type: 'session_end' };
    default: return null;
  }
}

function hookOutput() { return ''; }

function ownerMatch(row) {
  const comm = (row.comm || '').toLowerCase();
  if (/^codex(-(x86_64|aarch64)-[a-z0-9_-]+)?(\.exe)?$/.test(comm)) return true;
  return /(@openai[\\/]codex[\\/]bin[\\/])?codex\.m?js(\s|"|$)/i.test(row.args || '');
}

// ---- installation ---------------------------------------------------------------------------
function codexHome() { return path.resolve(process.env.CODEX_HOME || path.join(home(), '.codex')); }
function configFile() { return process.env.AIP_CODEX_HOOKS || path.join(codexHome(), 'hooks.json'); }

const OUR = /ai-presence[\\/]+app[\\/]+(src[\\/]+)?hook\.js/i;
function isOurs(h) {
  return !!h && ((typeof h.command === 'string' && OUR.test(h.command)) || (h.statusMessage === TAG && typeof h.command === 'string' && /hook\.js/.test(h.command)));
}
function legacyKind(h) {
  if (!h || isOurs(h)) return null;
  if (h.statusMessage === 'Codex Discord Presence') return 'codex-discord-presence (MarcelBaka)';
  const c = `${h.command || ''} ${h.commandWindows || ''}`;
  if (/codex-discord-presence|discord[-_ ]?(rpc|presence)/i.test(c)) return 'Discord presence hook';
  return null;
}

function validate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Codex hooks.json is not a JSON object');
  if (data.hooks !== undefined && (typeof data.hooks !== 'object' || Array.isArray(data.hooks))) throw new Error('Codex hooks.json "hooks" has an unsupported structure');
}

function filterHandlers(data, drop) {
  const out = JSON.parse(JSON.stringify(data || {}));
  if (!out.hooks) return out;
  for (const ev of Object.keys(out.hooks)) {
    if (!Array.isArray(out.hooks[ev])) continue;
    const kept = [];
    for (const g of out.hooks[ev]) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const hs = g.hooks.filter(h => !drop(h));
      if (hs.length === g.hooks.length) kept.push(g);
      else if (hs.length) kept.push({ ...g, hooks: hs });
    }
    if (kept.length) out.hooks[ev] = kept; else delete out.hooks[ev];
  }
  return out;
}

function applyHooks(data, cmd, cmdWindows) {
  validate(data);
  const out = filterHandlers(data, isOurs);
  out.hooks = out.hooks || {};
  for (const ev of EVENTS) {
    const h = { type: 'command', command: cmd(ev), statusMessage: TAG, timeout: ev === 'SessionEnd' ? 5 : 10 };
    if (cmdWindows) h.commandWindows = cmdWindows(ev);
    if (ASYNC.has(ev)) h.async = true;
    const group = { hooks: [h] };
    if (ev === 'SessionStart') group.matcher = 'startup|resume|clear|fork';
    out.hooks[ev] = [...(Array.isArray(out.hooks[ev]) ? out.hooks[ev] : []), group];
  }
  return out;
}

function removeHooks(data, { legacy = false } = {}) {
  validate(data);
  return filterHandlers(data, h => isOurs(h) || (legacy && !!legacyKind(h)));
}

function inspect(data) {
  const ours = new Set(); const legacy = new Map();
  try { validate(data); } catch { return { ours: [], legacy: [] }; }
  for (const [ev, groups] of Object.entries(data.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) for (const h of (g && Array.isArray(g.hooks) ? g.hooks : [])) {
      if (isOurs(h)) ours.add(ev);
      const k = legacyKind(h); if (k) legacy.set(k, [...(legacy.get(k) || []), ev]);
    }
  }
  return { ours: [...ours], legacy: [...legacy].map(([name, events]) => ({ name, events })) };
}

module.exports = {
  id, displayName, EVENTS, TAG, parse, hookOutput, ownerMatch, codexHome,
  install: { configFile, format: 'json', applyHooks, removeHooks, inspect, isOurs, needsTrust: true },
  usage: () => require('../usage/codex'),
};
