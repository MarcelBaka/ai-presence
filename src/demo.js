'use strict';
// `ai-presence demo`: plays a scripted session across Claude Code, Codex and Antigravity through
// the real pipeline (hook → inbox → daemon → Discord IPC) in a throw-away data directory and
// prints every card Discord receives. Without --live a local fake Discord receives the cards;
// with --live they go to your real Discord client.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { FakeDiscord } = require('./fake-discord');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const HOOK = path.join(__dirname, 'hook.js');

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aip-demo-'));
  const env = {
    ...process.env,
    AIP_HOME_DIR: base,
    AIP_HOME: path.join(base, '.ai-presence'),
    AIP_TICK_MS: '300',
    AIP_SOCKET: process.platform === 'win32' ? `\\\\.\\pipe\\aip-demo-${process.pid}` : path.join(base, 'd.sock'),
  };
  fs.mkdirSync(env.AIP_HOME, { recursive: true });
  fs.writeFileSync(path.join(env.AIP_HOME, 'config.json'), JSON.stringify({ assetBaseUrl: 'none', idleAfterMinutes: 0 }));
  return { base, env };
}

function owner() {
  const p = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' });
  return p;
}

function hook(env, tool, event, payload, ownerPid) {
  return new Promise(resolve => {
    const c = spawn(process.execPath, [HOOK, tool, event], { env: { ...env, AIP_OWNER_PID: String(ownerPid) }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; c.stdout.on('data', d => { out += d; });
    c.on('close', () => resolve(out));
    c.stdin.end(JSON.stringify(payload));
  });
}

function project(base, name) {
  const dir = path.join(base, 'projects', name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

function appendClaudeUsage(file, id, model, input, output) {
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n');
}

function appendCodexUsage(file, total) {
  fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total.input, cached_input_tokens: 0, output_tokens: total.output, reasoning_output_tokens: 0 }, last_token_usage: { input_tokens: total.input, cached_input_tokens: 0, output_tokens: total.output, reasoning_output_tokens: 0 } } } }) + '\n');
}

async function run({ live = false, quiet = false, stepMs = 1500 } = {}) {
  const { base, env } = sandbox();
  const print = (...a) => { if (!quiet) console.log(...a); };
  let fake = null;
  if (!live) {
    const sock = process.platform === 'win32' ? `\\\\.\\pipe\\aip-demo-discord-${process.pid}` : path.join(base, 'discord-ipc-0');
    fake = await new FakeDiscord(sock).start();
    env.AIP_DISCORD_IPC = sock;
    env.AIP_MIN_PUBLISH_MS = '0';
  }
  const cards = [];
  const show = label => new Promise(resolve => setTimeout(() => {
    const st = JSON.parse(fs.readFileSync(path.join(env.AIP_HOME, 'state', 'status.json'), 'utf8'));
    const a = st.activity;
    const card = a ? [a.details, a.state, a.assets && a.assets.large_text].filter(Boolean).join('  |  ') : '(card cleared)';
    cards.push({ label, card, selected: st.selected, reason: st.reason });
    print(`\n▶ ${label}\n  Discord card: ${card}\n  selected: ${st.selected || '-'} (${st.reason || '-'})`);
    resolve();
  }, stepMs));

  const owners = { claude: owner(), codex: owner(), agy: owner() };
  const web = project(base, 'webshop'); const api = project(base, 'api-server'); const docs = project(base, 'docs-site');
  const ct = path.join(base, 'claude-transcript.jsonl'); fs.writeFileSync(ct, '');
  const xt = path.join(base, 'rollout-demo.jsonl'); fs.writeFileSync(xt, '');
  const at = path.join(base, 'agy-transcript.jsonl'); fs.writeFileSync(at, '');
  try {
    print(live ? 'Publishing to your real Discord client…' : 'Using a local fake Discord (run with --live to use your real one).');
    await hook(env, 'claude', 'SessionStart', { session_id: 'demo-claude', cwd: web, transcript_path: ct, source: 'startup', hook_event_name: 'SessionStart' }, owners.claude.pid);
    await hook(env, 'claude', 'UserPromptSubmit', { session_id: 'demo-claude', cwd: web, transcript_path: ct, hook_event_name: 'UserPromptSubmit' }, owners.claude.pid);
    await hook(env, 'claude', 'PreToolUse', { session_id: 'demo-claude', cwd: web, transcript_path: ct, tool_name: 'Edit', hook_event_name: 'PreToolUse' }, owners.claude.pid);
    appendClaudeUsage(ct, 'msg_1', 'claude-opus-5-5', 12000, 3400);
    appendClaudeUsage(ct, 'msg_1', 'claude-opus-5-5', 12000, 3400); // duplicate line of the same response
    await show('Claude Code starts editing files in "webshop"');

    await hook(env, 'codex', 'SessionStart', { session_id: 'demo-codex', cwd: api, transcript_path: xt, source: 'startup', hook_event_name: 'SessionStart', model: 'gpt-6.2-sol' }, owners.codex.pid);
    await hook(env, 'codex', 'UserPromptSubmit', { session_id: 'demo-codex', turn_id: 't1', cwd: api, transcript_path: xt, hook_event_name: 'UserPromptSubmit', model: 'gpt-6.2-sol' }, owners.codex.pid);
    await hook(env, 'codex', 'PreToolUse', { session_id: 'demo-codex', turn_id: 't1', cwd: api, tool_name: 'exec_command', hook_event_name: 'PreToolUse' }, owners.codex.pid);
    appendCodexUsage(xt, { input: 8000, output: 900 });
    await show('You prompt Codex in "api-server" → the card follows you');

    await hook(env, 'claude', 'PreToolUse', { session_id: 'demo-claude', cwd: web, tool_name: 'Bash', hook_event_name: 'PreToolUse' }, owners.claude.pid);
    await show('Claude keeps working in the background → the card stays on Codex');

    fs.appendFileSync(at, JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: '<USER_REQUEST>…</USER_REQUEST>' }) + '\n');
    await hook(env, 'antigravity', 'SessionStart', { conversationId: 'demo-agy', workspacePaths: [docs], transcriptPath: at, modelName: 'gemini-3-pro' }, owners.agy.pid);
    const out = await hook(env, 'antigravity', 'PreInvocation', { conversationId: 'demo-agy', workspacePaths: [docs], transcriptPath: at, modelName: 'gemini-3-pro', invocationNum: 1 }, owners.agy.pid);
    if (out.trim() !== '{}') throw new Error(`Antigravity hook printed ${JSON.stringify(out)} instead of {}`);
    await show('You prompt Antigravity in "docs-site" (no token data from agy → none shown)');

    await hook(env, 'codex', 'Stop', { session_id: 'demo-codex', turn_id: 't1', hook_event_name: 'Stop' }, owners.codex.pid);
    fs.writeFileSync(path.join(env.AIP_HOME, 'state', 'pin.json'), JSON.stringify({ tool: 'claude' }));
    await hook(env, 'claude', 'Stop', { session_id: 'demo-claude', hook_event_name: 'Stop' }, owners.claude.pid);
    await show('ai-presence pin claude → Claude is shown whatever you do');

    fs.rmSync(path.join(env.AIP_HOME, 'state', 'pin.json'), { force: true });
    owners.agy.kill();
    await show('Unpinned and the Antigravity terminal was closed (crash) → falls back');

    owners.claude.kill(); owners.codex.kill();
    await show('All agents closed → the card is cleared');
  } finally {
    for (const o of Object.values(owners)) try { o.kill(); } catch {}
    try { await require('./singleton').request(env.AIP_SOCKET, 'stop', 1500); } catch {}
    await sleep(400);
    if (fake) await fake.stop();
    try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  }
  return { cards, frames: fake ? fake.frames : [] };
}

module.exports = { run };
