'use strict';
// Login item that starts the daemon in resident mode. Only needed for sources without hooks
// (Antigravity desktop); hook-based agents start the daemon on demand.
// Windows: .vbs in the Startup folder · macOS: LaunchAgent · Linux: XDG autostart .desktop.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { home, P, windows, writeAtomic } = require('./common');

const LABEL = 'io.github.ai-presence';

function xml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function desktopQuote(s) { return '"' + String(s).replace(/(["`$\\])/g, '\\$1') + '"'; }

function entry(node = process.env.AIP_NODE || process.execPath) {
  const daemon = path.join(P.app, 'src', 'daemon.js');
  const env = process.env.AIP_HOME ? { AIP_HOME: process.env.AIP_HOME } : {};
  const platform = process.env.AIP_PROC_PLATFORM || process.platform;
  if (platform === 'win32') {
    const dir = path.join(process.env.APPDATA || path.join(home(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const q = s => '"' + String(s).replace(/"/g, '""') + '"';
    const envLines = Object.entries(env).map(([k, v]) => `sh.Environment("PROCESS")(${q(k)}) = ${q(v)}\r\n`).join('');
    return { file: path.join(dir, 'AI Presence.vbs'), content: `Set sh = CreateObject("WScript.Shell")\r\n${envLines}sh.Run ${q(`"${node}" "${daemon}" --resident`)}, 0, False\r\n` };
  }
  if (platform === 'darwin') {
    const envXml = Object.keys(env).length ? `<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join('')}</dict>` : '';
    return {
      file: path.join(home(), 'Library', 'LaunchAgents', `${LABEL}.plist`),
      content: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string><key>RunAtLoad</key><true/>${envXml}<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(daemon)}</string><string>--resident</string></array></dict></plist>\n`,
    };
  }
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(home(), '.config'), 'autostart');
  const envPart = Object.entries(env).map(([k, v]) => `env ${desktopQuote(`${k}=${v}`)} `).join('');
  return { file: path.join(dir, 'ai-presence.desktop'), content: `[Desktop Entry]\nType=Application\nName=AI Presence\nComment=Discord Rich Presence for AI coding agents\nExec=${envPart}${desktopQuote(node)} ${desktopQuote(daemon)} --resident\nTerminal=false\nNoDisplay=true\nX-GNOME-Autostart-enabled=true\n` };
}

function isOn() { return fs.existsSync(entry().file); }

function set(on) {
  const e = entry();
  if (on) {
    const data = windows ? Buffer.from('﻿' + e.content, 'utf16le') : e.content;
    writeAtomic(e.file, data, 0o644);
  } else {
    if (process.platform === 'darwin' && fs.existsSync(e.file)) { try { execFileSync('launchctl', ['unload', e.file], { stdio: 'ignore' }); } catch {} }
    fs.rmSync(e.file, { force: true });
  }
  return e.file;
}

// Where the Antigravity desktop app (the IDE) is installed. Its data directory
// ~/.gemini/antigravity is NOT used: it stays behind after an uninstall, so it said "installed"
// on machines without the app. AIP_AGY_DESKTOP_APP (path list) replaces the defaults.
function antigravityDesktopCandidates() {
  if (process.env.AIP_AGY_DESKTOP_APP !== undefined) return process.env.AIP_AGY_DESKTOP_APP.split(path.delimiter).filter(Boolean);
  const h = home();
  const platform = process.env.AIP_PROC_PLATFORM || process.platform;
  if (platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');
    const machine = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
    return [path.join(local, 'Programs', 'Antigravity', 'Antigravity.exe'), ...machine.map(p => path.join(p, 'Antigravity', 'Antigravity.exe'))];
  }
  if (platform === 'darwin') return ['/Applications/Antigravity.app', path.join(h, 'Applications', 'Antigravity.app')];
  // Linux: the app directories of the .deb/.rpm/tarball/snap packages (not a bare `antigravity`
  // on PATH, which could be something else).
  return ['/usr/share/antigravity/antigravity', '/opt/Antigravity/antigravity', '/opt/antigravity/antigravity', '/snap/antigravity/current', path.join(h, '.local', 'share', 'antigravity', 'antigravity')];
}

// Antigravity desktop is installed: its executable exists, or it is running right now (a live
// local language server of the desktop app – covers installs in other folders).
function antigravityDesktopPresent() {
  if (antigravityDesktopCandidates().some(f => fs.existsSync(f))) return true;
  try { return require('./sources/antigravity-desktop').findHubs().some(hub => hub.desktop); } catch { return false; }
}

module.exports = { entry, set, isOn, antigravityDesktopPresent, antigravityDesktopCandidates, LABEL };
