'use strict';
// Antigravity desktop (the IDE) has no hooks. Its language server runs locally and writes
// ~/.gemini/antigravity/daemon/hub_<port>.json with its pid, HTTP port and a local CSRF token.
// This source polls that server (127.0.0.1 only, read-only calls) and turns what it sees into
// the same normalized events the hook adapters produce, so selection and the card work the same.
//
// Read-only calls, as used by Raxu14/antigravity-discord-presence @ 9cddb3c:
//   GetAllCascadeTrajectories, GetCascadeTrajectorySteps, GetConversationMetadata,
//   GetCascadeTrajectoryGeneratorMetadata (real per-response token usage), ReadProject,
//   RetrieveUserQuotaSummary (weekly / 5-hour limits), GetUserStatus (plan name only).
// The API is undocumented; every failure degrades to "no data", never to a guess.
//
// It also serves real token usage for Antigravity CLI conversations when the CLI's own
// language server exposes the same API (looked up by conversation id; nothing if it does not).
const fs = require('fs');
const path = require('path');
const http = require('http');
const { home } = require('../common');
const proc = require('../proc');

const SVC = 'exa.language_server_pb.LanguageServerService';
const BUSY = new Set(['CORTEX_STEP_STATUS_RUNNING', 'CORTEX_STEP_STATUS_GENERATING', 'CORTEX_STEP_STATUS_PENDING', 'CORTEX_STEP_STATUS_QUEUED']);
const ts = s => (s ? Date.parse(s) || 0 : 0);

function hubDirs() {
  if (process.env.AIP_AGY_HUB_DIRS) return process.env.AIP_AGY_HUB_DIRS.split(path.delimiter).filter(Boolean);
  const g = path.join(home(), '.gemini');
  return [path.join(g, 'antigravity', 'daemon'), path.join(g, 'antigravity-cli', 'daemon')];
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

function findHubs() {
  const hubs = [];
  for (const dir of hubDirs()) {
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => /^hub_\d+\.json$/.test(n)); } catch { continue; }
    for (const n of names) {
      const f = path.join(dir, n);
      try {
        const h = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (Number.isSafeInteger(h.pid) && Number.isSafeInteger(h.httpPort) && pidAlive(h.pid)) {
          hubs.push({ pid: h.pid, port: h.httpPort, csrf: typeof h.csrfToken === 'string' ? h.csrfToken : '', startedAt: fs.statSync(f).mtimeMs, desktop: !dir.includes('antigravity-cli') });
        }
      } catch {}
    }
  }
  return hubs.sort((a, b) => b.startedAt - a.startedAt);
}

function api(hub, method, body = {}, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: hub.port, path: `/${SVC}/${method}`, method: 'POST', timeout,
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': hub.csrf, 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      const chunks = []; let size = 0;
      res.on('data', c => { size += c.length; if (size < 32 * 1024 * 1024) chunks.push(c); });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`${method}: HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${method}: timeout`)));
    req.on('error', reject);
    req.end(data);
  });
}

function category(type) {
  const t = String(type || '').replace('CORTEX_STEP_TYPE_', '');
  if (/^(CODE_ACTION|FILE_CHANGE|PROPOSE_CODE|WRITE|EDIT|MOVE|DELETE)/.test(t)) return 'edit';
  if (/BROWSER|URL|WEB|SEARCH_WEB/.test(t)) return 'web';
  if (/^(GREP|FIND|LIST_DIRECTORY|CODE_SEARCH|INTERNAL_SEARCH)/.test(t)) return 'search';
  if (/^(VIEW_|READ_)/.test(t)) return 'read';
  if (/^(RUN_COMMAND|COMMAND_STATUS|SEND_COMMAND|COMPILE|GIT_)/.test(t)) return 'run';
  if (/SUBAGENT/.test(t)) return 'agent';
  if (/^MCP_TOOL/.test(t)) return 'mcp';
  if (/^(AGENCY_TOOL_CALL|GENERIC)/.test(t)) return 'tool';
  if (/^(PLANNER_RESPONSE|USER_INPUT)/.test(t)) return 'thinking';
  if (/^(PLAN|TASK|BRAIN_UPDATE)/.test(t)) return 'plan';
  return null;
}

class AntigravityDesktop {
  constructor({ api: apiImpl = api, find = findHubs, ownerOf } = {}) {
    this.api = apiImpl; this.find = find;
    this.ownerOf = ownerOf || (pid => { const r = proc.ancestorsSync(pid)[0]; return r ? { pid: r.pid, start: r.start } : null; });
    this.owners = new Map();     // hub pid -> owner identity
    this.current = null;         // { id, owner, viewedAt, steps, state, activity }
    this.tokens = new Map();     // conversation id -> { offset, input, output, model, hub }
    this.projects = new Map();
    this.quota = { at: 0, value: null }; this.plan = { at: 0, value: null };
  }

  owner(hub) {
    if (!this.owners.has(hub.pid)) this.owners.set(hub.pid, this.ownerOf(hub.pid));
    return this.owners.get(hub.pid);
  }

  async conversations(hub) {
    const r = await this.api(hub, 'GetAllCascadeTrajectories');
    return Object.entries(r.trajectorySummaries || {}).map(([id, t]) => ({
      id, run: String(t.status || ''), end: String(t.latestExecutorTerminationReason || ''),
      modifiedAt: ts(t.lastModifiedTime), viewedAt: ts(t.annotations && t.annotations.lastUserViewTime),
      projectId: t.trajectoryMetadata && t.trajectoryMetadata.projectId, steps: Number(t.stepCount) || 0,
    }));
  }

  async projectName(hub, id) {
    if (!id || id === 'outside-of-project') return null;
    if (!this.projects.has(id)) {
      let name = null;
      try { const r = await this.api(hub, 'ReadProject', { id }); name = (r.project && r.project.name) || null; } catch {}
      this.projects.set(id, name);
    }
    return this.projects.get(id);
  }

  async refreshTokens(hub, id) {
    const t = { ...(this.tokens.get(id) || { offset: 0, input: 0, output: 0, model: null }) };
    const r = await this.api(hub, 'GetCascadeTrajectoryGeneratorMetadata', { cascadeId: id, generatorMetadataOffset: t.offset }, 8000);
    const list = Array.isArray(r.generatorMetadata) ? r.generatorMetadata : [];
    for (const g of list) {
      const m = (g && g.chatModel) || {}; const u = m.usage || {};
      t.input += Number(u.inputTokens) || 0; t.output += Number(u.outputTokens) || 0;
      if (m.modelDisplayName) t.model = String(m.modelDisplayName).slice(0, 60);
    }
    t.offset += list.length; t.hub = hub.pid;
    this.tokens.set(id, t);
  }

  async refreshAccount(hub, now) {
    if (now - this.quota.at > 60000) {
      let value = null;
      try {
        const groups = (((await this.api(hub, 'RetrieveUserQuotaSummary')).response || {}).groups) || [];
        const model = this.current && this.tokens.get(this.current.id) && this.tokens.get(this.current.id).model;
        const base = String(model || '').replace(/\s*\(.*\)\s*$/, '').trim();
        const g = (base && groups.find(x => String(x.description || '').includes(base))) || groups[0];
        if (g) for (const b of g.buckets || []) {
          const key = b.window === 'weekly' ? 'weekly' : b.window === '5h' ? 'fiveHour' : null;
          if (key && typeof b.remainingFraction === 'number') (value = value || {})[key] = { used: Math.max(0, Math.min(1, 1 - b.remainingFraction)), resetAt: ts(b.resetTime) || null };
        }
      } catch {}
      this.quota = { at: now, value };
    }
    if (now - this.plan.at > 600000) {
      let value = null;
      try { const s = ((await this.api(hub, 'GetUserStatus')).userStatus) || {}; value = (s.planStatus && s.planStatus.planInfo && s.planStatus.planInfo.planName) || null; } catch {} // never name/email
      this.plan = { at: now, value: value ? String(value).slice(0, 30) : null };
    }
  }

  // Real usage for a conversation id (desktop or CLI), in the same shape as the usage readers.
  usage(id) {
    const t = this.tokens.get(id);
    if (!t || !(t.input + t.output)) return null;
    return { available: true, tokens: t.input + t.output, input: t.input, output: t.output, cacheRead: 0, cacheWrite: 0, cost: 0, priced: false, model: t.model, effort: null, plan: this.plan.value, quota: this.quota.value, source: 'antigravity-server' };
  }

  // One polling round. `cliIds`: Antigravity CLI conversation ids known from hooks (usage only).
  // `skip(id, owner)`: true when hooks already own that conversation (then no state events).
  async poll({ now = Date.now(), cliIds = [], skip = () => false } = {}) {
    const events = [];
    const hubs = this.find();
    const desktop = hubs.find(h => h.desktop);
    const ev = (type, extra = {}) => ({ tool: 'antigravity', sessionId: this.current.id, type, at: now, owner: this.current.owner, ...extra });

    // usage for CLI conversations (any hub that knows the id)
    for (const id of cliIds) for (const h of hubs) { try { await this.refreshTokens(h, id); break; } catch {} }

    if (!desktop) {
      if (this.current) { events.push(ev('session_end')); this.current = null; }
      return events;
    }
    const owner = this.owner(desktop);
    if (!owner) return events;
    let list;
    try { list = await this.conversations(desktop); } catch { return events; }
    if (!list.length) return events;
    const score = c => Math.max(c.modifiedAt, c.viewedAt);
    const live = list.filter(c => /RUNNING|BUSY|CANCELING/.test(c.run));
    // the conversation the user is on: the one being viewed (most recently), unless one is running
    const conv = [...(live.length ? live : list)].sort((a, b) => score(b) - score(a))[0];
    if (skip(conv.id, owner)) return events;

    if (!this.current || this.current.id !== conv.id) {
      if (this.current) events.push(ev('session_end'));
      this.current = { id: conv.id, owner, viewedAt: conv.viewedAt, steps: conv.steps, state: null, activity: null };
      // "opened" at the moment the user last looked at it; the timer runs from the app start
      const opened = Math.max(desktop.startedAt, Math.min(now, conv.viewedAt || conv.modifiedAt || now));
      events.push({ ...ev('session_start', { source: 'startup', startAt: Math.min(desktop.startedAt, opened) }), at: opened });
    } else if (conv.viewedAt > this.current.viewedAt) {
      events.push(ev('focus', { at: Math.min(now, conv.viewedAt) }));
      this.current.viewedAt = conv.viewedAt;
    }
    const cur = this.current;
    try {
      const project = await this.projectName(desktop, conv.projectId);
      let n = conv.steps;
      let steps = [];
      if (n) steps = (await this.api(desktop, 'GetCascadeTrajectorySteps', { cascadeId: conv.id, stepOffset: Math.max(0, n - 3) })).steps || [];
      const last = steps[steps.length - 1] || {};
      // a new USER_INPUT step = the user sent a prompt
      if (n > cur.steps && steps.slice(-(n - cur.steps)).some(s => s.type === 'CORTEX_STEP_TYPE_USER_INPUT')) events.push(ev('prompt', { project }));
      cur.steps = n;
      const running = /RUNNING|BUSY/.test(conv.run) || steps.some(s => BUSY.has(s.status));
      let state; let activity = null;
      if (last.status === 'CORTEX_STEP_STATUS_WAITING') state = 'approval';
      else if (running) { state = 'working'; activity = last.type === 'CORTEX_STEP_TYPE_USER_INPUT' ? 'thinking' : ([...steps].reverse().map(s => category(s.type)).find(Boolean) || 'thinking'); }
      else state = 'waiting';
      if (state !== cur.state || activity !== cur.activity) {
        if (state === 'approval') events.push(ev('approval', { project }));
        else if (state === 'working') events.push(activity === 'thinking' ? ev('thinking', { project }) : ev('tool', { activity, project }));
        else events.push(ev('turn_end', { project }));
        cur.state = state; cur.activity = activity; cur.project = project;
      } else if (project && project !== cur.project) { events.push(ev('cwd', { project })); cur.project = project; }
      await this.refreshTokens(desktop, conv.id);
      await this.refreshAccount(desktop, now);
    } catch {}
    return events;
  }
}

module.exports = { AntigravityDesktop, findHubs, category, api };
