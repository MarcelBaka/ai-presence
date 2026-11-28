'use strict';
// Single daemon instance. Windows: a named pipe can be created only once. POSIX: bind() to the
// socket path under a short mkdir lock; a socket left behind by a crashed daemon (connection
// refused) is removed only while holding the lock and only if it is a socket owned by us, so two
// daemons starting at the same time can never both win.
const fs = require('fs');
const net = require('net');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function probe(p, ms = 700) {
  return new Promise(resolve => {
    const s = net.createConnection(p);
    const t = setTimeout(() => { s.destroy(); resolve('alive'); }, ms);
    s.once('connect', () => { clearTimeout(t); s.destroy(); resolve('alive'); });
    s.once('error', e => { clearTimeout(t); resolve(e.code === 'ECONNREFUSED' ? 'stale' : e.code === 'ENOENT' ? 'absent' : `error:${e.code}`); });
  });
}

function tryListen(server, p) {
  return new Promise(resolve => {
    const onErr = e => { server.removeListener('listening', onOk); resolve(e); };
    const onOk = () => { server.removeListener('error', onErr); resolve(null); };
    server.once('error', onErr); server.once('listening', onOk);
    server.listen(p);
  });
}

function takeLock(lock) {
  try { fs.mkdirSync(lock, { mode: 0o700 }); return true; } catch (e) {
    if (e.code !== 'EEXIST') return false;
    try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.rmdirSync(lock); } catch {}
    return false;
  }
}

async function listenExclusive(server, p, { attempts = 150 } = {}) {
  if (/^\\\\[.?]\\pipe\\/i.test(p)) {
    const err = await tryListen(server, p);
    if (!err) return { ok: true };
    if (err.code === 'EADDRINUSE') return { ok: false, reason: 'running' };
    throw err;
  }
  const lock = `${p}.lock`;
  const done = () => { try { fs.chmodSync(p, 0o600); } catch {} let ino = null; try { ino = fs.lstatSync(p).ino; } catch {} return { ok: true, ino }; };
  for (let i = 0; i < attempts; i++) {
    if (!takeLock(lock)) { await sleep(20 + Math.floor(Math.random() * 60)); continue; }
    try {
      let err = await tryListen(server, p);
      if (!err) return done();
      if (err.code !== 'EADDRINUSE') throw err;
      const st = await probe(p);
      if (st === 'alive') return { ok: false, reason: 'running' };
      if (st === 'absent') continue;
      if (st !== 'stale') return { ok: false, reason: `socket unusable (${st})` };
      let own = false;
      try { const s = fs.lstatSync(p); own = s.isSocket() && (typeof process.getuid !== 'function' || s.uid === process.getuid()); } catch {}
      if (!own) return { ok: false, reason: 'stale socket is not ours' };
      try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      err = await tryListen(server, p);
      if (!err) return done();
      if (err.code !== 'EADDRINUSE') throw err;
    } finally { try { fs.rmdirSync(lock); } catch {} }
  }
  return { ok: false, reason: 'could not take the lock' };
}

function release(p, ino) {
  if (!p || ino == null || /^\\\\/.test(p)) return;
  try { if (fs.lstatSync(p).ino === ino) fs.unlinkSync(p); } catch {}
}

// Send one line to the daemon; resolves the reply (string) or null when no daemon answers.
function request(p, line, timeout = 600) {
  return new Promise(resolve => {
    const s = net.createConnection(p);
    let data = ''; let done = false;
    const finish = v => { if (done) return; done = true; clearTimeout(t); try { s.destroy(); } catch {} resolve(v); };
    const t = setTimeout(() => finish(data || null), timeout);
    s.once('connect', () => s.write(line + '\n'));
    s.on('data', d => { data += d; if (data.includes('\n')) finish(data.trim()); });
    s.once('error', () => finish(null));
    s.once('close', () => finish(data ? data.trim() : null));
  });
}

module.exports = { listenExclusive, release, probe, request };
