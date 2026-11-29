'use strict';
// Google Antigravity CLI (`agy`) adapter, using its official lifecycle hooks.
//
// Verified facts this adapter relies on (agy 1.2.x–1.4.x; see docs/adapters.md for sources):
// - Hooks live in ~/.gemini/config/hooks.json (global) – NOT in settings.json. Top-level keys
//   are hook NAMES; each maps events to handlers. PreToolUse/PostToolUse take
//   [{ matcher, hooks: [...] }], the other events take a flat handler array.
// - Events: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop.
// - stdin is camelCase protojson with NO event-name field: the event is passed on our command
//   line. Fields used: conversationId, workspacePaths[], transcriptPath, modelName, toolCall
//   {name,args}, invocationNum, stepIdx, terminationReason.
// - stdout is parsed with strict protojson: we must print exactly `{}` (unknown fields make
//   agy discard the payload).
// - agy splits the command on spaces and does not strip quotes: the command must be bare
//   absolute paths without spaces.
// - We never register PreToolUse: a PreToolUse hook must return a decision and agy treats
//   "allow" as auto-approval, which would bypass the user's permission prompts.
// - There is no prompt-submit hook. PreInvocation fires before every model call; the newest
//   node of the transcript tells a new user turn (USER_INPUT) from a follow-up call.
// - agy records no token usage in readable form (conversations are binary protobuf). Tokens
//   are shown only if the transcript ever carries explicit usage fields; never estimated.
const fs = require('fs');
const path = require('path');
const { categorize } = require('./categorize');
const { home } = require('../common');

const id = 'antigravity';
const displayName = 'Antigravity';
const HOOK_NAME = 'ai-presence';
const EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'PostToolUse', 'Stop'];
const GROUPED = new Set(['PreToolUse', 'PostToolUse']);

// Reads the newest conversational node of the agy transcript
// (brain/<id>/.system_generated/logs/transcript.jsonl, {step_index, source, type, content,
// tool_calls}). Reads backwards in chunks; never more than `maxBytes`.
function lastNode(file, maxBytes = 2 * 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    let pos = size; let tail = '';
    const CH = 64 * 1024;
    while (pos > 0 && size - pos < maxBytes) {
      const n = Math.min(CH, pos); pos -= n;
      const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, pos);
      tail = buf.toString('utf8') + tail;
      const lines = tail.split('\n');
      const startIdx = pos > 0 ? 1 : 0; // first piece may be a partial line
      for (let i = lines.length - 1; i >= startIdx; i--) {
        const l = lines[i].trim(); if (!l) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        if (o && (o.type === 'USER_INPUT' || o.type === 'PLANNER_RESPONSE')) return o;
      }
      tail = pos > 0 ? lines[0] : '';
    }
  } catch {} finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
  return null;
}

function parse(event, input, { readNode = lastNode } = {}) {
  if (!input || typeof input !== 'object') return null;
  const cwd = Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === 'string' ? input.workspacePaths[0] : input.cwd;
  const base = {
    sessionId: input.conversationId,
    cwd,
    transcript: input.transcriptPath,
    model: typeof input.modelName === 'string' ? input.modelName : undefined,
  };
  switch (event) {
    case 'SessionStart': return { ...base, type: 'session_start', source: 'startup' };
    case 'PreInvocation': {
      const node = base.transcript ? readNode(base.transcript) : null;
      // First model call of a turn = the user just sent a prompt (a user interaction).
      if (node && node.type === 'USER_INPUT') return { ...base, type: 'prompt' };
      return { ...base, type: 'thinking' };
    }
    case 'PostInvocation': {
      // The model's response is in; if it asked for tools, those run right now.
      const node = base.transcript ? readNode(base.transcript) : null;
      const calls = node && node.type === 'PLANNER_RESPONSE' && Array.isArray(node.tool_calls) ? node.tool_calls : [];
      if (calls.length) return { ...base, type: 'tool', activity: categorize(calls[0] && calls[0].name) };
      return null;
    }
    case 'PostToolUse': return { ...base, type: 'tool_done' };
    case 'Stop': return { ...base, type: 'turn_end' };
    default: return null;
  }
}

function hookOutput() { return '{}'; }

function ownerMatch(row) {
  const comm = (row.comm || '').toLowerCase();
  if (/^(agy|antigravity|antigravity-cli)(\.exe)?$/.test(comm)) return true;
  return /[\\/](agy|antigravity-cli)(\.exe)?(\s|$)/i.test(row.args || '');
}

// ---- installation ---------------------------------------------------------------------------
function configFile() { return process.env.AIP_AGY_HOOKS || path.join(home(), '.gemini', 'config', 'hooks.json'); }

const OUR = /ai-presence[\\/]+app[\\/]+(src[\\/]+)?hook\.js/i;
// On Windows a path with spaces is written as an 8.3 short path (…/AI-PRE~1/app/src/hook.js), which
// no longer contains "ai-presence"; our own invocation signature identifies it instead.
const OUR_SHORT = /[\\/]app[\\/]+src[\\/]+hook\.js antigravity [A-Za-z]+$/;
function isOursHandler(h) { return !!h && typeof h.command === 'string' && (OUR.test(h.command) || OUR_SHORT.test(h.command)); }

function validate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Antigravity hooks.json is not a JSON object');
  for (const [k, v] of Object.entries(data)) {
    if (v !== null && typeof v !== 'object') throw new Error(`Antigravity hooks.json entry "${k}" has an unsupported structure`);
  }
}

function handlersOf(named, ev) {
  const list = named && Array.isArray(named[ev]) ? named[ev] : [];
  return GROUPED.has(ev) ? list.flatMap(g => (g && Array.isArray(g.hooks) ? g.hooks : [])) : list;
}

function applyHooks(data, cmd) {
  validate(data);
  const out = removeHooks(data);
  const named = {};
  for (const ev of EVENTS) {
    const h = { type: 'command', command: cmd(ev), timeout: 10 };
    named[ev] = GROUPED.has(ev) ? [{ matcher: '*', hooks: [h] }] : [h];
  }
  out[HOOK_NAME] = named;
  return out;
}

function removeHooks(data, { legacy = false } = {}) {
  validate(data);
  const out = JSON.parse(JSON.stringify(data || {}));
  delete out[HOOK_NAME];
  for (const [name, named] of Object.entries(out)) {
    if (!named || typeof named !== 'object') continue;
    const evs = Object.keys(named).filter(ev => Array.isArray(named[ev]));
    const all = evs.flatMap(ev => handlersOf(named, ev));
    if (all.length && all.every(h => isOursHandler(h) || (legacy && legacyHandler(h)))) delete out[name];
  }
  return out;
}

function legacyHandler(h) {
  return !!h && typeof h.command === 'string' && !isOursHandler(h) && /discord[-_ ]?(rpc|presence|status)/i.test(h.command);
}

function inspect(data) {
  try { validate(data); } catch { return { ours: [], legacy: [] }; }
  const ours = new Set(); const legacy = [];
  for (const [name, named] of Object.entries(data || {})) {
    if (!named || typeof named !== 'object') continue;
    for (const ev of Object.keys(named)) {
      for (const h of handlersOf(named, ev)) {
        if (isOursHandler(h)) ours.add(ev);
        else if (legacyHandler(h)) legacy.push({ name: `Discord presence hook "${name}"`, events: [ev] });
      }
    }
  }
  return { ours: [...ours], legacy };
}

module.exports = {
  id, displayName, EVENTS, HOOK_NAME, parse, hookOutput, ownerMatch, lastNode,
  install: { configFile, format: 'json', applyHooks, removeHooks, inspect, isOurs: isOursHandler, spaceFreeCommand: true },
  usage: () => require('../usage/antigravity'),
};
