'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { FakeDiscord } = require('../src/fake-discord');
const { request } = require('../src/singleton');

const ROOT = path.resolve(__dirname, '..');
const HOOK = path.join(ROOT, 'src', 'hook.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function tmp(prefix = 'aip-test-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// An isolated world: own home, data dir, daemon socket and fake Discord.
async function world({ config = {}, discord = true } = {}) {
  const base = tmp();
  const env = {
    ...process.env,
    AIP_HOME_DIR: base,
    AIP_HOME: path.join(base, '.ai-presence'),
    AIP_TICK_MS: '150',
    AIP_MIN_PUBLISH_MS: '0',
    AIP_SOCKET: path.join(base, 'd.sock'),
    AIP_DISCORD_IPC: path.join(base, 'discord-ipc-0'),
    AIP_APP_ID_ANTIGRAVITY: '333333333333333333',
    AIP_APP_ID_CLAUDE: '111111111111111111',
    AIP_APP_ID_CODEX: '222222222222222222',
    CODEX_HOME: path.join(base, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(base, '.claude'),
    // Everything else the installer looks at must be inside the throw-away home too: login items
    // (Windows Startup folder in APPDATA, XDG autostart), legacy presences in LOCALAPPDATA /
    // XDG_DATA_HOME, an installed Antigravity desktop. Without this `install --no-autostart`
    // in a test removed the real login item of the machine running the tests.
    APPDATA: path.join(base, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(base, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(base, '.config'),
    XDG_DATA_HOME: path.join(base, '.local', 'share'),
    CODEX_PRESENCE_HOME: path.join(base, 'no-codex-presence'),
    AGDP_DATA_DIR: path.join(base, 'no-agdp'),
    AIP_AGY_DESKTOP_APP: path.join(base, 'no-antigravity-app'),
    AIP_NO_RESIDENT: '1', // install does not start a resident daemon in tests unless a test asks for it
    AIP_AGY_HUB_DIRS: path.join(base, '.gemini', 'antigravity', 'daemon') + path.delimiter + path.join(base, '.gemini', 'antigravity-cli', 'daemon'),
  };
  delete env.AIP_OWNER_PID;
  fs.mkdirSync(env.AIP_HOME, { recursive: true });
  fs.writeFileSync(path.join(env.AIP_HOME, 'config.json'), JSON.stringify({ assetBaseUrl: 'none', idleAfterMinutes: 0, ...config }));
  const fake = discord ? await new FakeDiscord(env.AIP_DISCORD_IPC).start() : null;
  const owners = [];
  const w = {
    base, env, fake, owners,
    owner() { const p = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }); owners.push(p); return p; },
    project(name) { const d = path.join(base, 'projects', name); fs.mkdirSync(path.join(d, '.git'), { recursive: true }); return d; },
    hook(tool, event, payload, ownerPid) {
      return new Promise(resolve => {
        const e = { ...env }; if (ownerPid) e.AIP_OWNER_PID = String(ownerPid);
        const c = spawn(process.execPath, [HOOK, tool, event], { env: e, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = ''; let err = '';
        c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { err += d; });
        c.on('close', code => resolve({ code, out, err }));
        c.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      });
    },
    status() { try { return JSON.parse(fs.readFileSync(path.join(env.AIP_HOME, 'state', 'status.json'), 'utf8')); } catch { return null; } },
    async until(pred, timeout = 8000, label = 'condition') {
      const end = Date.now() + timeout;
      for (;;) {
        const st = w.status();
        try { if (st && pred(st)) return st; } catch {}
        if (Date.now() > end) throw new Error(`timeout: ${label}; status=${JSON.stringify(st && { selected: st.selected, reason: st.reason, activity: st.activity, sessions: st.sessions })}`);
        await sleep(50);
      }
    },
    async close() {
      for (const o of owners) try { o.kill('SIGKILL'); } catch {}
      await request(env.AIP_SOCKET, 'stop', 1000);
      await sleep(350);
      if (fake && fake.server) await fake.stop();
      try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
    },
  };
  return w;
}

function claudeLine(id, model, usage, extra = {}) {
  return JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, model, usage }, ...extra }) + '\n';
}

module.exports = { ROOT, HOOK, sleep, tmp, world, claudeLine };
