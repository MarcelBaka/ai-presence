'use strict';
// Chat apps (Claude desktop, ChatGPT desktop) have no hooks and expose nothing about the
// conversation. This optional source (`ai-presence chat on`) only looks at WHICH app owns the
// foreground window and turns "you are in the ChatGPT window" into the same normalized events
// the hook adapters produce:
//   app comes to the front     → session_start (first time) or focus, then tool/activity "chat"
//   app goes to the background → turn_end ("in the background")
//   not in front for chatIdleMinutes → session_end
// Only the process name and executable path of the foreground window are read, locally. Window
// titles (which contain conversation titles) are never read; nothing about the chat is sent.
//
// Foreground window: Windows – one long-lived PowerShell helper (user32 GetForegroundWindow,
// resolving ApplicationFrameHost to the hosted app); macOS – `lsappinfo` (no permission needed);
// elsewhere – unsupported. AIP_CHAT_FRONT_FILE (JSON {name, path}) replaces it in tests.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const TOOLS = Object.freeze({
  'claude-chat': { displayName: 'Claude' },
  chatgpt: { displayName: 'ChatGPT' },
});
const SESSION = 'desktop';

// Which chat app a foreground {name, path} belongs to, or null.
function appOf(front) {
  if (!front) return null;
  const p = String(front.path || ''); const n = String(front.name || '');
  if (/[\\/]WindowsApps[\\/]Claude_[^\\/]*[\\/]app[\\/]Claude\.exe$/i.test(p) || /[\\/]AnthropicClaude[\\/](.*[\\/])?claude\.exe$/i.test(p) || p === 'com.anthropic.claudefordesktop') return 'claude-chat';
  if (/(^|[\\/])ChatGPT\.exe$/i.test(p) || /^chatgpt$/i.test(n) || p === 'com.openai.chat') return 'chatgpt';
  return null;
}

// A Claude Code session hosted by the Claude desktop app (its bundled claude-code binary).
const DESKTOP_CODE = /[\\/]claude-code[\\/]\d+\.\d+\.\d+[\\/]|[\\/]Claude\.app[\\/]/i;

const WIN_WATCH = String.raw`$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Diagnostics;
public static class AipFg {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  public static uint Real() {
    IntPtr h = GetForegroundWindow(); if (h == IntPtr.Zero) return 0;
    uint pid; GetWindowThreadProcessId(h, out pid); uint found = pid;
    try {
      if (Process.GetProcessById((int)pid).ProcessName.Equals("ApplicationFrameHost", StringComparison.OrdinalIgnoreCase))
        EnumChildWindows(h, (c, l) => { uint cp; GetWindowThreadProcessId(c, out cp); if (cp != pid) { found = cp; return false; } return true; }, IntPtr.Zero);
    } catch {}
    return found;
  }
}
"@
$parent = __PARENT__
$last = $null
while ($true) {
  if (-not (Get-Process -Id $parent -ErrorAction SilentlyContinue)) { exit }
  $line = "` + '`t' + String.raw`"
  try { $id = [AipFg]::Real(); if ($id -gt 0) { $p = Get-Process -Id $id -ErrorAction Stop; $line = "$($p.ProcessName)` + '`t' + String.raw`$($p.Path)" } } catch {}
  if ($line -ne $last) { [Console]::Out.WriteLine($line); [Console]::Out.Flush(); $last = $line }
  Start-Sleep -Milliseconds 1000
}`;

class ChatApps {
  constructor({ platform = process.env.AIP_PROC_PLATFORM || process.platform } = {}) {
    this.platform = platform;
    this.front = null; this.child = null; this.restartAt = 0;
    this.state = {}; // tool -> { focused, lastFocusAt }
  }

  supported() { return !!process.env.AIP_CHAT_FRONT_FILE || this.platform === 'win32' || this.platform === 'darwin'; }

  // ---- foreground window ---------------------------------------------------------------------
  startWatcher() {
    if (this.child || this.platform !== 'win32' || process.env.AIP_CHAT_FRONT_FILE || Date.now() < this.restartAt) return;
    const { winShell } = require('../proc');
    const script = WIN_WATCH.replace('__PARENT__', String(process.pid));
    const c = spawn(winShell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    c.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        const [name, p] = line.split('\t');
        this.front = name ? { name, path: p || '' } : null;
      }
    });
    c.on('error', () => {});
    c.on('exit', () => { if (this.child === c) { this.child = null; this.front = null; this.restartAt = Date.now() + 10000; } });
    this.child = c;
  }

  stop() {
    if (this.child) { try { this.child.kill(); } catch {} this.child = null; }
    this.front = null;
  }

  async readFront() {
    if (process.env.AIP_CHAT_FRONT_FILE) {
      try { const f = JSON.parse(fs.readFileSync(process.env.AIP_CHAT_FRONT_FILE, 'utf8')); return f && typeof f === 'object' ? f : null; } catch { return null; }
    }
    if (this.platform === 'win32') { this.startWatcher(); return this.front; }
    if (this.platform === 'darwin') {
      const run = args => new Promise(r => execFile('lsappinfo', args, { timeout: 2000 }, (e, out) => r(e ? '' : String(out))));
      const asn = (await run(['front'])).trim();
      if (!asn) return null;
      const info = await run(['info', '-only', 'bundleid', asn]);
      const m = info.match(/"CFBundleIdentifier"\s*=\s*"([^"]+)"/);
      return m ? { name: m[1], path: m[1] } : null;
    }
    return null;
  }

  // ---- events ---------------------------------------------------------------------------------
  // live: registry records; claudeCodeActive(): true when the Claude desktop app is being used
  // for Claude Code right now (then its window does not count as chat).
  async poll({ live = [], now = Date.now(), idleMs = 5 * 60000, claudeCodeActive = () => false } = {}) {
    const app = appOf(await this.readFront());
    const events = [];
    const ev = (tool, type, extra = {}) => events.push({ tool, sessionId: SESSION, type, at: now, ...extra });
    for (const tool of Object.keys(TOOLS)) {
      const st = this.state[tool] || (this.state[tool] = { focused: false, lastFocusAt: 0 });
      const rec = live.find(s => s.tool === tool && s.sessionId === SESSION);
      const focused = app === tool && !(tool === 'claude-chat' && claudeCodeActive());
      if (focused) {
        if (!rec) { ev(tool, 'session_start', { source: 'startup', startAt: now }); ev(tool, 'tool', { activity: 'chat' }); }
        else if (!st.focused || rec.state !== 'working') { ev(tool, 'focus'); ev(tool, 'tool', { activity: 'chat' }); }
        st.lastFocusAt = now;
      } else if (rec) {
        if (rec.state === 'working') ev(tool, 'turn_end');
        const since = st.lastFocusAt || rec.lastEvent || rec.opened || now;
        if (now - since > idleMs) { ev(tool, 'session_end'); st.lastFocusAt = 0; }
      }
      st.focused = focused;
    }
    return events;
  }
}

module.exports = { ChatApps, TOOLS, appOf, DESKTOP_CODE, WIN_WATCH };
