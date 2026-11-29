'use strict';
// The one event format every adapter produces. The daemon never sees tool-specific payloads.
//
// {
//   v: 1,
//   tool:      'claude' | 'codex' | 'antigravity' | <future adapter id>
//   sessionId: opaque id from the tool (Claude session_id, Codex session_id, agy conversationId)
//   type:      see TYPES
//   at:        ms epoch when the hook ran
//   cwd?:      absolute working directory (used locally for the project name only, never sent)
//   transcript?: absolute path of the tool's transcript (read locally for token usage)
//   model?:    model id reported by the tool
//   activity?: one of ACTIVITIES (only for type 'tool')
//   turn?:     turn / prompt id, used to drop late events from a finished turn
//   source?:   SessionStart source (startup | resume | clear | compact | fork)
//   owner?:    { pid, start } of the tool process that owns the session (PID-reuse safe)
// }
//
// Privacy: events never contain prompt text, tool inputs, file names, commands or URLs.

const path = require('path');
const { safeId, safeText } = require('./common');

const TYPES = Object.freeze([
  'session_start', // a session was opened / resumed
  'prompt',        // the user submitted a prompt (a user interaction)
  'thinking',      // the model is generating (agy PreInvocation)
  'tool',          // the agent is using a tool (activity says what kind)
  'tool_done',     // a tool finished; the agent continues working
  'approval',      // the agent waits for the user to approve something
  'turn_end',      // the agent finished its turn and waits for the next prompt
  'cwd',           // the working directory changed
  'focus',         // the user opened / switched to this session (no state change)
  'session_end',   // the session was closed
]);

const ACTIVITIES = Object.freeze(['thinking', 'edit', 'read', 'search', 'run', 'web', 'agent', 'plan', 'mcp', 'tool', 'chat']);

// Events that mean the human did something in this session right now. Only these may move the
// Discord card to a different session; agent activity alone never steals the card.
const INTERACTIONS = new Set(['session_start', 'prompt', 'focus']);

function isAbs(p) { return typeof p === 'string' && p.length < 4096 && path.isAbsolute(p); }

function validOwner(o) {
  return o && Number.isSafeInteger(o.pid) && o.pid > 0 && Number.isFinite(o.start) && o.start > 0;
}

// Returns a clean copy of the event or null when it is not acceptable.
function normalize(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const tool = safeId(ev.tool);
  const sessionId = safeId(ev.sessionId);
  if (!tool || !sessionId || !TYPES.includes(ev.type) || !Number.isFinite(ev.at)) return null;
  const out = { v: 1, tool, sessionId, type: ev.type, at: Math.floor(ev.at) };
  if (isAbs(ev.cwd)) out.cwd = ev.cwd;
  if (isAbs(ev.transcript)) out.transcript = ev.transcript;
  const model = safeText(ev.model, 80); if (model) out.model = model;
  const project = safeText(ev.project, 64); if (project) out.project = project; // name reported by the app itself
  if (ev.type === 'tool') out.activity = ACTIVITIES.includes(ev.activity) ? ev.activity : 'tool';
  const turn = safeId(ev.turn); if (turn) out.turn = turn;
  const source = safeId(ev.source); if (source) out.source = source;
  if (validOwner(ev.owner)) out.owner = { pid: ev.owner.pid, start: ev.owner.start };
  if (Number.isSafeInteger(ev.hookPpid) && ev.hookPpid > 0) out.hookPpid = ev.hookPpid;
  // timer start for a session created by this event (polled sources know when the app started)
  if (Number.isFinite(ev.startAt) && ev.startAt > 0 && ev.startAt <= out.at) out.startAt = Math.floor(ev.startAt);
  return out;
}

module.exports = { TYPES, ACTIVITIES, INTERACTIONS, normalize, validOwner };
