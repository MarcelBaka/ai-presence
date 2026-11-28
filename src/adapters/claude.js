'use strict';
// Claude Code adapter.
// Source of truth: Claude Code hooks (~/.claude/settings.json) and the session transcript
// JSONL whose path every hook receives. Hook stdout of SessionStart/UserPromptSubmit is added
// to Claude's context, so our hook prints nothing.
const path = require('path');
const { categorize } = require('./categorize');
const { home } = require('../common');

const id = 'claude';
const displayName = 'Claude Code';

// Native events we register. PreToolUse/PostToolUse run async so Claude never waits for us.
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'CwdChanged', 'SessionEnd'];
const ASYNC = new Set(['PreToolUse', 'PostToolUse']);

function parse(event, input) {
  if (!input || typeof input !== 'object') return null;
  const name = input.hook_event_name || event;
  const base = {
    sessionId: input.session_id,
    cwd: name === 'CwdChanged' ? (input.new_cwd || input.cwd) : input.cwd,
    transcript: input.transcript_path,
    turn: typeof input.prompt_id === 'string' ? input.prompt_id : undefined,
    model: typeof input.model === 'string' ? input.model : (input.model && input.model.id) || undefined,
  };
  switch (name) {
    case 'SessionStart': return { ...base, type: 'session_start', source: input.source };
    case 'UserPromptSubmit': return { ...base, type: 'prompt' };
    case 'PreToolUse': return { ...base, type: 'tool', activity: categorize(input.tool_name) };
    case 'PostToolUse': return { ...base, type: 'tool_done' };
    case 'Notification':
      // permission_prompt = Claude waits for an approval; idle_prompt etc. carry no new state.
      return input.notification_type === 'permission_prompt' ? { ...base, type: 'approval' } : null;
    case 'Stop': return { ...base, type: 'turn_end' };
    case 'CwdChanged': return { ...base, type: 'cwd' };
    case 'SessionEnd':
      // "clear" ends the old session id but the process continues with a new SessionStart.
      return { ...base, type: 'session_end', source: input.reason };
    default: return null;
  }
}

function hookOutput() { return ''; }

// The process that owns a Claude Code session: the native `claude` binary or the npm cli.js.
function ownerMatch(row) {
  const comm = (row.comm || '').toLowerCase();
  if (/^claude(\.exe)?$/.test(comm)) return true;
  return /@anthropic-ai[\\/]claude-code[\\/]|[\\/]claude(\.exe)?(\s|$)/i.test(row.args || '') && !/ai-presence/.test(row.args || '');
}

// ---- installation ---------------------------------------------------------------------------
function configFile() {
  return process.env.AIP_CLAUDE_SETTINGS || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home(), '.claude'), 'settings.json');
}

const OUR = /ai-presence[\\/]+app[\\/]+(src[\\/]+)?hook\.js/i;
// Legacy single-tool presences that would fight over the Discord card.
const LEGACY = [
  { name: 'claude-code-discord-presence (MarcelBaka)', re: /discord-presence[\\/]+hook\.js/i },
  { name: 'Discord presence hook', re: /discord[-_ ]?(rpc|presence|status)/i },
];

function isOurs(h) { return !!h && typeof h.command === 'string' && OUR.test(h.command); }
function legacyKind(h) {
  if (!h || typeof h.command !== 'string' || isOurs(h)) return null;
  const hit = LEGACY.find(l => l.re.test(h.command));
  return hit ? hit.name : null;
}

function eachHandler(data, fn) {
  const hooks = data && data.hooks;
  if (!hooks || typeof hooks !== 'object') return;
  for (const [ev, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) if (g && Array.isArray(g.hooks)) for (const h of g.hooks) fn(ev, h, g);
  }
}

function filterHandlers(data, drop) {
  const out = JSON.parse(JSON.stringify(data || {}));
  if (!out.hooks || typeof out.hooks !== 'object') return out;
  for (const ev of Object.keys(out.hooks)) {
    const groups = out.hooks[ev];
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const hs = g.hooks.filter(h => !drop(h));
      if (hs.length === g.hooks.length) kept.push(g);
      else if (hs.length) kept.push({ ...g, hooks: hs });
    }
    if (kept.length) out.hooks[ev] = kept; else delete out.hooks[ev];
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

function validate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('settings.json is not a JSON object');
  if (data.hooks !== undefined && (typeof data.hooks !== 'object' || Array.isArray(data.hooks))) throw new Error('settings.json "hooks" has an unsupported structure');
}

// cmd(event) → command string. Returns a new object; foreign hooks are untouched.
function applyHooks(data, cmd) {
  validate(data);
  const out = filterHandlers(data, isOurs);
  out.hooks = out.hooks || {};
  for (const ev of EVENTS) {
    const h = { type: 'command', command: cmd(ev), timeout: ev === 'SessionEnd' ? 5 : 10 };
    if (ASYNC.has(ev)) h.async = true;
    const group = { hooks: [h] };
    if (ev === 'PreToolUse' || ev === 'PostToolUse') group.matcher = '*';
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
  eachHandler(data, (ev, h) => {
    if (isOurs(h)) ours.add(ev);
    const k = legacyKind(h); if (k) legacy.set(k, [...(legacy.get(k) || []), ev]);
  });
  return { ours: [...ours], legacy: [...legacy].map(([name, events]) => ({ name, events })) };
}

module.exports = {
  id, displayName, EVENTS, parse, hookOutput, ownerMatch,
  install: { configFile, format: 'json', applyHooks, removeHooks, inspect, isOurs },
  usage: () => require('../usage/claude'),
};
