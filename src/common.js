'use strict';
// Shared helpers: paths, config, atomic writes, logging, formatting.
// Every component (hook, daemon, CLI, installer) resolves paths through this module,
// so they always agree on where the inbox, state and socket live.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const windows = process.platform === 'win32';

function home() { return process.env.AIP_HOME_DIR || os.homedir(); }

// Root of our installation/data. Kept out of any tool's own config directory so that one
// install serves every tool.
function root() {
  if (process.env.AIP_HOME) return path.resolve(process.env.AIP_HOME);
  return path.join(home(), '.ai-presence');
}

const P = {
  get root() { return root(); },
  get app() { return path.join(root(), 'app'); },
  get config() { return path.join(root(), 'config.json'); },
  get inbox() { return path.join(root(), 'state', 'inbox'); },
  get registry() { return path.join(root(), 'state', 'registry.json'); },
  get status() { return path.join(root(), 'state', 'status.json'); },
  get pin() { return path.join(root(), 'state', 'pin.json'); },
  get logFile() { return path.join(root(), 'logs', 'presence.log'); },
  get backups() { return path.join(root(), 'backups'); },
  get manifest() { return path.join(root(), 'install-manifest.json'); },
};

// Address of the daemon. Windows: per-user named pipe. POSIX: unix socket inside the private
// state dir, or (when that path is too long for sun_path) a hashed path in a private /tmp dir.
function socketPath() {
  if (process.env.AIP_SOCKET) return process.env.AIP_SOCKET;
  const digest = crypto.createHash('sha256').update(windows ? root().toLowerCase() : root()).digest('hex').slice(0, 16);
  if (windows) return `\\\\.\\pipe\\ai-presence-${digest}`;
  const p = path.join(root(), 'state', 'daemon.sock');
  if (Buffer.byteLength(p) <= 100) return p;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  const dir = path.join(os.tmpdir(), `ai-presence-${uid}`);
  privateDir(dir);
  return path.join(dir, `${digest}.sock`);
}

function privateDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') return false; }
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (!windows && typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if (!windows && (st.mode & 0o077)) fs.chmodSync(dir, 0o700);
    return true;
  } catch { return false; }
}

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }

function readJson(file, fallback = null) {
  try {
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

function readJsonSafe(file, fallback = null) {
  try { return readJson(file, fallback); } catch { return fallback; }
}

function writeAtomic(file, data, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function writeJson(file, value) { writeAtomic(file, JSON.stringify(value, null, 2) + '\n'); }

// Built-in Discord application IDs. The application name is what Discord shows after
// "Playing"/"Watching", so each tool gets its own application. These are public IDs, not
// secrets. Tools without an application of their own (Antigravity, the chat apps) use the
// generic "AI Presence" application and name the tool in the text.
const DEFAULT_APPS = Object.freeze({
  claude: '1574164973779681400',
  codex: '1574523878280007710',
  antigravity: '',
  'claude-chat': '',
  chatgpt: '',
  generic: '1584253209558646827', // "AI Presence"
});

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  // Discord application per tool ("" = built-in default). See README "Discord applications".
  applications: { claude: '', codex: '', antigravity: '', 'claude-chat': '', chatgpt: '', generic: '' },
  // "watching" lets the card show next to the VS Code extension (vscord), which uses "playing".
  activityType: 'watching', // playing | watching | listening | competing
  showProject: true,
  hiddenProjects: [],
  aliases: {},
  showActivity: true,
  showTokens: true,
  showCost: true,
  showModel: true,
  tokenCount: 'no_cache_read', // all | no_cache_read | output
  // Images: "auto" uses the bundled art hosted at assetBaseUrl; "" / "none" disables.
  assetBaseUrl: 'https://raw.githubusercontent.com/MarcelBaka/ai-presence/main/assets',
  images: { claude: '', codex: '', antigravity: '', 'claude-chat': '', chatgpt: '' },
  // Chat apps (Claude / ChatGPT desktop): off by default, `ai-presence chat on`. Detected by the
  // foreground window only; a chat session ends after this long in the background.
  chatApps: false,
  chatIdleMinutes: 5,
  // Claude desktop also hosts Claude Code: its window counts as Claude Code (not chat) while you
  // prompted a Claude Code session of the desktop app within this many minutes.
  chatCodeGraceMinutes: 10,
  // How long a session may stay idle (waiting for input) before the card says "Idle".
  idleAfterMinutes: 15,
  // A session with no sign of life (hooks or transcript writes) for this long is dropped
  // when its owner process cannot be verified.
  staleAfterMinutes: 240,
  // Minimum time a selected session keeps the card before a different session that only
  // shows agent activity (no user interaction) can take it.
  focusHoldSeconds: 20,
  // Daemon exits after this long with no live sessions.
  exitAfterIdleMinutes: 30,
  pauseUntil: 0,
});

function loadConfig() {
  const user = readJsonSafe(P.config, {}) || {};
  const cfg = { ...DEFAULT_CONFIG, ...user };
  cfg.applications = { ...DEFAULT_CONFIG.applications, ...(user.applications || {}) };
  cfg.images = { ...DEFAULT_CONFIG.images, ...(user.images || {}) };
  cfg.aliases = user.aliases && typeof user.aliases === 'object' ? user.aliases : {};
  cfg.hiddenProjects = Array.isArray(user.hiddenProjects) ? user.hiddenProjects : [];
  return cfg;
}

function applicationFor(cfg, tool) {
  const env = process.env[`AIP_APP_ID_${String(tool).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  if (env) return env;
  const own = cfg.applications && cfg.applications[tool];
  if (own) return own;
  if (DEFAULT_APPS[tool]) return DEFAULT_APPS[tool];
  return (cfg.applications && cfg.applications.generic) || process.env.AIP_APP_ID_GENERIC || DEFAULT_APPS.generic;
}

let logMax = 512 * 1024;
function log(...args) {
  try {
    ensureDir(path.dirname(P.logFile));
    const line = `${new Date().toISOString()} [${process.pid}] ${args.map(a => a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}\n`;
    try { if (fs.statSync(P.logFile).size > logMax) fs.renameSync(P.logFile, P.logFile + '.1'); } catch {}
    fs.appendFileSync(P.logFile, line, { mode: 0o600 });
  } catch {}
}

function formatTokens(n) {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return (n / 1e3).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, '') + 'k';
  if (n < 1e9) return (n / 1e6).toFixed(n < 1e7 ? 2 : 1).replace(/\.?0+$/, '') + 'M';
  return (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
}

function formatCost(usd) {
  if (!Number.isFinite(usd) || usd <= 0) return null;
  if (usd < 0.01) return '<$0.01';
  if (usd < 100) return '~$' + usd.toFixed(2);
  return '~$' + Math.round(usd);
}

// Accept only short opaque identifiers (session ids, turn ids). Anything else is dropped.
function safeId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v) ? v : null;
}

function safeText(v, max = 64) {
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return t ? t.slice(0, max) : null;
}

module.exports = {
  windows, home, root, P, socketPath, privateDir, ensureDir, readJson, readJsonSafe, writeAtomic, writeJson,
  DEFAULT_APPS, DEFAULT_CONFIG, loadConfig, applicationFor, log, formatTokens, formatCost, safeId, safeText,
};
