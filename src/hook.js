#!/usr/bin/env node
'use strict';
// Universal hook entry point: `node hook.js <tool> <NativeEvent>`.
// Rules: never block or disturb the agent – finish fast, always exit 0, print only what the tool
// requires (`{}` for Antigravity, nothing for the others). Writes one normalized event to the
// inbox and wakes (or starts) the single background daemon.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const [tool, nativeEvent] = process.argv.slice(2);
let printed = false;
function out() {
  if (printed) return; printed = true;
  try {
    const a = require('./adapters').get(tool);
    const s = a ? a.hookOutput(nativeEvent) : '';
    if (s) process.stdout.write(s);
  } catch {}
}
const finish = () => { out(); process.exitCode = 0; setImmediate(() => process.exit(0)); };
const hardStop = setTimeout(finish, 4000); hardStop.unref();

function readStdin(limit = 8 * 1024 * 1024) {
  return new Promise(resolve => {
    if (process.stdin.isTTY) return resolve('');
    const chunks = []; let n = 0;
    const t = setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8')), 2000);
    process.stdin.on('data', c => { n += c.length; if (n <= limit) chunks.push(c); });
    process.stdin.on('end', () => { clearTimeout(t); resolve(Buffer.concat(chunks).toString('utf8')); });
    process.stdin.on('error', () => { clearTimeout(t); resolve(''); });
  });
}

async function main() {
  const common = require('./common');
  const { P, loadConfig, socketPath, writeAtomic, ensureDir, log } = common;
  const adapters = require('./adapters');
  const { normalize } = require('./schema');
  const { request } = require('./singleton');
  const adapter = adapters.get(tool);
  if (!adapter) return;
  const cfg = loadConfig();
  if (!cfg.enabled) return;
  const raw = await readStdin();
  let input = {};
  try { input = JSON.parse((raw || '{}').replace(/^﻿/, '')); } catch { return; }
  const at = Date.now();
  const partial = adapter.parse(nativeEvent, input);
  if (!partial) return;
  const ev = { ...partial, tool, at, hookPpid: process.ppid };

  // Owner process (PID + start time) on events that can open or move a session. Cached per
  // session so a prompt costs no process lookup after the first one.
  const cached = ev.type === 'session_start' ? null : readCachedOwner(P, tool, ev.sessionId);
  if (cached) ev.owner = cached;
  else {
    try {
      const proc = require('./proc');
      if (process.env.AIP_OWNER_PID) {
        const pid = Number(process.env.AIP_OWNER_PID);
        const chain = proc.ancestorsSync(pid);
        if (chain[0]) ev.owner = { pid: chain[0].pid, start: chain[0].start };
      } else {
        ev.owner = proc.findOwner(proc.ancestorsSync(process.ppid), adapter.ownerMatch) || undefined;
      }
      if (ev.owner && ev.type !== 'session_end') cacheOwner(P, tool, ev.sessionId, ev.owner, writeAtomic);
    } catch (e) { log('owner lookup failed', e.message); }
  }

  const clean = normalize(ev);
  if (!clean) return;
  ensureDir(P.inbox);
  const name = `${String(at).padStart(14, '0')}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
  writeAtomic(path.join(P.inbox, name), JSON.stringify(clean));

  const reply = await request(socketPath(), 'wake', 500);
  if (!reply && clean.type !== 'session_end' && clean.type !== 'turn_end') startDaemon(P);
}

function ownerFile(P, tool, id) { return path.join(P.root, 'state', 'owners', `${tool}-${id}.json`); }
function readCachedOwner(P, tool, id) {
  if (typeof id !== 'string' || !/^[\w.:-]{1,128}$/.test(id)) return null;
  try { const o = JSON.parse(fs.readFileSync(ownerFile(P, tool, id), 'utf8')); return o && o.pid ? o : null; } catch { return null; }
}
function cacheOwner(P, tool, id, owner, writeAtomic) {
  if (typeof id !== 'string' || !/^[\w.:-]{1,128}$/.test(id)) return;
  try { writeAtomic(ownerFile(P, tool, id), JSON.stringify(owner)); } catch {}
}

function startDaemon(P) {
  const daemon = path.join(__dirname, 'daemon.js');
  const child = spawn(process.execPath, [daemon], { detached: true, stdio: 'ignore', windowsHide: true, cwd: P.root, env: process.env });
  child.unref();
}

main().catch(e => { try { require('./common').log('hook error', e); } catch {} }).finally(() => { clearTimeout(hardStop); finish(); });
