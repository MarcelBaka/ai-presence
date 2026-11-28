'use strict';
// A local stand-in for the Discord desktop client's RPC socket, speaking the same framing.
// Used by the test suite and by `ai-presence demo`. Records every SET_ACTIVITY it receives.
const fs = require('fs');
const net = require('net');
const { EventEmitter } = require('events');
const { encode, OP } = require('./discord-ipc');

class FakeDiscord extends EventEmitter {
  constructor(sockPath) {
    super();
    this.path = sockPath; this.frames = []; this.handshakes = []; this.conns = new Set(); this.server = null;
  }
  get activities() { return this.frames.filter(f => f.cmd === 'SET_ACTIVITY').map(f => (f.args && f.args.activity) || null); }
  get last() { const a = this.activities; return a.length ? a[a.length - 1] : undefined; }

  start() {
    try { fs.unlinkSync(this.path); } catch {}
    return new Promise((resolve, reject) => {
      this.server = net.createServer(c => this._conn(c));
      this.server.once('error', reject);
      this.server.listen(this.path, () => resolve(this));
    });
  }

  _conn(c) {
    this.conns.add(c);
    let buf = Buffer.alloc(0); let clientId = null;
    c.on('error', () => {});
    c.on('close', () => this.conns.delete(c));
    c.on('data', d => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 8) {
        const op = buf.readUInt32LE(0); const len = buf.readUInt32LE(4);
        if (buf.length < 8 + len) break;
        const msg = JSON.parse(buf.toString('utf8', 8, 8 + len));
        buf = buf.subarray(8 + len);
        if (op === OP.HANDSHAKE) {
          clientId = msg.client_id; this.handshakes.push(clientId);
          c.write(encode(OP.FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1, user: { id: '1', username: 'demo' } } }));
          this.emit('handshake', clientId);
        } else if (op === OP.FRAME) {
          this.frames.push({ ...msg, clientId });
          c.write(encode(OP.FRAME, { cmd: msg.cmd, nonce: msg.nonce, evt: null, data: (msg.args && msg.args.activity) || null }));
          this.emit('frame', msg, clientId);
          if (msg.cmd === 'SET_ACTIVITY') this.emit('activity', (msg.args && msg.args.activity) || null, clientId);
        } else if (op === OP.CLOSE) { c.end(); }
      }
    });
  }

  // Simulates Discord quitting: drops every client and stops listening.
  async stop() {
    for (const c of this.conns) c.destroy();
    this.conns.clear();
    await new Promise(r => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
    try { fs.unlinkSync(this.path); } catch {}
  }

  waitFor(pred, timeout = 8000) {
    return new Promise((resolve, reject) => {
      const check = () => { const a = this.activities; if (!a.length) return undefined; return pred(a[a.length - 1]) ? a[a.length - 1] : undefined; };
      const hit = check(); if (hit !== undefined) return resolve(hit);
      const t = setTimeout(() => { this.off('activity', on); reject(new Error(`timeout waiting for activity; last: ${JSON.stringify(this.last)}`)); }, timeout);
      const on = a => { if (pred(a)) { clearTimeout(t); this.off('activity', on); resolve(a); } };
      this.on('activity', on);
    });
  }
}

module.exports = { FakeDiscord };
