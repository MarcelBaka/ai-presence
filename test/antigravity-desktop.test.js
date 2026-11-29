'use strict';
// Antigravity desktop (no hooks): a fake local language server, the resident daemon, fake Discord.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { world, sleep, ROOT } = require('./helpers');
const { category } = require('../src/sources/antigravity-desktop');

const posix = process.platform !== 'win32';
const opts = { timeout: 60000, skip: !posix && 'unix-socket based fake Discord' };
const CONV = '11111111-2222-3333-4444-555555555555';
const CLI_CONV = 'cli-conv-1';

function fakeServer() {
  const st = {
    run: 'CASCADE_RUN_STATUS_RUNNING', stepStatus: 'CORTEX_STEP_STATUS_RUNNING', stepType: 'CORTEX_STEP_TYPE_CODE_ACTION',
    viewedAt: Date.now() - 1000, steps: 3, calls: [],
  };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const m = req.url.split('/').pop();
      st.calls.push(m);
      if (req.headers['x-codeium-csrf-token'] !== 'tok') { res.writeHead(403); return res.end('{}'); }
      const b = JSON.parse(body || '{}');
      const out = {
        GetAllCascadeTrajectories: { trajectorySummaries: { [CONV]: { stepCount: st.steps, status: st.run, lastModifiedTime: new Date().toISOString(), trajectoryMetadata: { projectId: 'p1' }, annotations: { title: 'Secret title', lastUserViewTime: new Date(st.viewedAt).toISOString() } } } },
        ReadProject: { project: { name: 'my-app' } },
        GetCascadeTrajectorySteps: { steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' }, { type: st.stepType, status: st.stepStatus }] },
        GetCascadeTrajectoryGeneratorMetadata: b.generatorMetadataOffset ? {} : b.cascadeId === CLI_CONV
          ? { generatorMetadata: [{ chatModel: { modelDisplayName: 'Gemini 3 Pro', usage: { inputTokens: '40000', outputTokens: '2000' } } }] }
          : { generatorMetadata: [{ chatModel: { modelDisplayName: 'Gemini Test', usage: { inputTokens: '1000', outputTokens: '234' } } }] },
        RetrieveUserQuotaSummary: { response: { groups: [{ description: 'Models within this group: Gemini Test', buckets: [{ window: 'weekly', remainingFraction: 0.77 }, { window: '5h', remainingFraction: 0.95 }] }] } },
        GetUserStatus: { userStatus: { email: 'secret@example.com', name: 'Jan Kowalski', planStatus: { planInfo: { planName: 'Pro' } } } },
      }[m];
      res.writeHead(out ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out || {}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, st, port: srv.address().port })));
}

async function setup(w) {
  const hubDir = path.join(w.base, '.gemini', 'antigravity', 'daemon');
  fs.mkdirSync(hubDir, { recursive: true });
  const ls = await fakeServer();
  const app = w.owner(); // stands in for the language server process
  fs.writeFileSync(path.join(hubDir, `hub_${ls.port}.json`), JSON.stringify({ pid: app.pid, httpPort: ls.port, csrfToken: 'tok' }));
  w.env.AIP_AGY_HUB_DIRS = hubDir;
  w.env.AIP_POLL_MS = '200';
  const d = spawn(process.execPath, [path.join(ROOT, 'src', 'daemon.js'), '--resident'], { env: w.env, detached: true, stdio: 'ignore' });
  d.unref();
  return { ls, app, hubDir };
}

test('step type categories', () => {
  assert.equal(category('CORTEX_STEP_TYPE_CODE_ACTION'), 'edit');
  assert.equal(category('CORTEX_STEP_TYPE_RUN_COMMAND'), 'run');
  assert.equal(category('CORTEX_STEP_TYPE_VIEW_FILE'), 'read');
  assert.equal(category('CORTEX_STEP_TYPE_GREP_SEARCH'), 'search');
  assert.equal(category('CORTEX_STEP_TYPE_BROWSER_ACTION'), 'web');
  assert.equal(category('CORTEX_STEP_TYPE_MCP_TOOL'), 'mcp');
});

test('desktop: no hooks needed – resident daemon shows status, real tokens, plan and limit; never title/email', opts, async () => {
  const w = await world();
  const { ls, app } = await setup(w);
  try {
    const a = await w.fake.waitFor(x => x && /tokens/.test(x.state), 10000);
    assert.equal(a.details, 'Antigravity · my-app');
    assert.equal(a.state, 'Editing files · 1.2k tokens');
    assert.equal(w.fake.handshakes[w.fake.handshakes.length - 1], '333333333333333333');
    const s = w.status();
    assert.equal(s.resident, true);
    assert.equal(s.selected, `antigravity:${CONV}`);
    const json = JSON.stringify(w.fake.frames);
    assert.ok(!json.includes('secret@example.com') && !json.includes('Jan Kowalski') && !json.includes('Secret title'), 'privacy');
    ls.st.stepStatus = 'CORTEX_STEP_STATUS_WAITING';
    await w.fake.waitFor(x => x && x.state.startsWith('Needs approval'), 8000);
    ls.st.stepStatus = 'CORTEX_STEP_STATUS_DONE'; ls.st.run = 'CASCADE_RUN_STATUS_IDLE';
    await w.fake.waitFor(x => x && x.state.startsWith('Waiting for input'), 8000);
    // closing the app (language server gone) ends the session and clears the card
    app.kill('SIGKILL');
    await w.fake.waitFor(x => x === null, 10000);
  } finally { ls.srv.close(); await w.close(); }
});

test('desktop + Claude: background agent work does not steal; opening the conversation does', opts, async () => {
  const w = await world();
  const { ls } = await setup(w);
  try {
    await w.fake.waitFor(x => x && x.details === 'Antigravity · my-app', 10000);
    const oc = w.owner(); const pc = w.project('terminal-work');
    await w.hook('claude', 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'c', cwd: pc }, oc.pid);
    await w.fake.waitFor(x => x && x.details === 'Claude Code · terminal-work', 8000);
    ls.st.stepType = 'CORTEX_STEP_TYPE_RUN_COMMAND'; // Antigravity keeps working in the background
    await sleep(1200);
    assert.equal(w.fake.last.details, 'Claude Code · terminal-work');
    ls.st.viewedAt = Date.now(); // the user switches to the Antigravity window / conversation
    await w.fake.waitFor(x => x && x.details === 'Antigravity · my-app' && x.state.startsWith('Running commands'), 8000);
  } finally { ls.srv.close(); await w.close(); }
});

test('Antigravity CLI conversation gets real tokens from the local server when it knows the id', opts, async () => {
  const w = await world();
  const { ls } = await setup(w);
  try {
    const o = w.owner(); const p = w.project('cli-proj');
    ls.st.viewedAt = Date.now() - 60000;
    await w.hook('antigravity', 'SessionStart', { conversationId: CLI_CONV, workspacePaths: [p], modelName: 'gemini-3-pro' }, o.pid);
    await w.fake.waitFor(x => x && x.details === 'Antigravity · cli-proj' && /42k tokens/.test(x.state), 10000);
  } finally { ls.srv.close(); await w.close(); }
});

test('install: login item for Antigravity desktop, migration of antigravity-discord-presence, clean uninstall', { timeout: 60000, skip: !posix && 'posix paths' }, async () => {
  const w = await world({ discord: false });
  const env = { ...w.env, AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json'), XDG_CONFIG_HOME: path.join(w.base, '.config'), XDG_DATA_HOME: path.join(w.base, '.local', 'share'), AIP_PROC_PLATFORM: 'linux' };
  try {
    const app = path.join(w.base, 'opt', 'Antigravity', 'antigravity');
    fs.mkdirSync(path.dirname(app), { recursive: true }); fs.writeFileSync(app, '');
    env.AIP_AGY_DESKTOP_APP = app; // the installed app, not the data folder, means "desktop installed"
    const agdp = path.join(w.base, '.local', 'share', 'antigravity-discord-presence');
    env.AGDP_DATA_DIR = agdp; // its real location differs per OS
    fs.mkdirSync(agdp, { recursive: true });
    fs.writeFileSync(path.join(agdp, 'config.json'), JSON.stringify({ applicationId: '444444444444444444', language: 'pl' }));
    fs.mkdirSync(path.join(w.base, '.config', 'autostart'), { recursive: true });
    fs.writeFileSync(path.join(w.base, '.config', 'autostart', 'antigravity-discord-presence.desktop'), '[Desktop Entry]\n');
    const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'ai-presence.js'), ...a], { env, encoding: 'utf8', timeout: 30000 });
    let r = cli('install');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONFLICT: antigravity-discord-presence is installed/);
    assert.match(r.stdout, /login item of another presence found: .*antigravity-discord-presence\.desktop/);
    const item = path.join(w.base, '.config', 'autostart', 'ai-presence.desktop');
    assert.ok(fs.existsSync(item), 'login item created because Antigravity desktop is installed');
    assert.match(fs.readFileSync(item, 'utf8'), /daemon\.js" --resident/);
    r = cli('install', '--migrate');
    assert.match(r.stdout, /legacy: antigravity-discord-presence: set "enabled": false/);
    const legacyCfg = JSON.parse(fs.readFileSync(path.join(agdp, 'config.json'), 'utf8'));
    assert.deepEqual(legacyCfg, { applicationId: '444444444444444444', language: 'pl', enabled: false }, 'only "enabled" changed');
    r = cli('uninstall');
    assert.equal(r.status, 0);
    assert.ok(!fs.existsSync(item), 'login item removed');
  } finally { await w.close(); }
});
