'use strict';
// One-time installer: copies the app to ~/.ai-presence/app and registers our hooks with every
// supported tool (whether or not that tool is installed yet – the hooks are inert until it runs).
//
// Safety: foreign hooks/settings are never modified; each changed file is backed up first; a
// file that cannot be parsed is left untouched and reported; running it again is a no-op.
// Conflicts: other Discord presence integrations (e.g. claude-code-discord-presence,
// codex-discord-presence) are detected. With `migrate` their hooks are removed (with backup) and
// their own `disable` command is run so they release the Discord card.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { P, home, windows, readJson, writeAtomic, writeJson, ensureDir, readJsonSafe } = require('./common');
const adapters = require('./adapters');

const SRC_ROOT = path.resolve(__dirname, '..');

function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }
function fwd(s) { return String(s).replace(/\\/g, '/'); }

function nodePath() { return process.env.AIP_NODE || process.execPath; }
function hookFile() { return path.join(P.app, 'src', 'hook.js'); }

// Windows 8.3 short path so a path with spaces survives agy's whitespace split.
// windowsVerbatimArguments is required: without it Node escapes the inner quotes as \" (MSVC argv
// rules), cmd.exe does not understand that and echoes `C:\"C:\Program Files\..."` back, so every
// path with a space was rejected. `%` is refused because cmd would expand it as a variable.
function shortPath(p) {
  if (!p.includes(' ')) return p;
  if (!windows || /["%]/.test(p)) return null;
  try {
    const out = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${p}") do @echo %~sI`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: true }).trim();
    return out && !/[\s"]/.test(out) && fs.existsSync(out) ? out : null;
  } catch { return null; }
}

function commands(tool) {
  const node = nodePath(); const hook = hookFile();
  if (tool === 'antigravity') {
    const n = shortPath(node); const h = shortPath(hook);
    if (!n || !h) {
      const hint = windows
        ? '8.3 short names are not available for it; install Node.js in a folder without spaces or set AIP_NODE to such a node.exe, then run install again'
        : 'install Node.js in a folder without spaces or set AIP_NODE to such a node binary, then run install again';
      return { error: `the path of node or the app contains spaces (${n ? hook : node}); Antigravity splits hook commands on spaces – ${hint}` };
    }
    return { cmd: ev => `${fwd(n)} ${fwd(h)} antigravity ${ev}` };
  }
  if (windows) {
    // Claude Code runs hooks through Git Bash or PowerShell; forward slashes in double quotes work in both.
    return { cmd: ev => `"${fwd(node)}" "${fwd(hook)}" ${tool} ${ev}` };
  }
  return { cmd: ev => `${shq(node)} ${shq(hook)} ${tool} ${ev}` };
}

function codexWindowsCommand(ev) {
  const ps = `& '${nodePath().replace(/'/g, "''")}' '${hookFile().replace(/'/g, "''")}' codex ${ev}`;
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`;
}

function readConfig(file) {
  if (!fs.existsSync(file)) return { data: {}, exists: false };
  let raw = fs.readFileSync(file, 'utf8');
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  if (!raw.trim()) return { data: {}, exists: true };
  return { data: JSON.parse(raw), exists: true }; // throws on invalid JSON → caller reports, file untouched
}

function backup(file, tool) {
  if (!fs.existsSync(file)) return null;
  ensureDir(P.backups);
  const dest = path.join(P.backups, `${tool}-${path.basename(file)}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.bak`);
  fs.copyFileSync(file, dest);
  return dest;
}

function writeConfig(file, data) {
  ensureDir(path.dirname(file));
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch {}
  writeAtomic(file, JSON.stringify(data, null, 2) + '\n', mode);
}

// ---- legacy / conflicting presences -----------------------------------------------------------
function legacyInstalls() {
  const found = [];
  const h = home();
  const claudeDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(h, '.claude'), 'discord-presence');
  if (fs.existsSync(path.join(claudeDir, 'cli.js'))) found.push({ name: 'claude-code-discord-presence', dir: claudeDir, disable: [path.join(claudeDir, 'cli.js'), 'disable'] });
  const codexRoot = process.env.CODEX_PRESENCE_HOME || (windows && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Codex Discord Presence') : path.join(process.env.XDG_DATA_HOME || path.join(h, '.local', 'share'), 'codex-discord-presence'));
  if (fs.existsSync(path.join(codexRoot, 'launch.cjs'))) found.push({ name: 'codex-discord-presence', dir: codexRoot, disable: [path.join(codexRoot, 'launch.cjs'), 'disable'] });
  // Raxu14/antigravity-discord-presence: a resident poller (no hooks) with its own login item.
  const agdp = process.env.AGDP_DATA_DIR || (windows
    ? path.join(process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local'), 'Antigravity Discord Presence')
    : process.platform === 'darwin' ? path.join(h, 'Library', 'Application Support', 'antigravity-discord-presence')
      : path.join(process.env.XDG_DATA_HOME || path.join(h, '.local', 'share'), 'antigravity-discord-presence'));
  if (fs.existsSync(path.join(agdp, 'config.json')) || fs.existsSync(path.join(agdp, 'status.json'))) found.push({ name: 'antigravity-discord-presence', dir: agdp, configFile: path.join(agdp, 'config.json') });
  // login items that start other presences
  const dirs = [path.join(h, 'Library', 'LaunchAgents'), path.join(process.env.XDG_CONFIG_HOME || path.join(h, '.config'), 'autostart')];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));
  const autostart = [];
  for (const d of dirs) {
    let names = []; try { names = fs.readdirSync(d); } catch {}
    for (const n of names) if (/discord[-_ .]?presence|claude-code-discord|codex-discord/i.test(n) && !/ai-presence/i.test(n)) autostart.push(path.join(d, n));
  }
  return { installs: found, autostart };
}

function scan() {
  const report = { tools: [], legacy: legacyInstalls() };
  for (const a of adapters.all()) {
    const file = a.install.configFile();
    const entry = { tool: a.id, name: a.displayName, file, exists: fs.existsSync(file), ours: [], legacy: [], error: null };
    try { const { data } = readConfig(file); const r = a.install.inspect(data); entry.ours = r.ours; entry.legacy = r.legacy; }
    catch (e) { entry.error = e.message; }
    report.tools.push(entry);
  }
  return report;
}

// ---- install / uninstall ---------------------------------------------------------------------
function copyApp() {
  const dest = P.app;
  if (path.resolve(SRC_ROOT) === path.resolve(dest)) return dest;
  const staging = `${dest}.new-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  ensureDir(staging);
  for (const item of ['src', 'bin', 'assets', 'package.json', 'README.md', 'LICENSE']) {
    const from = path.join(SRC_ROOT, item);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(staging, item), { recursive: true });
  }
  // Swap in place. Hooks that run during the swap fail silently (exit 0) – never block the agent.
  const old = `${dest}.old-${process.pid}`;
  if (fs.existsSync(dest)) fs.renameSync(dest, old);
  fs.renameSync(staging, dest);
  fs.rmSync(old, { recursive: true, force: true });
  return dest;
}

// Daemon processes of THIS installation: node running <root>/app[.old-N|.new-N]/src/daemon.js.
// Matched on the full path, so other node processes are never touched.
function ownDaemons(rows) {
  const norm = s => (windows ? String(s).replace(/\\/g, '/').toLowerCase() : String(s));
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(esc(norm(P.root)) + '/app(\\.(old|new)-\\d+)?/src/daemon\\.js(["\'\\s]|$)');
  const out = [];
  for (const r of rows.values()) if (r.pid !== process.pid && re.test(norm(r.args || ''))) out.push(r.pid);
  return out;
}

function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} }

// Asks the running daemon to stop, then ends daemons of this installation that are still there.
// A daemon that lost its socket keeps running unseen (found on Windows: a 1.0.0 daemon released
// its pipe on "stop" but never exited). Returns the pids that had to be ended.
function stopDaemon() {
  try {
    spawnSync(nodePath(), ['-e', `require(${JSON.stringify(path.join(SRC_ROOT, 'src', 'singleton.js'))}).request(require(${JSON.stringify(path.join(SRC_ROOT, 'src', 'common.js'))}).socketPath(),'stop',800).then(()=>{})`], { timeout: 3000, stdio: 'ignore', env: process.env });
  } catch {}
  const proc = require('./proc');
  const scan = () => { try { return ownDaemons(proc.snapshotSync()); } catch { return []; } };
  let left = scan();
  for (let i = 0; left.length && i < 3; i++) { sleepSync(400); left = scan(); } // one that got "stop" exits within ~1 s
  const ended = [];
  for (const pid of left) { try { process.kill(pid); ended.push(pid); } catch {} }
  if (ended.length) sleepSync(500);
  return ended;
}

// Starts the installed daemon in resident mode (detached). Exits by itself if one already runs.
function startResident() {
  try {
    const c = spawn(nodePath(), [path.join(P.app, 'src', 'daemon.js'), '--resident'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: P.root, env: process.env });
    c.unref();
    return true;
  } catch { return false; }
}

// opts: { tools?: [...ids], migrate?: bool, log?: fn }
function install(opts = {}) {
  const say = opts.log || (() => {});
  const only = opts.tools && opts.tools.length ? new Set(opts.tools) : null;
  ensureDir(P.root);
  const result = { app: null, tools: [], migrated: [], disabledLegacy: [], warnings: [], conflicts: [], skipped: [] };
  result.endedDaemons = stopDaemon(); // the next hook starts the new version
  result.app = copyApp();
  if (!fs.existsSync(P.config)) writeJson(P.config, { enabled: true });
  const manifest = readJsonSafe(P.manifest, {}) || {};
  manifest.version = require('../package.json').version;
  manifest.node = nodePath();
  manifest.installedAt = new Date().toISOString();
  manifest.files = manifest.files || {};

  for (const a of adapters.all()) {
    if (only && !only.has(a.id)) continue;
    const file = a.install.configFile();
    const entry = { tool: a.id, file, changed: false, backup: null, skipped: null };
    result.tools.push(entry);
    let data;
    try { data = readConfig(file).data; } catch (e) { entry.skipped = `cannot parse ${file}: ${e.message} – left unchanged`; result.warnings.push(entry.skipped); continue; }
    const c = commands(a.id);
    if (c.error) { entry.skipped = c.error; result.skipped.push(`${a.displayName}: ${c.error}`); continue; }
    const before = JSON.stringify(data);
    const insp = a.install.inspect(data);
    let next = data;
    if (insp.legacy.length) {
      if (opts.migrate) {
        next = a.install.removeHooks(next, { legacy: true });
        result.migrated.push(...insp.legacy.map(l => `${a.displayName}: removed ${l.name} (${l.events.join(', ')})`));
      } else {
        result.conflicts.push(...insp.legacy.map(l => `${a.displayName}: ${l.name} is also registered in ${file} (${l.events.join(', ')}) – it will compete for the Discord card. Run "ai-presence install --migrate" to replace it.`));
      }
    }
    try {
      next = a.id === 'codex' ? a.install.applyHooks(next, c.cmd, windows ? codexWindowsCommand : null) : a.install.applyHooks(next, c.cmd);
    } catch (e) { entry.skipped = e.message; result.warnings.push(`${a.displayName}: ${e.message}`); continue; }
    if (JSON.stringify(next) !== before) {
      entry.backup = backup(file, a.id);
      writeConfig(file, next);
      entry.changed = true;
    }
    manifest.files[a.id] = { file, lastBackup: entry.backup || (manifest.files[a.id] && manifest.files[a.id].lastBackup) || null };
    say(`${a.displayName}: ${entry.changed ? 'hooks registered' : 'already up to date'} (${file})`);
  }

  const legacy = legacyInstalls();
  if (opts.migrate) {
    for (const l of legacy.installs) {
      if (l.configFile) {
        // It re-reads config.json every few seconds: enabled:false makes it clear its card. Reversible.
        try {
          const cur = readJsonSafe(l.configFile, {}) || {};
          if (cur.enabled !== false) { backup(l.configFile, 'legacy'); writeConfig(l.configFile, { ...cur, enabled: false }); }
          result.disabledLegacy.push(`${l.name}: set "enabled": false in ${l.configFile}; remove its login item / run its "uninstall" when you like`);
        } catch (e) { result.warnings.push(`${l.name}: could not disable it: ${e.message}`); }
        continue;
      }
      try {
        const r = spawnSync(nodePath(), l.disable, { timeout: 8000, encoding: 'utf8', windowsHide: true });
        result.disabledLegacy.push(`${l.name}: ran "${path.basename(l.disable[0])} disable" (${r.status === 0 ? 'ok' : 'exit ' + r.status}); uninstall it later with its own uninstaller`);
      } catch (e) { result.warnings.push(`${l.name}: could not run its disable command: ${e.message}`); }
    }
  } else {
    for (const l of legacy.installs) result.conflicts.push(`${l.name} is installed in ${l.dir} – it will compete for the Discord card. Run "ai-presence install --migrate" to disable it.`);
  }
  if (opts.migrate && (!only || only.has('codex'))) pruneCodexTrust(result);

  // Antigravity desktop has no hooks: a login item starts the daemon. On by default when the
  // desktop app is installed; `autostart: true|false` (or `ai-presence autostart on|off`) forces
  // it and that choice is kept. A login item we added automatically is removed again when the
  // desktop app is not found any more (1.0.0 added one for a leftover data folder alone).
  // Chat apps (`ai-presence chat on`) need it too: the daemon must run without agent sessions.
  const autostart = require('./autostart');
  const chatOn = !!require('./common').loadConfig().chatApps;
  const desktop = autostart.antigravityDesktopPresent();
  if (opts.autostart !== undefined) manifest.autostartForced = true;
  const wantAuto = opts.autostart !== undefined ? !!opts.autostart
    : manifest.autostartForced ? !!manifest.autostart || chatOn
      : desktop || chatOn;
  if (wantAuto) {
    result.autostart = autostart.set(true);
    const why = [chatOn && 'chat apps are on', desktop && 'Antigravity desktop has no hooks'].filter(Boolean).join(', ') || 'autostart on';
    say(`Login item: ${result.autostart} (${why})`);
    // Start the resident daemon of the new version now; otherwise chat / desktop detection stays
    // off until the next agent event or sign-in.
    if ((chatOn || desktop) && opts.startResident !== false && !process.env.AIP_NO_RESIDENT) result.startedResident = startResident();
  }
  else if (opts.autostart === false || (!manifest.autostartForced && manifest.autostart && autostart.isOn())) {
    const f = autostart.set(false);
    if (opts.autostart === undefined) result.removedAutostart = f;
  }
  manifest.autostart = wantAuto;

  for (const f of legacy.autostart) {
    if (!opts.migrate) { result.warnings.push(`login item of another presence found: ${f} – remove it to stop it from starting at sign-in ("ai-presence install --migrate" moves it to the backups)`); continue; }
    // Moved, not deleted: it can be put back from the backups folder.
    try {
      ensureDir(P.backups);
      const dest = path.join(P.backups, `login-item-${new Date().toISOString().replace(/[:.]/g, '-')}-${path.basename(f)}`);
      try { fs.renameSync(f, dest); } catch { fs.copyFileSync(f, dest); fs.rmSync(f, { force: true }); }
      result.migrated.push(`login item of another presence moved to ${dest}`);
    } catch (e) { result.warnings.push(`could not move the login item ${f}: ${e.message}`); }
  }
  writeJson(P.manifest, manifest);
  return result;
}

// --migrate: trust entries in Codex config.toml for hook positions that no longer exist (left by
// the replaced presence) are removed, after a backup. Entries of existing hooks are never touched.
function pruneCodexTrust(result) {
  const codex = adapters.get('codex');
  const trust = require('./codex-trust');
  const file = codex.install.configFile();
  const tomlFile = trust.configToml(codex.codexHome());
  const toml = trust.readToml(tomlFile);
  if (toml === null) return;
  try {
    const { data } = readConfig(file);
    const { text, removed } = trust.pruneOrphans(toml, { file, data });
    if (!removed.length) return;
    backup(tomlFile, 'codex');
    writeAtomic(tomlFile, text, (() => { try { return fs.statSync(tomlFile).mode & 0o777; } catch { return 0o600; } })());
    result.migrated.push(...removed.map(k => `Codex: removed the stale trust entry of a hook that no longer exists (${k.slice(file.length + 1)})`));
  } catch (e) { result.warnings.push(`Codex: could not clean up config.toml: ${e.message}`); }
}

function uninstall(opts = {}) {
  const say = opts.log || (() => {});
  const result = { tools: [], removedApp: false, warnings: [] };
  result.endedDaemons = stopDaemon();
  for (const a of adapters.all()) {
    const file = a.install.configFile();
    const entry = { tool: a.id, file, changed: false, backup: null, deleted: false };
    result.tools.push(entry);
    if (!fs.existsSync(file)) continue;
    let data;
    try { data = readConfig(file).data; } catch (e) { result.warnings.push(`cannot parse ${file}: ${e.message} – left unchanged`); continue; }
    const next = a.install.removeHooks(data);
    if (JSON.stringify(next) === JSON.stringify(data)) continue;
    entry.backup = backup(file, a.id);
    writeConfig(file, next);
    entry.changed = true;
    say(`${a.displayName}: hooks removed (${file})`);
  }
  try { const f = require('./autostart').entry().file; if (fs.existsSync(f)) { require('./autostart').set(false); say(`Login item removed: ${f}`); } } catch (e) { result.warnings.push(`could not remove the login item: ${e.message}`); }
  if (!opts.keepData) {
    // remove the app and runtime state; keep backups/ so earlier configs can still be restored
    for (const item of ['app', 'state', 'logs', 'install-manifest.json', 'config.json']) {
      const p = path.join(P.root, item);
      if (item === 'config.json' && opts.keepConfig) continue;
      try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { result.warnings.push(`could not remove ${p}: ${e.message}`); }
    }
    result.removedApp = true;
  }
  return result;
}

module.exports = { install, uninstall, scan, commands, shortPath, legacyInstalls, hookFile, stopDaemon, ownDaemons };
