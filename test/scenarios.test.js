'use strict';
// End-to-end scenarios: real hook processes → inbox → real (detached) daemon → fake Discord IPC.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { world, sleep, claudeLine, HOOK } = require('./helpers');
const { FakeDiscord } = require('../src/fake-discord');

const posix = process.platform !== 'win32';
const opts = { timeout: 30000, skip: !posix && 'unix-socket based fake Discord' };

const C = (sid, cwd, t, extra = {}) => ({ session_id: sid, cwd, transcript_path: t, ...extra });

test('1. single Claude session: project, activity, real tokens, stable timer', opts, async () => {
  const w = await world();
  try {
    const o = w.owner(); const p = w.project('webshop');
    const t = path.join(w.base, 't.jsonl'); fs.writeFileSync(t, '');
    await w.hook('claude', 'SessionStart', C('s1', p, t, { hook_event_name: 'SessionStart', source: 'startup' }), o.pid);
    await w.hook('claude', 'UserPromptSubmit', C('s1', p, t, { hook_event_name: 'UserPromptSubmit', prompt: 'TOP-SECRET-PROMPT' }), o.pid);
    await w.hook('claude', 'PreToolUse', C('s1', p, t, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/very/secret/file.txt' } }), o.pid);
    const u = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    fs.appendFileSync(t, claudeLine('m1', 'claude-sonnet-5-5', u) + claudeLine('m1', 'claude-sonnet-5-5', u));
    const a = await w.fake.waitFor(x => x && /1\.5k tokens/.test(x.state));
    assert.equal(a.details, 'Claude Code · webshop');
    assert.match(a.state, /^Editing files · 1\.5k tokens · <\$0\.01$/);
    const start = a.timestamps.start;
    await w.hook('claude', 'Stop', C('s1', p, t, { hook_event_name: 'Stop' }), o.pid);
    const b = await w.fake.waitFor(x => x && x.state.startsWith('Waiting for input'));
    assert.equal(b.timestamps.start, start, 'timer never resets');
    const all = JSON.stringify(w.fake.frames);
    assert.ok(!all.includes('TOP-SECRET-PROMPT') && !all.includes('/very/secret') && !all.includes(w.base), 'privacy: no prompt, input or path reaches Discord');
    assert.deepEqual([...new Set(w.fake.handshakes)], ['111111111111111111']);
  } finally { await w.close(); }
});

test('2. switching tools follows the user; 3. background work never steals the card', opts, async () => {
  const w = await world();
  try {
    const oc = w.owner(); const ox = w.owner();
    const pc = w.project('frontend'); const px = w.project('backend');
    await w.hook('claude', 'SessionStart', C('c1', pc, null, { hook_event_name: 'SessionStart', source: 'startup' }), oc.pid);
    await w.hook('claude', 'UserPromptSubmit', C('c1', pc, null, { hook_event_name: 'UserPromptSubmit' }), oc.pid);
    await w.fake.waitFor(x => x && x.details === 'Claude Code · frontend');
    await w.hook('codex', 'SessionStart', { session_id: 'x1', cwd: px, hook_event_name: 'SessionStart', source: 'startup' }, ox.pid);
    await w.hook('codex', 'UserPromptSubmit', { session_id: 'x1', turn_id: 't1', cwd: px, hook_event_name: 'UserPromptSubmit' }, ox.pid);
    await w.fake.waitFor(x => x && x.details === 'Codex · backend');
    assert.equal(w.fake.handshakes[w.fake.handshakes.length - 1], '222222222222222222', 'the Discord application follows the tool');
    // Claude keeps working (tools) without a user prompt
    for (const tool of ['Bash', 'Edit', 'Read']) await w.hook('claude', 'PreToolUse', C('c1', pc, null, { hook_event_name: 'PreToolUse', tool_name: tool }), oc.pid);
    await sleep(600);
    assert.equal(w.status().selected, 'codex:x1');
    assert.equal(w.fake.last.details, 'Codex · backend');
    // the user answers Claude → it comes back
    await w.hook('claude', 'UserPromptSubmit', C('c1', pc, null, { hook_event_name: 'UserPromptSubmit' }), oc.pid);
    await w.fake.waitFor(x => x && x.details === 'Claude Code · frontend');
  } finally { await w.close(); }
});

test('4. pin wins; a pinned session that ends falls back and clears the pin', opts, async () => {
  const w = await world();
  try {
    const oa = w.owner(); const ob = w.owner();
    await w.hook('claude', 'SessionStart', C('a', w.project('alpha'), null, { hook_event_name: 'SessionStart', source: 'startup' }), oa.pid);
    await w.hook('codex', 'SessionStart', { session_id: 'b', cwd: w.project('beta'), hook_event_name: 'SessionStart', source: 'startup' }, ob.pid);
    await w.until(s => s.selected === 'codex:b', 5000, 'codex selected');
    fs.writeFileSync(path.join(w.env.AIP_HOME, 'state', 'pin.json'), JSON.stringify({ key: 'claude:a' }));
    await w.hook('codex', 'UserPromptSubmit', { session_id: 'b', cwd: w.project('beta'), hook_event_name: 'UserPromptSubmit' }, ob.pid);
    await w.until(s => s.selected === 'claude:a' && s.reason === 'pinned', 5000, 'pinned');
    await w.hook('claude', 'SessionEnd', C('a', null, null, { hook_event_name: 'SessionEnd', reason: 'exit' }), oa.pid);
    await w.until(s => s.selected === 'codex:b', 5000, 'fallback after pinned session ended');
    assert.ok(!fs.existsSync(path.join(w.env.AIP_HOME, 'state', 'pin.json')), 'stale pin removed');
  } finally { await w.close(); }
});

test('5. a crashed agent (no SessionEnd) is detected by process liveness and dropped', opts, async () => {
  const w = await world();
  try {
    const oa = w.owner(); const ob = w.owner();
    await w.hook('codex', 'SessionStart', { session_id: 'old', cwd: w.project('one'), hook_event_name: 'SessionStart', source: 'startup' }, oa.pid);
    await w.hook('antigravity', 'SessionStart', { conversationId: 'new', workspacePaths: [w.project('two')] }, ob.pid);
    await w.until(s => s.selected === 'antigravity:new', 5000, 'agy selected');
    ob.kill('SIGKILL');
    await w.until(s => s.selected === 'codex:old' && s.sessions.length === 1, 6000, 'fallback after crash');
    oa.kill('SIGKILL');
    await w.fake.waitFor(x => x === null, 6000);
    await w.until(s => s.sessions.length === 0 && s.selected === null, 5000, 'empty');
  } finally { await w.close(); }
});

test('6. Discord restart: reconnects and republishes the same card and timer', opts, async () => {
  const w = await world();
  try {
    const o = w.owner();
    await w.hook('claude', 'SessionStart', C('r', w.project('resilient'), null, { hook_event_name: 'SessionStart', source: 'startup' }), o.pid);
    const first = await w.fake.waitFor(x => x && x.details === 'Claude Code · resilient');
    await w.fake.stop();
    await sleep(500);
    const again = await new FakeDiscord(w.env.AIP_DISCORD_IPC).start();
    try {
      const a = await again.waitFor(x => x && x.details === 'Claude Code · resilient', 15000);
      assert.equal(a.timestamps.start, first.timestamps.start);
    } finally { await again.stop(); }
  } finally { await w.close(); }
});

test('7. Antigravity: official hooks, stdout exactly {}, no tokens invented', opts, async () => {
  const w = await world();
  try {
    const o = w.owner(); const p = w.project('docs');
    const t = path.join(w.base, 'agy.jsonl');
    fs.writeFileSync(t, JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: '<USER_REQUEST>write docs</USER_REQUEST>' }) + '\n');
    const base = { conversationId: 'g1', workspacePaths: [p], transcriptPath: t, modelName: 'gemini-3-pro' };
    for (const ev of ['SessionStart', 'PreInvocation']) {
      const r = await w.hook('antigravity', ev, { ...base, invocationNum: 1 }, o.pid);
      assert.equal(r.out, '{}'); assert.equal(r.code, 0);
    }
    // SessionStart may publish "Waiting for input" first (slower hooks on macOS); the prompt must follow
    let a = await w.fake.waitFor(x => x && x.details === 'Antigravity · docs' && x.state === 'Thinking');
    fs.appendFileSync(t, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: {} }] }) + '\n');
    assert.equal((await w.hook('antigravity', 'PostInvocation', { ...base, invocationNum: 1 }, o.pid)).out, '{}');
    a = await w.fake.waitFor(x => x && x.state === 'Running commands');
    assert.equal((await w.hook('antigravity', 'Stop', { ...base, terminationReason: 'done' }, o.pid)).out, '{}');
    a = await w.fake.waitFor(x => x && x.state === 'Waiting for input');
    assert.ok(!/tokens/.test(JSON.stringify(w.fake.activities)), 'Antigravity reports no usage → no token count shown');
    assert.equal(w.fake.handshakes[w.fake.handshakes.length - 1], '333333333333333333');
    // malformed stdin still answers {} and exits 0
    const bad = await w.hook('antigravity', 'PreInvocation', 'not json', o.pid);
    assert.equal(bad.out, '{}'); assert.equal(bad.code, 0);
  } finally { await w.close(); }
});

test('8. singleton: many hooks at once start exactly one daemon', opts, async () => {
  const w = await world();
  try {
    const o = w.owner();
    await Promise.all(Array.from({ length: 8 }, (_, i) => w.hook('codex', 'SessionStart', { session_id: `p${i}`, cwd: w.project('race'), hook_event_name: 'SessionStart', source: 'startup' }, o.pid)));
    await w.until(s => s.sessions.length === 8, 8000, 'all sessions registered');
    await sleep(800);
    const out = require('child_process').execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
    const daemons = out.split('\n').filter(l => l.includes(path.join('src', 'daemon.js')) && w.status().pid && l.trim().startsWith(String(w.status().pid)));
    assert.equal(daemons.length, 1);
    const all = out.split('\n').filter(l => l.includes('src/daemon.js'));
    const ours = all.filter(l => { const pid = Number(l.trim().split(' ')[0]); try { return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').includes(w.env.AIP_SOCKET); } catch { return false; } });
    if (process.platform === 'linux') assert.equal(ours.length, 1, 'exactly one daemon for this data dir');
  } finally { await w.close(); }
});

test('9. a late async PreToolUse after Stop does not bring back "working"', opts, async () => {
  const w = await world();
  try {
    const o = w.owner(); const p = w.project('late');
    await w.hook('claude', 'UserPromptSubmit', C('l', p, null, { hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' }), o.pid);
    await w.hook('claude', 'Stop', C('l', p, null, { hook_event_name: 'Stop', prompt_id: 'p1' }), o.pid);
    // event written with an earlier timestamp (the hook started before Stop but finished after)
    const inbox = path.join(w.env.AIP_HOME, 'state', 'inbox');
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, '00000000000001-late.json'), JSON.stringify({ v: 1, tool: 'claude', sessionId: 'l', type: 'tool', activity: 'run', at: Date.now() - 5000, turn: 'p1' }));
    await w.until(s => s.sessions[0] && s.sessions[0].state === 'waiting', 4000, 'waiting');
    await sleep(500);
    assert.equal(w.status().sessions[0].state, 'waiting');
  } finally { await w.close(); }
});

test('10. PID reuse: a session whose PID now belongs to another process is dropped', { ...opts, skip: process.platform !== 'linux' && 'needs /proc' }, async () => {
  const w = await world();
  try {
    const o = w.owner();
    await w.hook('codex', 'SessionStart', { session_id: 'reuse', cwd: w.project('reuse'), hook_event_name: 'SessionStart', source: 'startup' }, o.pid);
    await w.until(s => s.sessions.length === 1, 5000, 'registered');
    // forge the stored owner start time = a different process holding the same PID
    const status = w.status();
    assert.equal(status.sessions[0].ownerPid, o.pid);
    const reg = path.join(w.env.AIP_HOME, 'state', 'registry.json');
    await require('../src/singleton').request(w.env.AIP_SOCKET, 'stop', 1000);
    await sleep(400);
    const rows = JSON.parse(fs.readFileSync(reg, 'utf8'));
    rows[0].owner.start -= 3600e3;
    fs.writeFileSync(reg, JSON.stringify(rows));
    spawn(process.execPath, [path.join(__dirname, '..', 'src', 'daemon.js')], { env: w.env, detached: true, stdio: 'ignore' }).unref();
    await w.until(s => s.updatedAt > Date.now() - 1000 && s.sessions.length === 0, 6000, 'dropped as dead');
  } finally { await w.close(); }
});

test('11. pause hides the card, resume shows it again', opts, async () => {
  const w = await world();
  try {
    const o = w.owner();
    await w.hook('claude', 'SessionStart', C('pz', w.project('pausable'), null, { hook_event_name: 'SessionStart', source: 'startup' }), o.pid);
    await w.fake.waitFor(x => x && x.details === 'Claude Code · pausable');
    const cfgFile = path.join(w.env.AIP_HOME, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, pauseUntil: Date.now() + 60000 }));
    await w.fake.waitFor(x => x === null, 5000);
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, pauseUntil: 0 }));
    await w.fake.waitFor(x => x && x.details === 'Claude Code · pausable', 5000);
  } finally { await w.close(); }
});

test('12. hooks never break the agent: no daemon, no Discord, bad input → exit 0, silent', opts, async () => {
  const w = await world({ discord: false });
  try {
    for (const [tool, ev] of [['claude', 'SessionStart'], ['claude', 'UserPromptSubmit'], ['codex', 'PreToolUse']]) {
      const r = await w.hook(tool, ev, '{"broken"');
      assert.equal(r.code, 0); assert.equal(r.out, ''); assert.equal(r.err, '');
    }
    const t0 = Date.now();
    const r = await w.hook('claude', 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'q', cwd: w.project('q') }, w.owner().pid);
    assert.equal(r.code, 0); assert.equal(r.out, '');
    assert.ok(Date.now() - t0 < 3000, 'fast');
    await w.until(s => s.sessions.length === 1 && s.discord.connected === false, 5000, 'daemon tracks the session without Discord');
    const unknown = await new Promise(res => { const c = spawn(process.execPath, [HOOK, 'nope', 'X'], { stdio: ['pipe', 'pipe', 'pipe'] }); let o = ''; c.stdout.on('data', d => { o += d; }); c.on('close', code => res({ code, o })); c.stdin.end('{}'); });
    assert.equal(unknown.code, 0); assert.equal(unknown.o, '');
  } finally { await w.close(); }
});
