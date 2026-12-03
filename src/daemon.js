#!/usr/bin/env node
'use strict';
// The single background process. Started on demand by a hook (or `ai-presence start`), it:
//  - reads normalized events from the inbox and keeps the session registry,
//  - drops sessions whose owner process died (PID + start time, so PID reuse is safe),
//  - reads real token usage from the tools' transcripts,
//  - selects one session and publishes it to Discord, reconnecting when Discord restarts and
//    switching the Discord application when the selected tool changes,
//  - exits by itself after a while without any session.
const fs = require('fs');
const net = require('net');
const path = require('path');
const common = require('./common');
const { P, loadConfig, applicationFor, socketPath, readJsonSafe, writeJson, ensureDir, privateDir, log } = common;
const adapters = require('./adapters');
const { normalize } = require('./schema');
const { Registry, select, isWorking } = require('./registry');
const presence = require('./presence');
const proc = require('./proc');
const { DiscordIPC } = require('./discord-ipc');
const { listenExclusive, release, request } = require('./singleton');
const { AntigravityDesktop } = require('./sources/antigravity-desktop');
const { ChatApps, DESKTOP_CODE } = require('./sources/chat-apps');

const TICK = Number(process.env.AIP_TICK_MS) || 2000;
const MIN_PUBLISH_MS = process.env.AIP_MIN_PUBLISH_MS !== undefined ? Number(process.env.AIP_MIN_PUBLISH_MS) : 4000;
const VERSION = require('../package.json').version;
// --resident: started by the login item (Antigravity desktop has no hooks), never exits when idle.
const RESIDENT = process.argv.includes('--resident');

class Daemon {
  constructor() {
    this.cfg = loadConfig();
    let saved = [];
    try { saved = readJsonSafe(P.registry, []) || []; } catch {}
    this.registry = new Registry(saved);
    this.readers = new Map(); // session key -> { transcript, reader }
    this.discord = null; this.discordApp = null; this.connecting = null;
    this.retryAt = 0; this.backoff = 2000;
    this.lastSent = null; this.lastSentAt = 0; this.pendingTimer = null;
    this.currentKey = null; this.lastReason = null;
    this.emptySince = Date.now();
    this.lastSnapshotAt = 0; this.rows = null;
    this.started = Date.now();
    this.publishCount = 0;
    this.lastError = null;
    this.desktop = new AntigravityDesktop();
    this.desktopBusy = false; this.desktopAt = 0;
    this.chat = new ChatApps(); this.chatBusy = false;
  }

  // ---- events --------------------------------------------------------------------------------
  consumeInbox() {
    let names = [];
    try { names = fs.readdirSync(P.inbox).filter(n => n.endsWith('.json')).sort(); } catch { return false; }
    if (!names.length) return false;
    const events = [];
    for (const n of names) {
      const f = path.join(P.inbox, n);
      try {
        const ev = normalize(JSON.parse(fs.readFileSync(f, 'utf8')));
        if (ev && Date.now() - ev.at < 24 * 3600e3) events.push(ev);
      } catch (e) { log('bad inbox event', n, e.message); }
      try { fs.rmSync(f, { force: true }); } catch {}
    }
    events.sort((a, b) => a.at - b.at);
    let changed = false;
    for (const ev of events) {
      if (!adapters.get(ev.tool)) continue;
      changed = this.registry.apply(ev) || changed;
      if (ev.type === 'session_end') this.forget(`${ev.tool}:${ev.sessionId}`, ev.tool, ev.sessionId);
    }
    return changed;
  }

  forget(key, tool, sessionId) {
    this.readers.delete(key);
    if (tool && sessionId) try { fs.rmSync(path.join(P.root, 'state', 'owners', `${tool}-${sessionId}.json`), { force: true }); } catch {}
  }

  // ---- polled sources (Antigravity desktop and chat apps have no hooks) -------------------------
  async pollSources() {
    const chat = await this.pollChat();
    return (await this.pollDesktop()) || chat;
  }

  applyPolled(events) {
    let changed = false;
    for (const raw of events) {
      const ev = normalize(raw);
      if (!ev) continue;
      changed = this.registry.apply(ev) || changed;
      if (ev.type === 'session_end') this.forget(`${ev.tool}:${ev.sessionId}`);
    }
    return changed;
  }

  // Claude desktop is being used for Claude Code: a Claude Code session hosted by the desktop app
  // is working on a task, however long ago the prompt was, or got a prompt within
  // chatCodeGraceMinutes. Without a process snapshot, any such Claude Code session counts (the card
  // then stays on Claude Code rather than guessing chat).
  claudeCodeActive() {
    const grace = Math.max(0, Number(this.cfg.chatCodeGraceMinutes) || 0) * 60000;
    const now = Date.now();
    return this.registry.live().some(s => {
      if (s.tool !== 'claude') return false;
      const r = this.readers.get(s.key);
      const recent = now - Math.max(s.lastPrompt || 0, s.lastInteraction || 0) <= grace;
      if (!recent && !isWorking(s, now, r ? r.reader.lastWrite : 0)) return false;
      const row = this.rows && s.owner ? this.rows.get(s.owner.pid) : null;
      return row ? DESKTOP_CODE.test(row.args || row.comm || '') : true;
    });
  }

  async pollChat() {
    if (!this.cfg.chatApps) {
      if (this.chat.child || this.registry.live().some(s => s.tool === 'claude-chat' || s.tool === 'chatgpt')) {
        this.chat.stop();
        return this.applyPolled(this.registry.live().filter(s => s.tool === 'claude-chat' || s.tool === 'chatgpt').map(s => ({ tool: s.tool, sessionId: s.sessionId, type: 'session_end', at: Date.now() })));
      }
      return false;
    }
    if (this.chatBusy || !this.chat.supported()) return false;
    this.chatBusy = true;
    try {
      const events = await this.chat.poll({ live: this.registry.live(), idleMs: (Number(this.cfg.chatIdleMinutes) > 0 ? Number(this.cfg.chatIdleMinutes) : 5) * 60000, claudeCodeActive: () => this.claudeCodeActive() });
      return this.applyPolled(events);
    } catch (e) { log('chat apps poll failed', e.message); return false; }
    finally { this.chatBusy = false; }
  }

  async pollDesktop() {
    if (this.cfg.antigravityDesktop === false || this.desktopBusy) return false;
    if (Date.now() - this.desktopAt < Math.max(TICK, Number(process.env.AIP_POLL_MS) || 3000)) return false;
    this.desktopBusy = true; this.desktopAt = Date.now();
    try {
      const agy = this.registry.live().filter(s => s.tool === 'antigravity');
      const desktopKey = this.desktop.current ? `antigravity:${this.desktop.current.id}` : null;
      const cliIds = agy.filter(s => s.key !== desktopKey).map(s => s.sessionId);
      const skip = (id, owner) => { const s = this.registry.get(`antigravity:${id}`); return !!(s && s.owner && owner && s.owner.pid !== owner.pid); };
      return this.applyPolled(await this.desktop.poll({ cliIds, skip }));
    } catch (e) { log('antigravity desktop poll failed', e.message); return false; }
    finally { this.desktopBusy = false; }
  }

  // ---- liveness ------------------------------------------------------------------------------
  aliveFn() {
    const linux = process.platform === 'linux' && !process.env.AIP_PROC_PLATFORM;
    if (linux) return owner => proc.isAlive(owner, null);
    // macOS/Windows: a process snapshot costs a child process, so it is cached – but a PID that is
    // gone is detected at once with kill(pid, 0), and a PID missing from a stale snapshot (an agent
    // started after it was taken) triggers one refresh instead of being treated as dead.
    let refreshed = false;
    const refresh = () => { try { this.rows = proc.snapshotSync(); } catch { this.rows = null; } this.lastSnapshotAt = Date.now(); refreshed = true; };
    if (!this.rows || Date.now() - this.lastSnapshotAt > 30000) refresh();
    return owner => {
      try { process.kill(owner.pid, 0); } catch (e) { if (e.code === 'ESRCH') return false; }
      if (this.rows && !this.rows.has(owner.pid) && !refreshed) refresh();
      if (!this.rows) return null;
      if (!this.rows.has(owner.pid)) return null;
      return proc.isAlive(owner, this.rows);
    };
  }

  prune() {
    const before = this.registry.sessions;
    const meta = new Map([...before.values()].map(s => [s.key, s]));
    const removed = this.registry.prune({
      alive: this.aliveFn(),
      staleMs: this.cfg.staleAfterMinutes * 60000,
      lastWrite: s => { const r = this.readers.get(s.key); return r ? r.reader.lastWrite : 0; },
    });
    for (const k of removed) { const s = meta.get(k); this.forget(k, s && s.tool, s && s.sessionId); log('session gone', k); }
    return removed.length > 0;
  }

  // ---- usage ---------------------------------------------------------------------------------
  usageFor(s) {
    if (s.tool === 'antigravity') { const u = this.desktop.usage(s.sessionId); if (u) return u; }
    const adapter = adapters.get(s.tool);
    if (!adapter || !s.transcript) return null;
    let r = this.readers.get(s.key);
    if (!r || r.transcript !== s.transcript) {
      r = { transcript: s.transcript, reader: adapter.usage().create(s.transcript) };
      this.readers.set(s.key, r);
    }
    try { r.reader.poll(); } catch (e) { log('usage poll failed', s.tool, e.message); }
    // A resumed conversation counts only what happened since it was opened in this process.
    return r.reader.totals(s.start - 5000, this.cfg.tokenCount, s.model);
  }

  // ---- selection + publish --------------------------------------------------------------------
  pin() {
    const p = readJsonSafe(P.pin, null);
    if (!p || (p.until && p.until < Date.now())) return null;
    return p.key ? { key: String(p.key) } : p.tool ? { tool: String(p.tool) } : null;
  }

  compute() {
    const live = this.registry.live();
    const pin = this.pin();
    const res = select(live, { pin, currentKey: this.currentKey });
    if (pin && pin.key && !res.pinValid) { try { fs.rmSync(P.pin, { force: true }); } catch {} log('pinned session gone, pin cleared'); }
    this.lastReason = res.reason;
    if (!res.session) { this.currentKey = null; return { activity: null, app: null, session: null, live }; }
    if (res.session.key !== this.currentKey) log('selected', res.session.key, 'reason', res.reason);
    this.currentKey = res.session.key;
    const usage = this.usageFor(res.session);
    // keep other sessions' usage readers warm (cheap incremental reads)
    for (const s of live) if (s !== res.session) this.usageFor(s);
    const built = presence.build(res.session, usage, this.cfg, { others: live.length - 1 });
    return { activity: built.activity, app: applicationFor(this.cfg, res.session.tool), session: res.session, usage, live, built };
  }

  async ensureDiscord(app) {
    if (this.discord && this.discord.ready && this.discordApp === app) return true;
    if (this.connecting) return false;
    if (Date.now() < this.retryAt && this.discordApp === app) return false;
    if (this.discord) { try { if (this.discord.ready) await this.discord.setActivity(null).catch(() => {}); } catch {} this.discord.close(); this.discord = null; }
    this.discordApp = app;
    const c = new DiscordIPC(app);
    this.connecting = c.connect().then(() => {
      this.discord = c; this.backoff = 2000; this.lastSent = null; this.lastError = null;
      log('connected to Discord', c.path, 'app', app);
      c.on('disconnected', err => {
        log('Discord disconnected', err ? err.message : '');
        if (this.discord === c) { this.discord = null; this.lastSent = null; this.retryAt = Date.now() + 2000; }
        this.schedule(2100);
      });
      return true;
    }).catch(e => {
      this.lastError = e.message;
      this.retryAt = Date.now() + this.backoff;
      this.backoff = Math.min(this.backoff * 2, 60000);
      return false;
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  schedule(ms) {
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => { this.pendingTimer = null; this.publish().catch(e => log('publish error', e)); }, ms);
  }

  publish() {
    if (this._pub) { this._again = true; return this._pub; }
    this._pub = this._publish().catch(e => log('publish error', e)).finally(() => {
      this._pub = null;
      if (this._again) { this._again = false; this.publish(); }
    });
    return this._pub;
  }

  async _publish() {
    this.cfg = loadConfig();
    const paused = !this.cfg.enabled || (this.cfg.pauseUntil && this.cfg.pauseUntil > Date.now());
    const c = paused ? { activity: null, app: null, live: this.registry.live() } : this.compute();
    this.writeStatus(c, paused);
    if (!c.activity) {
      if (this.discord && this.discord.ready && this.lastSent !== 'null') {
        try { await this.discord.setActivity(null); this.lastSent = 'null'; log('activity cleared'); } catch (e) { log('clear failed', e.message); }
      }
      return;
    }
    if (!(await this.ensureDiscord(c.app))) return;
    const json = JSON.stringify(c.activity);
    if (json === this.lastSent) return;
    const wait = this.lastSentAt + MIN_PUBLISH_MS - Date.now();
    if (wait > 0) { this.schedule(wait + 10); return; } // Discord rate limit: coalesce updates
    try {
      await this.discord.setActivity(c.activity);
      this.lastSent = json; this.lastSentAt = Date.now(); this.publishCount++;
    } catch (e) { this.lastError = e.message; log('SET_ACTIVITY failed', e.message); }
  }

  // The model the transcript says answered last (what the card shows), else what a hook reported.
  // Claude Code's hooks carry no model except on SessionStart (and not always there).
  modelOf(s) {
    const r = this.readers.get(s.key);
    return (r && r.reader && typeof r.reader.model === 'string' && r.reader.model) || s.model || null;
  }

  writeStatus(c, paused) {
    const sessions = (c.live || []).map(s => ({
      key: s.key, tool: s.tool, state: presence.displayState(s, this.cfg, Date.now()), activity: s.activity,
      project: presence.projectName(s.cwd, this.cfg, s.project), model: this.modelOf(s), start: s.start,
      lastInteraction: s.lastInteraction, ownerPid: s.owner ? s.owner.pid : null,
    }));
    const status = {
      version: VERSION, pid: process.pid, resident: RESIDENT, startedAt: this.started, updatedAt: Date.now(), paused: !!paused,
      discord: { connected: !!(this.discord && this.discord.ready), app: this.discordApp, lastError: this.lastError, published: this.publishCount },
      selected: c.session ? c.session.key : null, reason: this.lastReason,
      activity: c.activity || null,
      usage: c.usage ? { available: c.usage.available, tokens: c.usage.tokens, cost: c.usage.cost, priced: c.usage.priced } : null,
      sessions,
    };
    try { writeJson(P.status, status); } catch {}
    try { writeJson(P.registry, this.registry.toJSON()); } catch {}
  }

  async tick() {
    const a = this.consumeInbox();
    await this.pollSources();
    const b = this.prune();
    if (this.registry.live().length) this.emptySince = 0;
    else if (!this.emptySince) this.emptySince = Date.now();
    await this.publish();
    // With chat apps on, the daemon has to stay to notice the next chat (like --resident).
    if (!RESIDENT && !this.cfg.chatApps && this.emptySince && Date.now() - this.emptySince > this.cfg.exitAfterIdleMinutes * 60000) {
      log('no sessions for a while, exiting');
      await this.shutdown();
    }
    await this.checkSocket();
    return a || b;
  }

  // A daemon whose socket server stopped, or that another daemon replaced, would keep running
  // unseen: reading the inbox and talking to Discord next to the real one, and out of reach of
  // `stop`. So it asks its own socket who answers, and exits if that is not itself.
  async checkSocket(now = Date.now()) {
    const every = Number(process.env.AIP_SELFCHECK_MS) || 60000;
    if (!this.sock || this.stopping || now - (this.checkedAt || 0) < every) return;
    this.checkedAt = now;
    const reply = await request(this.sock, 'pid', 1500);
    if (reply === String(process.pid)) { this.checkFails = 0; return; }
    if (reply) { log('another process answers on the socket, exiting:', reply.slice(0, 40)); await this.shutdown({ socketLost: true, otherOwner: true }); return; }
    this.checkFails = (this.checkFails || 0) + 1;
    if (this.checkFails >= 2) { log('own socket does not answer, exiting'); await this.shutdown({ socketLost: true }); }
  }

  // socketLost: the socket path is no longer ours. Closing the server would then delete whatever
  // is at that path now (libuv unlinks a unix socket's path on close; the inode check in release()
  // does not help, inode numbers are reused) – i.e. the socket of the daemon that replaced us.
  // otherOwner: another daemon runs; do not overwrite its registry with our stale one.
  async shutdown({ socketLost = false, otherOwner = false } = {}) {
    if (this.stopping) return; this.stopping = true;
    setTimeout(() => process.exit(0), 3000); // whatever hangs below, the process ends
    try { this.chat.stop(); } catch {}
    try { if (this.discord && this.discord.ready) await Promise.race([this.discord.setActivity(null), new Promise(r => setTimeout(r, 800))]); } catch {}
    try { this.discord && this.discord.close(); } catch {}
    if (!otherOwner) try { writeJson(P.registry, this.registry.toJSON()); } catch {}
    if (!socketLost) {
      try { this.server && this.server.close(); } catch {}
      release(this.sock, this.ino);
    }
    setTimeout(() => process.exit(0), 300);
  }
}

async function main() {
  ensureDir(path.join(P.root, 'state'));
  privateDir(path.join(P.root, 'state'));
  ensureDir(P.inbox);
  const d = new Daemon();
  const server = net.createServer(conn => {
    let buf = '';
    conn.on('error', () => {});
    conn.on('data', async chunk => {
      buf += chunk;
      if (!buf.includes('\n')) return;
      const cmd = buf.trim(); buf = '';
      if (cmd === 'wake') { conn.end('ok\n'); setImmediate(() => d.tick().catch(e => log('tick error', e))); return; }
      if (cmd === 'status') { conn.end(JSON.stringify(readJsonSafe(P.status, {})) + '\n'); return; }
      if (cmd === 'stop') { conn.end('bye\n'); d.shutdown(); return; }
      if (cmd === 'pid') { conn.end(`${process.pid}\n`); return; }
      if (cmd === 'refresh') { d.lastSent = null; conn.end('ok\n'); d.tick().catch(() => {}); return; }
      conn.end('unknown\n');
    });
  });
  const sock = socketPath();
  const res = await listenExclusive(server, sock);
  if (!res.ok) { log('daemon not started:', res.reason); process.exit(0); }
  d.server = server; d.sock = sock; d.ino = res.ino;
  log('daemon started', VERSION, process.version, process.platform);
  process.on('SIGTERM', () => d.shutdown());
  process.on('SIGINT', () => d.shutdown());
  process.on('uncaughtException', e => log('uncaught', e));
  process.on('unhandledRejection', e => log('unhandled', e));
  const loop = async () => {
    try { await d.tick(); } catch (e) { log('tick error', e); }
    if (!d.stopping) setTimeout(loop, TICK);
  };
  loop();
}

if (require.main === module) main();

module.exports = { Daemon };
