'use strict';
// ai-presence command line.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const common = require('./common');
const { P, loadConfig, readJsonSafe, writeJson, socketPath } = common;
const { request } = require('./singleton');

const HELP = `AI Presence – one Discord Rich Presence for Claude Code, Codex and Antigravity CLI

Usage: ai-presence <command>

  install [--migrate] [--tools=claude,codex,antigravity] [--autostart|--no-autostart]
                       register the hooks (once). --migrate replaces other Discord presences.
                       A login item is added automatically when Antigravity desktop is installed
  autostart on|off     login item that keeps the background process running (Antigravity desktop)
  uninstall [--keep-config]
                       remove our hooks and files (config backups are kept)
  status               what is shown on Discord right now and why
  sessions [list]      the open agent sessions (* = shown); keys for "pin <session>"
  doctor               check everything that can prevent the card from showing
  pin <tool|session>   always show this tool (claude/codex/antigravity/claude-chat/chatgpt) or session key
  pin current          keep the session that is shown now
  unpin                back to automatic selection
  pause [minutes]      hide the card (default 60 minutes)   resume   show it again
  enable | disable     turn the integration on/off
  set-app <tool> <id>  use your own Discord application for a tool ("default" to reset)
  alias <project> <name> | hide <project> | unhide <project> | project on|off
  start | stop         start/stop the background process (normally automatic)
  chat on|off          also show the Claude / ChatGPT desktop apps while their window is in front
                       (Windows, macOS; reads only which app is in front, never what you write)
  demo [--live]        play a scripted multi-tool session (--live: on your real Discord)
  logs                 print the last lines of the log
`;

function editConfig(fn) {
  const cur = readJsonSafe(P.config, {}) || {};
  fn(cur);
  writeJson(P.config, cur);
  return request(socketPath(), 'refresh', 800);
}

function startDaemon() {
  const child = spawn(process.execPath, [path.join(__dirname, 'daemon.js')], { detached: true, stdio: 'ignore', windowsHide: true, cwd: P.root });
  child.unref();
}

function knownTool(t) { return !!(require('./adapters').get(t) || require('./sources/chat-apps').TOOLS[t]); }

// `chat on|off`: the chat-app source needs a daemon that keeps running without agent sessions, so
// "on" also adds the login item (remembered as added for chat, so "off" removes it again unless
// Antigravity desktop needs it).
async function chat(arg) {
  const cfg = loadConfig();
  if (arg !== 'on' && arg !== 'off') {
    console.log(`Chat apps: ${cfg.chatApps ? 'on' : 'off'} (Claude and ChatGPT desktop, shown while their window is in front)`);
    return;
  }
  const auto = require('./autostart');
  const m = readJsonSafe(P.manifest, null);
  const saveManifest = patch => { if (m) try { writeJson(P.manifest, { ...m, ...patch }); } catch {} };
  if (arg === 'on') {
    const { ChatApps } = require('./sources/chat-apps');
    if (!new ChatApps().supported()) { console.log('Chat apps are supported on Windows and macOS only.'); process.exitCode = 1; return; }
    const wasOn = auto.isOn();
    await editConfig(c => { c.chatApps = true; });
    if (!wasOn) { auto.set(true); saveManifest({ autostart: true, autostartForced: true, autostartChat: true }); }
    if (!(await request(socketPath(), 'status', 800))) { const c = spawn(process.execPath, [path.join(__dirname, 'daemon.js'), '--resident'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: P.root }); c.unref(); }
    console.log('Chat apps on: Claude and ChatGPT desktop are shown while their window is in front.');
    console.log('  Only which app is in front is read – never window titles or what you write.');
    console.log(`  Login item: ${auto.entry().file} (keeps the background process running).`);
    console.log('  Claude desktop counts as Claude Code while you used Claude Code there in the last');
    console.log(`  ${cfg.chatCodeGraceMinutes} minutes (config "chatCodeGraceMinutes").`);
    return;
  }
  await editConfig(c => { c.chatApps = false; });
  if (m && m.autostartChat && !auto.antigravityDesktopPresent() && auto.isOn()) {
    auto.set(false); saveManifest({ autostart: false, autostartForced: false, autostartChat: false });
    console.log('Chat apps off. Login item removed.');
  } else console.log('Chat apps off.');
}

function printSessions(st) {
  if (!st.sessions.length) { console.log('Sessions: none'); return; }
  for (const s of st.sessions) {
    const mark = s.key === st.selected ? '*' : ' ';
    console.log(`${mark} ${s.key}  ${s.state}${s.activity && s.state === 'working' ? ` (${s.activity})` : ''}  project=${s.project || '-'}  model=${s.model || '-'}  since ${new Date(s.start).toLocaleTimeString()}`);
  }
}

// `sessions [list]`: the live sessions (key = what `pin <session>` takes), * = shown on Discord.
async function sessions() {
  const alive = await request(socketPath(), 'status', 1500);
  const st = alive ? JSON.parse(alive) : readJsonSafe(P.status, null);
  if (!st || !st.updatedAt || !Array.isArray(st.sessions)) { console.log('Sessions: none (the background process has not run yet)'); return; }
  if (!alive) console.log('Background process: not running – the list below is from its last run.');
  printSessions(st);
}

// Codex skips untrusted hooks without a word, so doctor checks config.toml for our hooks.
function codexTrustLine(t, line) {
  const codex = require('./adapters').get('codex');
  const trust = require('./codex-trust');
  const toml = trust.readToml(trust.configToml(codex.codexHome()));
  let data; try { data = JSON.parse(fs.readFileSync(t.file, 'utf8').replace(/^﻿/, '')); } catch { return; }
  const r = trust.check(data, { file: t.file, toml: toml || '', isOurs: codex.install.isOurs });
  const bad = [...r.untrusted, ...r.changed];
  const how = 'start the Codex CLI in a terminal (`codex`) and choose "Trust all and continue" on the "Hooks need review" screen, or open /hooks there and trust the "AI Presence" entries';
  line(!bad.length, bad.length
    ? `Codex: ${bad.length} of ${bad.length + r.trusted.length} hooks not trusted (${bad.join(', ')}) – Codex skips them silently`
    : 'Codex: hooks trusted', how);
}

async function status() {
  const alive = await request(socketPath(), 'status', 1500);
  const st = alive ? JSON.parse(alive) : readJsonSafe(P.status, null);
  if (!alive) console.log('Background process: not running (it starts with the next agent event)');
  else console.log(`Background process: running (pid ${st.pid}, v${st.version})`);
  if (!st || !st.updatedAt) { console.log('No status yet.'); return; }
  console.log(`Discord: ${st.discord.connected ? 'connected' : 'not connected'}${st.discord.lastError ? ` (${st.discord.lastError})` : ''}`);
  if (st.paused) console.log('Paused.');
  printSessions(st);
  if (st.selected) console.log(`Shown: ${st.selected} (${st.reason})`);
  if (st.activity) console.log(`Card: ${st.activity.details} | ${st.activity.state}`);
  const pin = readJsonSafe(P.pin, null);
  if (pin) console.log(`Pinned: ${pin.key || pin.tool}`);
}

async function doctor() {
  const { scan, commands } = require('./install');
  const { candidatePaths } = require('./discord-ipc');
  let ok = true;
  const line = (good, msg, hint) => { if (!good) ok = false; console.log(`${good ? 'OK  ' : 'FAIL'} ${msg}${!good && hint ? `\n     → ${hint}` : ''}`); };
  const major = Number(process.versions.node.split('.')[0]);
  line(major >= 18, `Node.js ${process.version}`, 'install Node.js 18 or newer');
  const sock = candidatePaths().find(p => p.startsWith('\\\\') || fs.existsSync(p));
  line(!!sock, `Discord RPC socket ${sock ? 'found' : 'not found'}`, 'start the Discord desktop app (the browser version has no RPC); Flatpak/Snap: see README');
  line(fs.existsSync(path.join(P.app, 'src', 'hook.js')), `app installed in ${P.app}`, 'run: ai-presence install');
  const r = scan();
  for (const t of r.tools) {
    if (t.error) line(false, `${t.name}: ${t.file} cannot be parsed`, t.error);
    else {
      // If install cannot build a command for this tool, rerunning install will not help: say why.
      const blocked = !t.ours.length ? commands(t.tool).error : null;
      line(t.ours.length > 0, `${t.name}: hooks ${t.ours.length ? 'registered' : 'missing'} (${t.file})`, blocked || 'run: ai-presence install');
      if (t.tool === 'codex' && t.ours.length) codexTrustLine(t, line);
    }
    for (const l of t.legacy) line(false, `${t.name}: conflicting ${l.name}`, 'run: ai-presence install --migrate');
  }
  for (const l of r.legacy.installs) console.log(`WARN ${l.name} is still installed in ${l.dir} (after install --migrate it is disabled; remove it with its own uninstaller when you like)`);
  for (const f of r.legacy.autostart) console.log(`WARN login item of another presence: ${f}\n     → run: ai-presence install --migrate (moves it to the backups)`);
  console.log('NOTE Antigravity CLI: run /hooks in agy to confirm the "ai-presence" hooks are loaded.');
  const auto = require('./autostart');
  if (auto.antigravityDesktopPresent()) {
    const hubs = require('./sources/antigravity-desktop').findHubs().filter(h => h.desktop);
    console.log(`INFO Antigravity desktop: installed, ${hubs.length ? 'running (local language server found)' : 'not running'}`);
    line(auto.isOn(), 'login item for Antigravity desktop', 'run: ai-presence autostart on (Antigravity desktop has no hooks)');
  }
  const chatOn = !!loadConfig().chatApps;
  if (chatOn) line(auto.isOn(), 'login item for chat apps (Claude / ChatGPT desktop)', 'run: ai-presence chat on (the background process must keep running for chat detection)');
  else if (auto.isOn() && !auto.antigravityDesktopPresent()) {
    console.log(`INFO login item ${auto.entry().file} is on, but neither Antigravity desktop nor chat apps need it; remove it with: ai-presence autostart off`);
  }
  const alive = await request(socketPath(), 'status', 1500);
  console.log(`INFO background process ${alive ? 'running' : chatOn ? 'not running – chat detection is off until the next agent event or sign-in (ai-presence start)' : 'not running (starts with the next agent event)'}`);
  const cfg = loadConfig();
  if (!cfg.enabled) line(false, 'integration disabled', 'run: ai-presence enable');
  if (cfg.pauseUntil > Date.now()) console.log(`INFO paused until ${new Date(cfg.pauseUntil).toLocaleString()}`);
  process.exitCode = ok ? 0 : 1;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = new Set(rest.filter(a => a.startsWith('--')));
  const args = rest.filter(a => !a.startsWith('--'));
  const flag = name => { const f = rest.find(a => a.startsWith(`--${name}=`)); return f ? f.split('=').slice(1).join('=') : null; };
  switch (cmd) {
    case 'install': {
      const { install } = require('./install');
      const tools = flag('tools') ? flag('tools').split(',').map(s => s.trim()).filter(Boolean) : null;
      const autostart = flags.has('--autostart') ? true : flags.has('--no-autostart') ? false : undefined;
      const r = install({ migrate: flags.has('--migrate'), tools, autostart, log: m => console.log('  ' + m) });
      console.log(`Installed to ${r.app}`);
      for (const pid of r.endedDaemons || []) console.log(`  ended a background process that did not stop (pid ${pid})`);
      for (const m of r.migrated) console.log(`  migrated: ${m}`);
      for (const m of r.disabledLegacy) console.log(`  legacy: ${m}`);
      for (const c of r.conflicts) console.log(`  CONFLICT: ${c}`);
      for (const w of r.warnings) console.log(`  warning: ${w}`);
      // Exit code stays 0 on purpose: the other tools were installed, and install-windows.cmd /
      // install-macos.command treat a non-zero exit as a failed installation of everything.
      for (const s of r.skipped) console.log(`  NOT INSTALLED: ${s}`);
      if (r.startedResident) console.log('  started the background process (chat apps / Antigravity desktop need it running)');
      if (r.removedAutostart) console.log(`  removed login item ${r.removedAutostart} (Antigravity desktop is not installed)`);
      console.log('\nNext: restart open agent sessions so they load the hooks.');
      console.log('  Codex: start the Codex CLI in a terminal (`codex`) once and choose "Trust all and continue"');
      console.log('         on the "Hooks need review" screen – until then Codex skips the hooks silently.');
      console.log('         "ai-presence doctor" shows whether they are trusted.');
      console.log('  Antigravity: run /hooks to confirm "ai-presence" is loaded.');
      return;
    }
    case 'uninstall': {
      const { uninstall } = require('./install');
      const r = uninstall({ keepConfig: flags.has('--keep-config'), log: m => console.log('  ' + m) });
      for (const pid of r.endedDaemons || []) console.log(`  ended a background process that did not stop (pid ${pid})`);
      for (const w of r.warnings) console.log(`  warning: ${w}`);
      console.log(`Uninstalled. Backups of the changed config files are in ${P.backups}`);
      return;
    }
    case 'status': return status();
    case 'sessions':
      if (args[0] && args[0] !== 'list') throw new Error('usage: ai-presence sessions [list]');
      return sessions();
    case 'doctor': return doctor();
    case 'pin': {
      const target = args[0];
      if (!target) throw new Error('usage: ai-presence pin <claude|codex|antigravity|claude-chat|chatgpt|session-key|current>');
      let pin;
      if (target === 'current') {
        const st = readJsonSafe(P.status, {});
        if (!st || !st.selected) throw new Error('nothing is shown right now');
        pin = { key: st.selected };
      } else if (knownTool(target)) pin = { tool: target };
      else pin = { key: target };
      writeJson(P.pin, { ...pin, at: Date.now() });
      await request(socketPath(), 'refresh', 800);
      console.log(`Pinned ${pin.key || pin.tool}.`);
      return;
    }
    case 'unpin': fs.rmSync(P.pin, { force: true }); await request(socketPath(), 'refresh', 800); console.log('Automatic selection.'); return;
    case 'pause': {
      const min = Number(args[0] || 60);
      await editConfig(c => { c.pauseUntil = Date.now() + Math.max(1, min) * 60000; });
      console.log(`Paused for ${min} minutes.`); return;
    }
    case 'resume': await editConfig(c => { c.pauseUntil = 0; }); console.log('Resumed.'); return;
    case 'enable': await editConfig(c => { c.enabled = true; }); console.log('Enabled.'); return;
    case 'disable': await editConfig(c => { c.enabled = false; }); console.log('Disabled (hooks stay installed but do nothing).'); return;
    case 'set-app': {
      const [tool, id] = args;
      if (!tool || !id || !(knownTool(tool) || tool === 'generic')) throw new Error('usage: ai-presence set-app <claude|codex|antigravity|claude-chat|chatgpt|generic> <application-id|default>');
      if (id !== 'default' && !/^\d{17,20}$/.test(id)) throw new Error('an application id is 17–20 digits (Discord Developer Portal → your app → Application ID)');
      await editConfig(c => { c.applications = { ...(c.applications || {}), [tool]: id === 'default' ? '' : id }; });
      console.log('Done.'); return;
    }
    case 'alias': if (args.length < 2) throw new Error('usage: ai-presence alias <project-folder> <shown name>'); await editConfig(c => { c.aliases = { ...(c.aliases || {}), [args[0]]: args.slice(1).join(' ') }; }); console.log('Done.'); return;
    case 'hide': if (!args[0]) throw new Error('usage: ai-presence hide <project-folder>'); await editConfig(c => { c.hiddenProjects = [...new Set([...(c.hiddenProjects || []), args[0]])]; }); console.log('Done.'); return;
    case 'unhide': await editConfig(c => { c.hiddenProjects = (c.hiddenProjects || []).filter(p => p !== args[0]); }); console.log('Done.'); return;
    case 'project': await editConfig(c => { c.showProject = args[0] !== 'off'; }); console.log('Done.'); return;
    case 'chat': return chat(args[0]);
    case 'autostart': {
      const a = require('./autostart');
      if (args[0] !== 'on' && args[0] !== 'off') { console.log(`Login item: ${a.isOn() ? 'on' : 'off'} (${a.entry().file})`); return; }
      console.log(`${args[0] === 'on' ? 'Created' : 'Removed'} ${a.set(args[0] === 'on')}`);
      // an explicit choice: a later install keeps it instead of deciding by itself
      try { const m = readJsonSafe(P.manifest, null); if (m) writeJson(P.manifest, { ...m, autostart: args[0] === 'on', autostartForced: true }); } catch {}
      if (args[0] === 'on' && !(await request(socketPath(), 'status', 800))) { const c = spawn(process.execPath, [path.join(__dirname, 'daemon.js'), '--resident'], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); }
      return;
    }
    case 'start': if (await request(socketPath(), 'status', 800)) console.log('Already running.'); else { startDaemon(); console.log('Started.'); } return;
    case 'stop': console.log((await request(socketPath(), 'stop', 1500)) ? 'Stopped.' : 'Not running.'); return;
    case 'demo': return require('./demo').run({ live: flags.has('--live') });
    case 'logs': {
      try { const t = fs.readFileSync(P.logFile, 'utf8').split('\n'); console.log(t.slice(-60).join('\n')); } catch { console.log('No log yet.'); }
      return;
    }
    case 'version': case '--version': case '-v': console.log(require('../package.json').version); return;
    case undefined: case 'help': case '--help': case '-h': console.log(HELP); return;
    default: console.error(`Unknown command: ${cmd}\n`); console.log(HELP); process.exitCode = 2;
  }
}

module.exports = { main };
