'use strict';
// Chat apps (Claude / ChatGPT desktop) detected by the foreground window.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { world, ROOT } = require('./helpers');
const { ChatApps, appOf, DESKTOP_CODE } = require('../src/sources/chat-apps');
const presence = require('../src/presence');
const { Registry } = require('../src/registry');
const { DEFAULT_CONFIG } = require('../src/common');

const posix = process.platform !== 'win32';
const CLI = path.join(ROOT, 'bin', 'ai-presence.js');

test('chat apps: which foreground app is which (paths seen on real installs)', () => {
  assert.equal(appOf({ name: 'claude', path: 'C:\\Program Files\\WindowsApps\\Claude_7.37095.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe' }), 'claude-chat');
  assert.equal(appOf({ name: 'claude', path: 'C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\app-0.9.3\\claude.exe' }), 'claude-chat');
  assert.equal(appOf({ name: 'ChatGPT', path: 'C:\\Program Files\\WindowsApps\\OpenAI.ChatGPT-Desktop_1.2025.1.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe' }), 'chatgpt');
  assert.equal(appOf({ name: 'com.openai.chat', path: 'com.openai.chat' }), 'chatgpt');
  assert.equal(appOf({ name: 'com.anthropic.claudefordesktop', path: 'com.anthropic.claudefordesktop' }), 'claude-chat');
  // not chat: the Claude Code binary bundled with the desktop app, the CLI in a terminal, Codex desktop
  assert.equal(appOf({ name: 'claude', path: 'C:\\Users\\a\\AppData\\Local\\Claude-Data\\x\\claude-code\\2.1.331\\8ceec14ae60c\\claude.exe' }), null);
  assert.equal(appOf({ name: 'WindowsTerminal', path: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\WindowsTerminal.exe' }), null);
  assert.equal(appOf({ name: 'Codex', path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0\\app\\Codex.exe' }), null);
  assert.equal(appOf(null), null);
  assert.ok(DESKTOP_CODE.test('C:\\Users\\a\\AppData\\Local\\Claude-Data\\x\\claude-code\\2.1.331\\8ceec14ae60c\\claude.exe --output-format stream-json'));
  assert.ok(!DESKTOP_CODE.test('node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'));
});

test('chat apps: focus → Chatting, background → turn_end, idle → session end; Claude Code keeps Claude desktop', async () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'aip-chat-'));
  const front = path.join(dir, 'front.json');
  const prev = process.env.AIP_CHAT_FRONT_FILE; process.env.AIP_CHAT_FRONT_FILE = front;
  const setFront = (name, p) => fs.writeFileSync(front, JSON.stringify({ name, path: p }));
  try {
    const c = new ChatApps();
    const reg = new Registry();
    let now = 1_000_000;
    const step = async (opts = {}) => { const evs = await c.poll({ live: reg.live(), now, idleMs: 60000, ...opts }); evs.forEach(e => reg.apply({ ...e })); return evs.map(e => `${e.tool}:${e.type}`); };

    setFront('ChatGPT', 'C:\\x\\ChatGPT.exe');
    assert.deepEqual(await step(), ['chatgpt:session_start', 'chatgpt:tool']);
    let s = reg.get('chatgpt:desktop');
    assert.equal(s.state, 'working'); assert.equal(s.activity, 'chat'); assert.equal(s.lastInteraction, now);
    now += 2000; assert.deepEqual(await step(), [], 'still in front: nothing new, timer and interaction unchanged');

    now += 2000; setFront('Code', 'C:\\x\\Code.exe');
    assert.deepEqual(await step(), ['chatgpt:turn_end']);
    assert.equal(reg.get('chatgpt:desktop').state, 'waiting');
    now += 30000; assert.deepEqual(await step(), []);
    now += 2000; setFront('ChatGPT', 'C:\\x\\ChatGPT.exe');
    assert.deepEqual(await step(), ['chatgpt:focus', 'chatgpt:tool'], 'back in front = an interaction, same session');
    assert.equal(reg.get('chatgpt:desktop').start, 1_000_000, 'timer kept');

    now += 2000; setFront('Code', 'C:\\x\\Code.exe'); await step();
    now += 61000; assert.deepEqual(await step(), ['chatgpt:session_end']);
    assert.equal(reg.get('chatgpt:desktop'), null);

    // Claude desktop while Claude Code was used there recently → not chat
    setFront('claude', 'C:\\Program Files\\WindowsApps\\Claude_7\\app\\Claude.exe');
    now += 1000; assert.deepEqual(await step({ claudeCodeActive: () => true }), []);
    now += 1000; assert.deepEqual(await step({ claudeCodeActive: () => false }), ['claude-chat:session_start', 'claude-chat:tool']);
  } finally {
    if (prev === undefined) delete process.env.AIP_CHAT_FRONT_FILE; else process.env.AIP_CHAT_FRONT_FILE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chat apps: card text and image', () => {
  const cfg = { ...DEFAULT_CONFIG, idleAfterMinutes: 15 };
  const s = { key: 'chatgpt:desktop', tool: 'chatgpt', sessionId: 'desktop', state: 'working', activity: 'chat', start: 1_000_000, stateAt: 0, opened: 0, cwd: null };
  let b = presence.build(s, null, cfg, { now: 1_000_000 });
  assert.equal(b.activity.details, 'Using ChatGPT');
  assert.equal(b.activity.state, 'Chatting');
  assert.match(b.activity.assets.large_image, /\/chatgpt\.png\?v=[0-9a-f]{8}$/);
  b = presence.build({ ...s, state: 'waiting' }, null, cfg, { now: 1_000_000 });
  assert.equal(b.activity.state, 'In the background');
  b = presence.build({ ...s, tool: 'claude-chat', key: 'claude-chat:desktop' }, null, cfg, { now: 1_000_000 });
  assert.equal(b.activity.details, 'Using Claude');
  assert.match(b.activity.assets.large_image, /\/claude-chat\.png\?v=[0-9a-f]{8}$/);
  for (const f of ['claude.png', 'claude-chat.png', 'chatgpt.png']) assert.ok(fs.existsSync(path.join(ROOT, 'assets', f)), f);
});

test('chat apps end to end: ChatGPT in front takes the card, a Claude Code prompt takes it back, then it ends', { timeout: 30000, skip: !posix && 'unix-socket based fake Discord' }, async () => {
  const w = await world({ config: { chatApps: true, chatIdleMinutes: 0.05 } });
  const front = path.join(w.base, 'front.json');
  w.env.AIP_CHAT_FRONT_FILE = front;
  try {
    const o = w.owner(); const p = w.project('shop');
    await w.hook('claude', 'SessionStart', { hook_event_name: 'SessionStart', session_id: 'c1', cwd: p, source: 'startup' }, o.pid);
    await w.fake.waitFor(x => x && x.details === 'Claude Code · shop');
    fs.writeFileSync(front, JSON.stringify({ name: 'ChatGPT', path: '/Applications/ChatGPT.app/ChatGPT.exe' }));
    const a = await w.fake.waitFor(x => x && x.details === 'Using ChatGPT', 10000);
    assert.equal(a.state, 'Chatting');
    fs.writeFileSync(front, JSON.stringify({ name: 'Terminal', path: '/x/Terminal' }));
    await w.hook('claude', 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'c1', cwd: p }, o.pid);
    await w.fake.waitFor(x => x && x.details === 'Claude Code · shop', 10000);
    await w.until(s => !s.sessions.some(x => x.tool === 'chatgpt'), 15000, 'chat session ends after chatIdleMinutes in the background');
  } finally { await w.close(); }
});

test('chat on/off: needs the login item, and removes it again when it added it', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  const env = { ...w.env, AIP_CHAT_FRONT_FILE: path.join(w.base, 'front.json'), AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json') };
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8', timeout: 30000 });
  const itemPath = () => { const prev = { ...process.env }; Object.assign(process.env, env); try { delete require.cache[require.resolve('../src/autostart')]; return require('../src/autostart').entry().file; } finally { process.env = prev; } };
  try {
    assert.equal(cli('install', '--no-autostart').status, 0);
    let r = cli('chat', 'on');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Chat apps on/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.AIP_HOME, 'config.json'), 'utf8')).chatApps, true);
    assert.ok(fs.existsSync(itemPath()), 'login item added');
    assert.match(cli('chat').stdout, /Chat apps: on/);
    r = cli('chat', 'off');
    assert.match(r.stdout, /Chat apps off\. Login item removed\./);
    assert.ok(!fs.existsSync(itemPath()));
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.AIP_HOME, 'config.json'), 'utf8')).chatApps, false);
    assert.match(cli('pin', 'chatgpt').stdout, /Pinned chatgpt/);
  } finally { await w.close(); }
});

test('chat on: install keeps the login item for chat, doctor does not tell you to remove it', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  const env = { ...w.env, AIP_CHAT_FRONT_FILE: path.join(w.base, 'front.json'), AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json') };
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8', timeout: 30000 });
  try {
    assert.equal(cli('install', '--no-autostart').status, 0);
    assert.equal(cli('chat', 'on').status, 0);
    let r = cli('install');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Login item: .* \(chat apps are on\)/);
    assert.doesNotMatch(r.stdout, /Antigravity desktop has no hooks/);
    let d = cli('doctor').stdout;
    assert.match(d, /OK +login item for chat apps/);
    assert.doesNotMatch(d, /autostart off/);
    // login item gone while chat is on → a FAIL that says how to fix it
    cli('autostart', 'off');
    d = cli('doctor').stdout;
    assert.match(d, /FAIL login item for chat apps[^\n]*\n\s+→ run: ai-presence chat on/);
    // the next install puts it back, because chat needs it
    assert.match(cli('install').stdout, /Login item: .* \(chat apps are on\)/);
    cli('chat', 'off');
    d = cli('doctor').stdout;
    assert.doesNotMatch(d, /login item for chat apps/);
  } finally { await w.close(); }
});

test('chat on: install starts the resident background process of the new version', { timeout: 30000, skip: !posix && 'unix-socket based test world' }, async () => {
  const w = await world({ discord: true });
  const env = { ...w.env, AIP_CHAT_FRONT_FILE: path.join(w.base, 'front.json'), AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json') };
  delete env.AIP_NO_RESIDENT;
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8', timeout: 30000 });
  try {
    fs.writeFileSync(path.join(env.AIP_HOME, 'config.json'), JSON.stringify({ assetBaseUrl: 'none', chatApps: true }));
    const r = cli('install');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /started the background process/);
    const st = await w.until(s => s.pid && s.resident === true, 8000, 'resident daemon runs after install');
    assert.equal(st.version, require('../package.json').version);
  } finally { await w.close(); }
});
