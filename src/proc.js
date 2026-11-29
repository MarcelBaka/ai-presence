'use strict';
// Process table access, used to find which tool process owns a session and whether it is
// still alive. A process is identified by (pid, start time), so a recycled PID never keeps a
// dead session alive.
//
// Linux: /proc directly (no child process). macOS/BSD: one `ps` call. Windows: one
// PowerShell CIM query.
const fs = require('fs');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const platform = () => process.env.AIP_PROC_PLATFORM || process.platform;

let bootMs = null;
function linuxBootMs() {
  if (bootMs !== null) return bootMs;
  try {
    const m = fs.readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m);
    bootMs = m ? Number(m[1]) * 1000 : 0;
  } catch { bootMs = 0; }
  return bootMs;
}

function linuxRow(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const comm = stat.slice(stat.indexOf('(') + 1, close);
    const f = stat.slice(close + 2).split(' ');
    // f[0]=state f[1]=ppid ... f[19]=starttime (field 22 overall)
    const state = f[0];
    const ppid = Number(f[1]);
    const ticks = Number(f[19]);
    let args = '';
    try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' '); } catch {}
    return { pid, ppid, start: linuxBootMs() + Math.round(ticks * 10), comm, args, zombie: state === 'Z' || state === 'X' };
  } catch { return null; }
}

function parsePs(out) {
  const rows = new Map();
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    const [, pid, ppid, lstart, stat, args] = m;
    const exe = (args.split(' ')[0] || '');
    rows.set(Number(pid), {
      pid: Number(pid), ppid: Number(ppid), start: Date.parse(lstart), comm: path.basename(exe), args,
      zombie: /^Z/.test(stat),
    });
  }
  return rows;
}

const WIN_QUERY = String.raw`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{pid=$_.ProcessId;ppid=$_.ParentProcessId;start=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds();comm=$_.Name;args=$_.CommandLine} } | ConvertTo-Json -Compress`;

function winShell() {
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
}

function parseWin(out) {
  const rows = new Map();
  let list = [];
  try { list = [].concat(JSON.parse(out)); } catch {}
  for (const r of list) {
    if (!r || !Number.isSafeInteger(r.pid)) continue;
    rows.set(r.pid, { pid: r.pid, ppid: r.ppid, start: r.start, comm: r.comm || '', args: r.args || '', zombie: false });
  }
  return rows;
}

// Full snapshot: Map<pid, row>.
function snapshotSync() {
  const p = platform();
  if (p === 'linux') {
    const rows = new Map();
    let names = [];
    try { names = fs.readdirSync('/proc'); } catch {}
    for (const n of names) {
      if (!/^\d+$/.test(n)) continue;
      const r = linuxRow(Number(n));
      if (r) rows.set(r.pid, r);
    }
    return rows;
  }
  const opts = { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } };
  if (p === 'win32') return parseWin(execFileSync(winShell(), ['-NoProfile', '-NonInteractive', '-Command', WIN_QUERY], opts));
  return parsePs(execFileSync('ps', ['-axo', 'pid=,ppid=,lstart=,stat=,args='], opts));
}

function snapshot() {
  const p = platform();
  if (p === 'linux') return Promise.resolve(snapshotSync());
  return new Promise(resolve => {
    const opts = { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } };
    const done = (err, out) => resolve(err ? null : p === 'win32' ? parseWin(out) : parsePs(out));
    if (p === 'win32') execFile(winShell(), ['-NoProfile', '-NonInteractive', '-Command', WIN_QUERY], opts, done);
    else execFile('ps', ['-axo', 'pid=,ppid=,lstart=,stat=,args='], opts, done);
  });
}

// Ancestor chain starting at `pid` (inclusive), nearest first. Uses the cheap per-pid reader on
// Linux and one snapshot elsewhere.
function ancestorsSync(pid, rows) {
  const out = [];
  const get = platform() === 'linux' && !rows ? linuxRow : (p => (rows || (rows = snapshotSync())).get(p) || null);
  let cur = pid;
  let childStart = Infinity;
  for (let i = 0; cur > 0 && i < 32; i++) {
    const r = get(cur);
    if (!r || r.start > childStart + 1000) break; // parent cannot be younger than its child
    out.push(r);
    if (r.ppid === cur) break;
    childStart = r.start;
    cur = r.ppid;
  }
  return out;
}

// Nearest ancestor matching `match(row)` → { pid, start } or null.
function findOwner(ancestors, match) {
  for (const r of ancestors) if (match(r)) return { pid: r.pid, start: r.start };
  return null;
}

// Is the process identified by owner still the same live process?
function isAlive(owner, rows) {
  if (!owner || !owner.pid) return false;
  if (rows) {
    const r = rows.get(owner.pid);
    return !!r && !r.zombie && Math.abs(r.start - owner.start) <= 1000;
  }
  if (platform() === 'linux') {
    const r = linuxRow(owner.pid);
    return !!r && !r.zombie && Math.abs(r.start - owner.start) <= 1000;
  }
  try { process.kill(owner.pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  return null; // alive by pid, identity not verified without a snapshot
}

module.exports = { snapshotSync, snapshot, ancestorsSync, findOwner, isAlive, parsePs, parseWin, linuxRow, winShell };
