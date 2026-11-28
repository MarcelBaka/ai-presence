'use strict';
// Minimal client for the Discord desktop client's local RPC socket (no bot, no token).
// Frame: [opcode u32 LE][length u32 LE][JSON]. Opcodes: 0 HANDSHAKE, 1 FRAME, 2 CLOSE, 3 PING, 4 PONG.
// Windows: \\?\pipe\discord-ipc-N. POSIX: <dir>/discord-ipc-N in XDG_RUNTIME_DIR, TMPDIR, … plus
// Flatpak/Snap subfolders on Linux.
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };

function candidatePaths(env = process.env, platform = process.platform) {
  if (env.AIP_DISCORD_IPC) return env.AIP_DISCORD_IPC.split(path.delimiter).filter(Boolean);
  if (platform === 'win32') return Array.from({ length: 10 }, (_, i) => `\\\\?\\pipe\\discord-ipc-${i}`);
  const bases = [env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP];
  if (platform === 'linux' && typeof process.getuid === 'function') bases.push(`/run/user/${process.getuid()}`);
  bases.push('/tmp');
  const dirs = [];
  for (const b of bases) {
    if (!b || !b.startsWith('/')) continue;
    dirs.push(b);
    if (platform === 'linux') dirs.push(`${b}/app/com.discordapp.Discord`, `${b}/app/com.discordapp.DiscordCanary`, `${b}/snap.discord`, `${b}/.flatpak/dev.vencord.Vesktop/xdg-run`);
  }
  const seen = new Set(); const out = [];
  for (const d of dirs) {
    const n = path.posix.normalize(d).replace(/(.)\/+$/, '$1');
    if (seen.has(n)) continue; seen.add(n);
    for (let i = 0; i < 10; i++) out.push(`${n}/discord-ipc-${i}`);
  }
  return out;
}

function encode(op, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const h = Buffer.alloc(8);
  h.writeUInt32LE(op, 0); h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}

class DiscordIPC extends EventEmitter {
  constructor(clientId) {
    super();
    this.clientId = clientId;
    this.sock = null; this.buf = Buffer.alloc(0); this.ready = false; this.pending = new Map();
  }

  async connect() {
    let lastErr = new Error('Discord is not running (no discord-ipc socket found)');
    for (const p of candidatePaths()) {
      if (!p.startsWith('\\\\') && !fs.existsSync(p)) continue;
      let s;
      try { s = await this._open(p); } catch (e) { lastErr = e; continue; }
      try { await this._handshake(s); this.path = p; return; } catch (e) { lastErr = e; try { s.destroy(); } catch {} }
    }
    throw lastErr;
  }

  _open(p) {
    return new Promise((resolve, reject) => {
      const s = net.createConnection(p);
      const t = setTimeout(() => { s.destroy(); reject(new Error('connect timeout')); }, 1500);
      s.once('connect', () => { clearTimeout(t); resolve(s); });
      s.once('error', e => { clearTimeout(t); reject(e); });
    });
  }

  _handshake(s) {
    return new Promise((resolve, reject) => {
      this.sock = s; this.buf = Buffer.alloc(0); this.ready = false; this.closeErr = null;
      let settled = false;
      const t = setTimeout(() => fail(new Error('no READY from Discord')), 5000);
      const fail = e => { if (settled) return; settled = true; clearTimeout(t); reject(e); };
      this.once('_ready', () => { if (settled) return; settled = true; clearTimeout(t); resolve(); });
      s.on('data', d => this._onData(d));
      s.on('error', e => { if (!this.ready) fail(e); });
      s.on('close', () => {
        const was = this.ready; this.ready = false; if (this.sock === s) this.sock = null;
        for (const p of this.pending.values()) p.reject(new Error('connection closed'));
        this.pending.clear();
        if (was) this.emit('disconnected', this.closeErr); else fail(this.closeErr || new Error('Discord closed the connection'));
      });
      s.write(encode(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
    });
  }

  _onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 8) {
      const op = this.buf.readUInt32LE(0); const len = this.buf.readUInt32LE(4);
      if (this.buf.length < 8 + len) break;
      let msg = null;
      try { msg = JSON.parse(this.buf.toString('utf8', 8, 8 + len)); } catch {}
      this.buf = this.buf.subarray(8 + len);
      if (op === OP.PING) { this._write(OP.PONG, msg || {}); continue; }
      if (op === OP.CLOSE) {
        this.closeErr = Object.assign(new Error(`Discord closed IPC: ${msg && (msg.message || msg.code)}`), { code: msg && msg.code });
        try { this.sock && this.sock.destroy(); } catch {}
        continue;
      }
      if (op !== OP.FRAME || !msg) continue;
      if (msg.cmd === 'DISPATCH' && msg.evt === 'READY') { this.ready = true; this.emit('_ready'); continue; }
      if (msg.nonce && this.pending.has(msg.nonce)) {
        const p = this.pending.get(msg.nonce); this.pending.delete(msg.nonce);
        if (msg.evt === 'ERROR') p.reject(new Error(`Discord: ${msg.data && msg.data.message}`)); else p.resolve(msg.data);
      }
    }
  }

  _write(op, obj) { if (this.sock) this.sock.write(encode(op, obj)); }

  request(cmd, args) {
    if (!this.ready || !this.sock) return Promise.reject(new Error('not connected to Discord'));
    const nonce = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(nonce); reject(new Error(`timeout ${cmd}`)); }, 10000);
      this.pending.set(nonce, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
      this._write(OP.FRAME, { cmd, args, nonce });
    });
  }

  setActivity(activity, pid = process.pid) {
    return this.request('SET_ACTIVITY', activity ? { pid, activity } : { pid });
  }

  close() {
    const s = this.sock;
    if (!s) return;
    try { this._write(OP.CLOSE, {}); } catch {}
    try { s.end(); } catch {}
    setTimeout(() => { try { s.destroy(); } catch {} }, 200).unref();
    this.sock = null; this.ready = false;
  }
}

module.exports = { DiscordIPC, encode, OP, candidatePaths };
