'use strict';
// Session registry: one record per (tool, sessionId), driven only by normalized events
// (schema.js). Also decides which session the Discord card shows.
//
// Selection order:
//   1. pinned session (or the best session of a pinned tool) while it is alive
//   2. most recent USER interaction: prompt submitted, session opened/resumed/cleared, or an
//      approval answered. Agent activity (tools, thinking) never moves the card by itself –
//      a background agent working in another terminal must not steal the card.
//      Merely OPENING a session does not take the card from one whose agent is working (the
//      Claude desktop app starts a session for every project you click on); a prompt does.
//   3. most recent prompt
//   4. fallback: the currently shown session if still alive (stability), else the most recently
//      active one, else the most recently opened one.
const { INTERACTIONS } = require('./schema');

const keyOf = (tool, sessionId) => `${tool}:${sessionId}`;

function blank(ev) {
  return {
    key: keyOf(ev.tool, ev.sessionId), tool: ev.tool, sessionId: ev.sessionId,
    owner: ev.owner || null, hookPpid: ev.hookPpid || null,
    opened: ev.at, start: ev.startAt || ev.at, cwd: null, transcript: null, model: null, turn: null,
    state: 'waiting', activity: null, stateAt: 0, turnEndAt: 0,
    lastInteraction: 0, lastPrompt: 0, lastEvent: ev.at, ended: 0,
  };
}

// The agent is busy (or waits for an approval) and showed a sign of life recently. The limit is
// needed because an interrupted turn sends no Stop hook and would look busy forever; it is long
// because one command can run for many minutes without an event.
const WORKING_FRESH_MS = 30 * 60000;
function isWorking(s, now, lastWrite = 0) {
  return (s.state === 'working' || s.state === 'approval') && s.activity !== 'chat'
    && now - Math.max(s.lastEvent || 0, lastWrite || 0) <= WORKING_FRESH_MS;
}

class Registry {
  constructor(records = []) {
    this.sessions = new Map();
    for (const r of Array.isArray(records) ? records : []) if (r && r.key && r.tool && r.sessionId) this.sessions.set(r.key, r);
    this.recentlyEnded = []; // { owner, start, at } – lets /clear keep the timer of the same process
  }

  toJSON() { return [...this.sessions.values()]; }
  get(key) { return this.sessions.get(key) || null; }
  live() { return [...this.sessions.values()].filter(s => !s.ended); }

  apply(ev) {
    const key = keyOf(ev.tool, ev.sessionId);
    let s = this.sessions.get(key);

    if (ev.type === 'session_end') {
      if (!s) return false;
      // An end from a different process (e.g. an older process of a resumed session) is ignored.
      if (ev.owner && s.owner && (ev.owner.pid !== s.owner.pid)) return false;
      this.recentlyEnded.push({ owner: s.owner, start: s.start, at: ev.at, tool: s.tool });
      this.recentlyEnded = this.recentlyEnded.filter(r => ev.at - r.at < 60000);
      this.sessions.delete(key);
      return true;
    }

    const isStart = ev.type === 'session_start';
    if (!s || (isStart && s.ended)) {
      s = blank(ev);
      this.sessions.set(key, s);
      // /clear starts a new session id in the same process: keep that process's timer.
      if (isStart && ev.source === 'clear') {
        const prev = this.recentlyEnded.find(r => r.tool === ev.tool && ev.at - r.at < 30000 && (!ev.owner || !r.owner || r.owner.pid === ev.owner.pid));
        if (prev) s.start = prev.start;
      }
    } else if ((isStart || ev.type === 'prompt') && ev.owner && (!s.owner || s.owner.pid !== ev.owner.pid || Math.abs(s.owner.start - ev.owner.start) > 1000)) {
      // Resumed in another process (or the old PID was reused): this is a new run of the session.
      s.owner = ev.owner;
      s.start = ev.startAt || ev.at;
      s.opened = ev.at;
      s.state = 'waiting'; s.activity = null; s.stateAt = ev.at;
    }
    if (!s.owner && ev.owner) s.owner = ev.owner;
    if (ev.hookPpid) s.hookPpid = ev.hookPpid;
    s.lastEvent = Math.max(s.lastEvent, ev.at);
    if (ev.cwd) s.cwd = ev.cwd;
    if (ev.project) s.project = ev.project;
    if (ev.transcript) s.transcript = ev.transcript;
    if (ev.model) s.model = ev.model;

    // Opened only: a hook said the session started. /clear is something the user did in the session
    // they are in, and polled sources (they send startAt) report what the user is looking at.
    const openedOnly = isStart && ev.source !== 'clear' && !ev.startAt;
    const interaction = INTERACTIONS.has(ev.type) && !(isStart && ev.source === 'compact')
      && !(openedOnly && this.workingLeader(key, ev.at));
    if (interaction) s.lastInteraction = Math.max(s.lastInteraction, ev.at);

    // Late events (an async PreToolUse delivered after the turn ended) must not revive a state.
    const late = ev.at < s.stateAt;
    const otherTurn = ev.turn && s.turn && ev.turn !== s.turn;
    const set = (state, activity) => { s.state = state; s.activity = activity; s.stateAt = ev.at; };

    switch (ev.type) {
      case 'session_start':
        if (!late) set('waiting', null);
        break;
      case 'prompt':
        s.lastPrompt = Math.max(s.lastPrompt, ev.at);
        if (ev.turn) s.turn = ev.turn;
        if (!late) set('working', 'thinking');
        break;
      case 'thinking':
        if (!late && !(ev.at <= s.turnEndAt)) {
          // agy has no prompt hook: a model call after the turn ended means work resumed.
          if (s.state === 'approval') s.lastInteraction = Math.max(s.lastInteraction, ev.at);
          set('working', 'thinking');
        }
        break;
      case 'tool':
        if (late || otherTurn || ev.at <= s.turnEndAt) break;
        if (s.state === 'approval') s.lastInteraction = Math.max(s.lastInteraction, ev.at); // approval answered
        set('working', ev.activity || 'tool');
        break;
      case 'tool_done':
        if (late || otherTurn || ev.at <= s.turnEndAt) break;
        if (s.state === 'approval') s.lastInteraction = Math.max(s.lastInteraction, ev.at);
        set('working', 'thinking');
        break;
      case 'approval':
        if (late || otherTurn) break;
        set('approval', null);
        break;
      case 'turn_end':
        if (otherTurn) break;
        s.turnEndAt = Math.max(s.turnEndAt, ev.at);
        if (!late) set('waiting', null);
        break;
      default: break;
    }
    return true;
  }

  // The other session that had the latest user interaction, if its agent is working.
  workingLeader(key, now) {
    let top = null;
    for (const s of this.live()) if (s.key !== key && s.lastInteraction > 0 && (!top || s.lastInteraction > top.lastInteraction)) top = s;
    return top && isWorking(top, now) ? top : null;
  }

  // Drops sessions whose owner process is gone. alive(owner) → true | false | null (unknown).
  prune({ alive, now = Date.now(), staleMs = 4 * 3600e3, lastWrite = () => 0 }) {
    const removed = [];
    for (const s of this.sessions.values()) {
      let dead = false;
      if (s.owner) dead = alive(s.owner) === false;
      else {
        const seen = Math.max(s.lastEvent, lastWrite(s) || 0);
        dead = now - seen > staleMs;
      }
      if (dead) { this.sessions.delete(s.key); removed.push(s.key); }
    }
    return removed;
  }
}

function byFallback(a, b) {
  return (b.lastEvent - a.lastEvent) || (b.opened - a.opened) || (a.key < b.key ? -1 : 1);
}

// sessions: live records; pin: { key } | { tool } | null; currentKey: what the card shows now.
function select(sessions, { pin = null, currentKey = null } = {}) {
  let pool = sessions.filter(s => !s.ended);
  if (!pool.length) return { session: null, reason: 'none', pinValid: !pin };
  let reason = null;
  let pinValid = true;
  if (pin && pin.key) {
    const hit = pool.find(s => s.key === pin.key);
    if (hit) return { session: hit, reason: 'pinned', pinValid: true };
    pinValid = false; // pinned session is gone → fall back
  } else if (pin && pin.tool) {
    const sub = pool.filter(s => s.tool === pin.tool);
    if (sub.length) { pool = sub; reason = 'pinned-tool'; } else pinValid = false;
  }
  const current = currentKey ? pool.find(s => s.key === currentKey) : null;
  const top = Math.max(...pool.map(s => s.lastInteraction));
  if (top > 0) {
    const leaders = pool.filter(s => s.lastInteraction === top);
    // Ties (same timestamp) keep the current session to avoid flicker.
    if (current && leaders.includes(current)) return { session: current, reason: reason || 'interaction', pinValid };
    leaders.sort((a, b) => (b.lastPrompt - a.lastPrompt) || byFallback(a, b));
    // Only switch away from the current session if the leader really has a newer interaction.
    if (!current || leaders[0].lastInteraction > current.lastInteraction) return { session: leaders[0], reason: reason || 'interaction', pinValid };
  }
  const topPrompt = Math.max(...pool.map(s => s.lastPrompt));
  if (topPrompt > 0 && !current) {
    const s = pool.filter(x => x.lastPrompt === topPrompt).sort(byFallback)[0];
    return { session: s, reason: reason || 'prompt', pinValid };
  }
  if (current) return { session: current, reason: reason || 'current', pinValid };
  return { session: [...pool].sort(byFallback)[0], reason: reason || 'fallback', pinValid };
}

module.exports = { Registry, select, keyOf, isWorking, WORKING_FRESH_MS };
