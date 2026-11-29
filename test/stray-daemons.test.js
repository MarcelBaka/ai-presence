'use strict';
// Hung / orphaned daemons: the installer ends them, and a daemon that lost its socket exits.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { world, sleep, ROOT } = require('./helpers');

const CLI = path.join(ROOT, 'bin', 'ai-presence.js');
const posix = process.platform !== 'win32';
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

test('ownDaemons matches only daemon.js of this installation', () => {
  const prev = process.env.AIP_HOME;
  const home = posix ? '/home/x/.ai-presence' : 'C:\\Users\\X\\.ai-presence';
  process.env.AIP_HOME = home;
  try {
    delete require.cache[require.resolve('../src/install')];
    const { ownDaemons } = require('../src/install');
    const j = (...p) => (posix ? path.posix.join(home, ...p) : path.win32.join(home, ...p));
    const rows = new Map([
      [11, { pid: 11, args: `"/usr/bin/node" "${j('app', 'src', 'daemon.js')}" --resident` }],
      [12, { pid: 12, args: `node ${j('app', 'src', 'daemon.js')}` }],
      [13, { pid: 13, args: `node ${j('app.old-77', 'src', 'daemon.js')}` }],
      [14, { pid: 14, args: 'node /opt/other/app/src/daemon.js' }],
      [15, { pid: 15, args: `node ${j('app', 'src', 'daemon.jsx')}` }],
      [16, { pid: 16, args: `node ${home}-test${posix ? '/' : '\\'}app${posix ? '/' : '\\'}src${posix ? '/' : '\\'}daemon.js` }],
      [17, { pid: 17, args: `node ${j('app', 'src', 'hook.js')} claude Stop` }],
      [process.pid, { pid: process.pid, args: `node ${j('app', 'src', 'daemon.js')}` }],
    ]);
    assert.deepEqual(ownDaemons(rows).sort(), [11, 12, 13]);
  } finally { if (prev === undefined) delete process.env.AIP_HOME; else process.env.AIP_HOME = prev; delete require.cache[require.resolve('../src/install')]; }
});

test('install ends a daemon of this installation that did not stop, and nothing else', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  const env = { ...w.env, AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json') };
  const forever = 'setInterval(() => {}, 1e6);\n';
  // a hung daemon: runs <AIP_HOME>/app.old-N/src/daemon.js, has no socket, ignores nothing
  const hungFile = path.join(env.AIP_HOME, 'app.old-999', 'src', 'daemon.js');
  const otherFile = path.join(w.base, 'other', 'app', 'src', 'daemon.js'); // same name, another installation
  for (const f of [hungFile, otherFile]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, forever); }
  const hung = spawn(process.execPath, [hungFile], { stdio: 'ignore' });
  const other = spawn(process.execPath, [otherFile], { stdio: 'ignore' });
  try {
    await sleep(300);
    assert.ok(alive(hung.pid) && alive(other.pid));
    const r = spawnSync(process.execPath, [CLI, 'install', '--no-autostart'], { env, encoding: 'utf8', timeout: 45000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`ended a background process that did not stop \\(pid ${hung.pid}\\)`));
    await sleep(500);
    assert.equal(alive(hung.pid), false, 'hung daemon ended');
    assert.equal(alive(other.pid), true, 'a process of another installation is left alone');
    // nothing left to end the second time
    const r2 = spawnSync(process.execPath, [CLI, 'install', '--no-autostart'], { env, encoding: 'utf8', timeout: 45000 });
    assert.doesNotMatch(r2.stdout, /ended a background process/);
  } finally { try { hung.kill(); } catch {} try { other.kill(); } catch {} await w.close(); }
});

test('a daemon exits when another process answers on its socket', { timeout: 30000, skip: !posix && 'needs a replaceable unix socket' }, async () => {
  const w = await world({ discord: true });
  w.env.AIP_SELFCHECK_MS = '300';
  let impostor = null;
  try {
    const o = w.owner();
    await w.hook('claude', 'SessionStart', { hook_event_name: 'SessionStart', session_id: 's', cwd: w.project('p'), source: 'startup' }, o.pid);
    const st = await w.until(s => s.pid && s.sessions.length === 1, 8000, 'daemon up');
    const pid = st.pid;
    assert.ok(alive(pid));
    // the daemon's socket is replaced by another listener (as when it loses it and another starts)
    fs.rmSync(w.env.AIP_SOCKET, { force: true });
    impostor = net.createServer(c => c.end('1\n'));
    await new Promise(r => impostor.listen(w.env.AIP_SOCKET, r));
    const end = Date.now() + 8000;
    while (alive(pid) && Date.now() < end) await sleep(100);
    assert.equal(alive(pid), false, 'daemon exited by itself');
    assert.ok(fs.existsSync(w.env.AIP_SOCKET), 'it did not remove the socket it does not own');
  } finally { if (impostor) impostor.close(); await w.close(); }
});
