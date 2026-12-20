'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmp, claudeLine } = require('./helpers');

const { normalize } = require('../src/schema');
const { categorize } = require('../src/adapters/categorize');
const claude = require('../src/adapters/claude');
const codex = require('../src/adapters/codex');
const agy = require('../src/adapters/antigravity');
const { Registry, select } = require('../src/registry');
const presence = require('../src/presence');
const { ClaudeUsage } = require('../src/usage/claude');
const { CodexUsage } = require('../src/usage/codex');
const { AntigravityUsage } = require('../src/usage/antigravity');
const proc = require('../src/proc');
const { encode } = require('../src/discord-ipc');
const { DEFAULT_CONFIG, DEFAULT_APPS, applicationFor, formatTokens, formatCost } = require('../src/common');

const cfg = { ...DEFAULT_CONFIG, assetBaseUrl: 'none', idleAfterMinutes: 0 };
const ev = (o) => normalize({ tool: 'claude', sessionId: 's1', at: 1000, ...o });

test('schema: rejects bad input and strips anything that is not metadata', () => {
  assert.equal(normalize({ tool: 'claude', sessionId: 'x', type: 'nope', at: 1 }), null);
  assert.equal(normalize({ tool: 'claude', sessionId: '../../etc', type: 'prompt', at: 1 }), null);
  const e = normalize({ tool: 'claude', sessionId: 'abc', type: 'prompt', at: 5, prompt: 'secret', cwd: 'relative/path', tool_input: { command: 'rm -rf' } });
  assert.deepEqual(Object.keys(e).sort(), ['at', 'sessionId', 'tool', 'type', 'v']);
  assert.equal(normalize({ tool: 'claude', sessionId: 'a', type: 'tool', at: 1, activity: 'weird' }).activity, 'tool');
});

test('categorize: maps tool names of all agents to coarse categories', () => {
  assert.equal(categorize('Edit'), 'edit');
  assert.equal(categorize('apply_patch'), 'edit');
  assert.equal(categorize('replace_file_content'), 'edit');
  assert.equal(categorize('Bash'), 'run');
  assert.equal(categorize('exec_command'), 'run');
  assert.equal(categorize('run_command'), 'run');
  assert.equal(categorize('Read'), 'read');
  assert.equal(categorize('view_file'), 'read');
  assert.equal(categorize('Grep'), 'search');
  assert.equal(categorize('WebFetch'), 'web');
  assert.equal(categorize('Task'), 'agent');
  assert.equal(categorize('mcp__github__create_issue'), 'mcp');
  assert.equal(categorize('call_mcp_tool'), 'mcp');
  assert.equal(categorize('SomethingNew'), 'tool');
});

test('claude adapter: maps hook payloads', () => {
  assert.equal(claude.parse('SessionStart', { hook_event_name: 'SessionStart', session_id: 'a', source: 'resume' }).source, 'resume');
  assert.equal(claude.parse('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'a', prompt: 'hi' }).type, 'prompt');
  assert.equal(claude.parse('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'a', prompt: 'hi' }).prompt, undefined);
  assert.equal(claude.parse('PreToolUse', { hook_event_name: 'PreToolUse', session_id: 'a', tool_name: 'Edit', tool_input: { file_path: '/x' } }).activity, 'edit');
  assert.equal(claude.parse('Notification', { hook_event_name: 'Notification', session_id: 'a', notification_type: 'permission_prompt' }).type, 'approval');
  assert.equal(claude.parse('Notification', { hook_event_name: 'Notification', session_id: 'a', notification_type: 'idle_prompt' }), null);
  assert.equal(claude.parse('CwdChanged', { hook_event_name: 'CwdChanged', session_id: 'a', cwd: '/a', new_cwd: '/b' }).cwd, '/b');
  assert.equal(claude.hookOutput('SessionStart'), '');
});

test('codex adapter: maps hook payloads', () => {
  const p = codex.parse('PreToolUse', { hook_event_name: 'PreToolUse', session_id: 'c', turn_id: 't', tool_name: 'exec_command' });
  assert.equal(p.activity, 'run'); assert.equal(p.turn, 't');
  assert.equal(codex.parse('PermissionRequest', { hook_event_name: 'PermissionRequest', session_id: 'c' }).type, 'approval');
  assert.equal(codex.parse('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'c', model: 'gpt-6.2-sol' }).model, 'gpt-6.2-sol');
});

test('antigravity adapter: event from argv, camelCase payload, prompt vs follow-up model call', () => {
  const dir = tmp(); const t = path.join(dir, 'transcript.jsonl');
  const base = { conversationId: 'conv-1', workspacePaths: ['/w/docs'], transcriptPath: t, modelName: 'gemini-3-pro' };
  fs.writeFileSync(t, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'x' }) + '\n');
  const pre = agy.parse('PreInvocation', { ...base, invocationNum: 1 });
  assert.equal(pre.type, 'prompt'); assert.equal(pre.sessionId, 'conv-1'); assert.equal(pre.cwd, '/w/docs'); assert.equal(pre.model, 'gemini-3-pro');
  fs.appendFileSync(t, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'write_to_file', args: {} }] }) + '\n');
  assert.equal(agy.parse('PreInvocation', { ...base, invocationNum: 2 }).type, 'thinking');
  const post = agy.parse('PostInvocation', { ...base, invocationNum: 2 });
  assert.equal(post.type, 'tool'); assert.equal(post.activity, 'edit');
  assert.equal(agy.parse('PostToolUse', { ...base, toolCall: { name: 'run_command', args: { CommandLine: 'ls' } }, stepIdx: 3 }).type, 'tool_done');
  assert.equal(agy.parse('Stop', { ...base, terminationReason: 'x' }).type, 'turn_end');
  assert.equal(agy.hookOutput('Stop'), '{}');
  assert.ok(!agy.EVENTS.includes('PreToolUse'), 'PreToolUse must never be registered (it would auto-approve tools)');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('registry: state machine, late async events and turn ids', () => {
  const r = new Registry();
  r.apply(ev({ type: 'session_start', at: 1000 }));
  r.apply(ev({ type: 'prompt', at: 2000, turn: 'p1' }));
  r.apply(ev({ type: 'tool', at: 2100, activity: 'edit', turn: 'p1' }));
  let s = r.get('claude:s1');
  assert.equal(s.state, 'working'); assert.equal(s.activity, 'edit');
  r.apply(ev({ type: 'turn_end', at: 3000, turn: 'p1' }));
  r.apply(ev({ type: 'tool', at: 2900, activity: 'run', turn: 'p1' })); // late async PreToolUse
  assert.equal(r.get('claude:s1').state, 'waiting');
  r.apply(ev({ type: 'tool', at: 3100, activity: 'run', turn: 'p0' })); // other turn
  assert.equal(r.get('claude:s1').state, 'waiting');
  r.apply(ev({ type: 'prompt', at: 4000, turn: 'p2' }));
  r.apply(ev({ type: 'approval', at: 4100, turn: 'p2' }));
  assert.equal(r.get('claude:s1').state, 'approval');
  r.apply(ev({ type: 'tool_done', at: 6000, turn: 'p2' }));
  s = r.get('claude:s1');
  assert.equal(s.state, 'working');
  assert.equal(s.lastInteraction, 6000, 'answering an approval is a user interaction');
  r.apply(ev({ type: 'session_end', at: 7000 }));
  assert.equal(r.get('claude:s1'), null);
});

test('registry: /clear keeps the timer of the same process; resume in a new process restarts it', () => {
  const r = new Registry();
  const owner = { pid: 10, start: 500 };
  r.apply(ev({ type: 'session_start', at: 1000, owner }));
  r.apply(ev({ type: 'session_end', at: 5000, owner }));
  r.apply(normalize({ tool: 'claude', sessionId: 's2', type: 'session_start', at: 5010, source: 'clear', owner }));
  assert.equal(r.get('claude:s2').start, 1000);
  r.apply(normalize({ tool: 'claude', sessionId: 's2', type: 'session_start', at: 9000, source: 'resume', owner: { pid: 11, start: 8000 } }));
  assert.equal(r.get('claude:s2').start, 9000);
  assert.equal(r.get('claude:s2').owner.pid, 11);
});

test('registry: session_end from another process does not end a resumed session', () => {
  const r = new Registry();
  r.apply(ev({ type: 'session_start', at: 1000, owner: { pid: 20, start: 900 } }));
  r.apply(ev({ type: 'session_end', at: 2000, owner: { pid: 19, start: 100 } }));
  assert.ok(r.get('claude:s1'));
});

test('registry: prune drops dead owners and stale ownerless sessions', () => {
  const r = new Registry();
  r.apply(ev({ type: 'session_start', at: 1000, owner: { pid: 1, start: 1 } }));
  r.apply(normalize({ tool: 'codex', sessionId: 'x', type: 'prompt', at: 1000 }));
  r.apply(normalize({ tool: 'codex', sessionId: 'y', type: 'prompt', at: 1000, owner: { pid: 2, start: 2 } }));
  const removed = r.prune({ alive: o => o.pid !== 1 && null, now: 1000 + 5 * 3600e3, staleMs: 4 * 3600e3 });
  assert.deepEqual(removed.sort(), ['claude:s1', 'codex:x']);
  assert.ok(r.get('codex:y'), 'unverifiable owner (null) is kept');
});

function sess(key, o = {}) {
  const [tool, sessionId] = key.split(':');
  return { key, tool, sessionId, opened: 0, start: 0, lastInteraction: 0, lastPrompt: 0, lastEvent: 0, state: 'waiting', ...o };
}

test('select: pinned > interaction > prompt > fallback, with stability', () => {
  const a = sess('claude:a', { lastInteraction: 100, lastPrompt: 100, lastEvent: 500 });
  const b = sess('codex:b', { lastInteraction: 200, lastPrompt: 200, lastEvent: 210 });
  const c = sess('antigravity:c', { lastInteraction: 50, lastEvent: 900 }); // busiest, but no recent interaction
  assert.equal(select([a, b, c]).session.key, 'codex:b');
  assert.equal(select([a, b, c], { currentKey: 'claude:a' }).session.key, 'codex:b');
  assert.equal(select([a, b, c], { pin: { key: 'claude:a' } }).session.key, 'claude:a');
  assert.equal(select([a, b, c], { pin: { tool: 'antigravity' } }).session.key, 'antigravity:c');
  const gone = select([a, b, c], { pin: { key: 'claude:zzz' } });
  assert.equal(gone.session.key, 'codex:b'); assert.equal(gone.pinValid, false);
  const t1 = sess('claude:t1', { lastInteraction: 300 }); const t2 = sess('codex:t2', { lastInteraction: 300 });
  assert.equal(select([t1, t2], { currentKey: 'codex:t2' }).session.key, 'codex:t2', 'a tie keeps the current session');
  const n1 = sess('claude:n1', { lastEvent: 10 }); const n2 = sess('codex:n2', { lastEvent: 20 });
  assert.equal(select([n1, n2]).session.key, 'codex:n2');
  assert.equal(select([n1, n2], { currentKey: 'claude:n1' }).session.key, 'claude:n1', 'agent activity alone never steals the card');
  assert.equal(select([]).session, null);
});

test('presence: card content, privacy, aliases, hidden projects', () => {
  const dir = tmp(); const proj = path.join(dir, 'secret-client'); fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  const sub = path.join(proj, 'src', 'deep'); fs.mkdirSync(sub, { recursive: true });
  const s = sess('claude:a', { cwd: sub, state: 'working', activity: 'edit', start: 1700000000123, model: 'claude-opus-5-5' });
  const usage = { available: true, tokens: 125400, cost: 2.314, priced: true, model: 'claude-opus-5-5', effort: 'xhigh' };
  const { activity } = presence.build(s, usage, { ...cfg, assetBaseUrl: 'https://x.test/a' });
  assert.equal(activity.details, 'Claude Code · secret-client');
  assert.equal(activity.state, 'Editing files · 125k tokens · ~$2.31');
  assert.equal(activity.timestamps.start, 1700000000000);
  assert.equal(activity.assets.large_text, 'Claude Code · Opus 5.5 · xhigh effort');
  // the URL carries a hash of the shipped image, so Discord's cache never shows an outdated one
  const rev = f => require('crypto').createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'assets', f))).digest('hex').slice(0, 8);
  assert.equal(activity.assets.large_image, `https://x.test/a/claude.png?v=${rev('claude.png')}`);
  assert.equal(activity.assets.small_image, `https://x.test/a/state-working.png?v=${rev('state-working.png')}`);
  assert.notEqual(rev('claude.png'), rev('state-working.png'));
  // an own image URL is used exactly as given
  assert.equal(presence.build(s, usage, { ...cfg, assetBaseUrl: 'https://x.test/a', images: { claude: 'https://me.test/x.png' } }).activity.assets.large_image, 'https://me.test/x.png');
  assert.ok(!JSON.stringify(activity).includes(dir), 'no local path is ever published');
  assert.equal(presence.build(s, usage, { ...cfg, aliases: { 'secret-client': 'Client X' } }).activity.details, 'Claude Code · Client X');
  assert.equal(presence.build(s, usage, { ...cfg, hiddenProjects: ['secret-client'] }).activity.details, 'Using Claude Code');
  assert.equal(presence.build(s, { ...usage, priced: false }, cfg).activity.state, 'Editing files · 125k tokens · ~$2.31+');
  assert.equal(presence.build(sess('antigravity:z', { state: 'waiting' }), { available: false, tokens: 0 }, cfg).activity.state, 'Waiting for input');
  const idle = presence.build(sess('codex:i', { state: 'waiting', stateAt: 0, opened: 0 }), null, { ...cfg, idleAfterMinutes: 1 }, { now: 120000 });
  assert.equal(idle.state, 'idle');
  const desk = presence.build(sess('antigravity:d', { state: 'working', activity: 'edit', project: 'my-app' }), { available: true, tokens: 1234, cost: 0, priced: false, model: 'Gemini Test', plan: 'Pro', quota: { weekly: { used: 0.23 } } }, { ...cfg, assetBaseUrl: 'https://x.test' }).activity;
  assert.equal(desk.details, 'Antigravity · my-app');
  assert.equal(desk.state, 'Editing files · 1.2k tokens');
  assert.equal(desk.assets.large_text, 'Antigravity · Gemini Test · Pro plan · weekly limit 23% used');
  assert.equal(presence.prettyModel('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(presence.prettyModel('gpt-5.3-codex'), 'GPT-5.3 Codex');
  assert.equal(presence.prettyModel('gemini-3-pro'), 'Gemini 3 Pro');
  assert.equal(presence.prettyModel('claude-sonnet-5-5-20261001'), 'Sonnet 5.5');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('format helpers', () => {
  assert.equal(formatTokens(999), '999'); assert.equal(formatTokens(1500), '1.5k'); assert.equal(formatTokens(125400), '125k');
  assert.equal(formatTokens(1234567), '1.23M'); assert.equal(formatCost(0.004), '<$0.01'); assert.equal(formatCost(0), null);
});

test('claude usage: dedupe by message.id, subagents, synthetic skipped, truncation resets', () => {
  const dir = tmp(); const t = path.join(dir, 'sess.jsonl');
  const u = (i, o) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 });
  fs.writeFileSync(t, claudeLine('m1', 'claude-opus-5-5', u(100, 50)) + claudeLine('m1', 'claude-opus-5-5', u(100, 50)) + claudeLine('m1', 'claude-opus-5-5', u(100, 80)) + claudeLine('syn', '<synthetic>', u(9999, 9999)) + '{broken json\n');
  const sa = path.join(dir, 'sess', 'subagents'); fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, 'agent-1.jsonl'), claudeLine('m2', 'claude-haiku-5-5', u(10, 5)));
  const r = new ClaudeUsage(t); r.poll();
  let tot = r.totals(0, 'no_cache_read');
  assert.equal(tot.tokens, 100 + 10 + 80 + 10 + 10 + 5);
  assert.equal(tot.messages, 2);
  assert.equal(r.totals(0, 'all').tokens, tot.tokens + 2000);
  assert.equal(r.totals(0, 'output').tokens, 85);
  assert.ok(tot.cost > 0 && tot.priced);
  fs.appendFileSync(t, claudeLine('m3', 'claude-opus-5-5', u(1, 1)).slice(0, 20)); // partial line
  r.poll(); assert.equal(r.totals().messages, 2);
  fs.writeFileSync(t, claudeLine('m9', 'some-unknown-model', u(7, 3))); // rewritten (shorter) file
  r.poll(); tot = r.totals();
  assert.equal(tot.messages, 2); // m9 + subagent m2
  assert.equal(tot.priced, false, 'unknown model → cost marked partial, never guessed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('codex usage: totals are differenced, repeated snapshots and response ids deduplicated', () => {
  const dir = tmp(); const t = path.join(dir, 'rollout-x.jsonl');
  const tc = (input, cached, output, ts = new Date().toISOString()) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 }, last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 } } } }) + '\n';
  fs.writeFileSync(t, JSON.stringify({ timestamp: new Date().toISOString(), type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'high', turn_id: 't1' } }) + '\n' + tc(1000, 200, 100) + tc(1000, 200, 100) + tc(2500, 1200, 300));
  const r = new CodexUsage(t); r.poll();
  const tot = r.totals();
  assert.equal(tot.input, 2500 - 1200); assert.equal(tot.cacheRead, 1200); assert.equal(tot.output, 300);
  assert.equal(tot.tokens, 1300 + 300); assert.equal(tot.model, 'gpt-6.2-sol'); assert.equal(tot.effort, 'high');
  assert.ok(tot.priced && tot.cost > 0);
  const rec = id => JSON.stringify({ timestamp: new Date().toISOString(), type: 'token_usage_record', payload: { response_id: id, usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } } }) + '\n';
  fs.appendFileSync(t, rec('r1') + rec('r1'));
  r.poll(); assert.equal(r.totals().tokens, 1600 + 15);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('antigravity usage: unavailable unless the transcript carries explicit counters', () => {
  const dir = tmp(); const t = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(t, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'a long prompt '.repeat(100) }) + '\n');
  const r = new AntigravityUsage(t); r.poll();
  assert.equal(r.totals().available, false, 'never estimated from text');
  fs.appendFileSync(t, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } }) + '\n');
  fs.appendFileSync(t, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } }) + '\n');
  r.poll(); const tot = r.totals();
  assert.equal(tot.available, true); assert.equal(tot.tokens, 120);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('proc: identity is pid + start time, so a recycled PID is not alive', { skip: process.platform !== 'linux' && 'linux /proc reader' }, () => {
  const me = proc.linuxRow(process.pid);
  assert.ok(me && me.start > 0);
  assert.equal(proc.isAlive({ pid: process.pid, start: me.start }), true);
  assert.equal(proc.isAlive({ pid: process.pid, start: me.start - 60000 }), false, 'same PID, different start = PID reuse');
  assert.equal(proc.isAlive({ pid: 2 ** 22 + 12345, start: 1 }), false);
  const chain = proc.ancestorsSync(process.pid);
  assert.equal(chain[0].pid, process.pid); assert.equal(chain[1].pid, process.ppid);
});

test('proc: ps output parser (macOS/BSD)', () => {
  const rows = proc.parsePs('  123     1 Mon Nov 23 10:00:00 2026 S+   /usr/local/bin/claude --resume\n  124   123 Mon Nov 23 10:00:05 2026 Z    [node] <defunct>\n');
  assert.equal(rows.get(123).comm, 'claude'); assert.equal(rows.get(124).zombie, true);
  assert.ok(claude.ownerMatch(rows.get(123)));
  assert.ok(codex.ownerMatch({ comm: 'codex-aarch64-apple-darwin', args: '' }));
  assert.ok(codex.ownerMatch({ comm: 'node', args: 'node /usr/lib/node_modules/@openai/codex/bin/codex.js' }));
  assert.ok(agy.ownerMatch({ comm: 'agy', args: 'agy' }));
  assert.ok(!claude.ownerMatch({ comm: 'node', args: 'node /home/u/.ai-presence/app/src/hook.js claude Stop' }));
});

test('discord-ipc: frame encoding', () => {
  const b = encode(1, { a: 1 });
  assert.equal(b.readUInt32LE(0), 1); assert.equal(b.readUInt32LE(4), 7); assert.equal(b.toString('utf8', 8), '{"a":1}');
});

test('install formats: idempotent, foreign hooks untouched, legacy detected and migrated', () => {
  const cmd = tool => ev => `'/usr/bin/node' '/h/.ai-presence/app/src/hook.js' ${tool} ${ev}`;
  // Claude
  const foreign = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node /h/.claude/discord-presence/hook.js' }] }] }, statusLine: { type: 'command', command: 'x' } };
  const ins = claude.install.inspect(foreign);
  assert.equal(ins.legacy.length, 1);
  const once = claude.install.applyHooks(foreign, cmd('claude'));
  const twice = claude.install.applyHooks(once, cmd('claude'));
  assert.deepEqual(twice, once, 'idempotent');
  assert.deepEqual(claude.install.inspect(once).ours.sort(), [...claude.EVENTS].sort());
  assert.ok(once.hooks.PreToolUse.find(g => g.hooks[0].async === true && g.matcher === '*'));
  assert.deepEqual(claude.install.removeHooks(once), foreign, 'uninstall restores the original');
  const migrated = claude.install.removeHooks(once, { legacy: true });
  assert.deepEqual(migrated, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] }, statusLine: { type: 'command', command: 'x' } });
  assert.throws(() => claude.install.applyHooks({ hooks: [] }, cmd('claude')), /unsupported/);
  // Codex
  const cf = { hooks: { Stop: [{ hooks: [{ type: 'command', command: "'/n' '/x/launch.cjs' hook", statusMessage: 'Codex Discord Presence' }] }, { hooks: [{ type: 'command', command: 'notify-send hi' }] }] } };
  assert.equal(codex.install.inspect(cf).legacy.length, 1);
  const c1 = codex.install.applyHooks(cf, cmd('codex'));
  assert.deepEqual(codex.install.applyHooks(c1, cmd('codex')), c1);
  assert.equal(c1.hooks.SessionStart[0].matcher, 'startup|resume|clear|fork');
  assert.deepEqual(codex.install.removeHooks(c1), cf);
  assert.deepEqual(codex.install.removeHooks(c1, { legacy: true }), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'notify-send hi' }] }] } });
  // Antigravity
  const af = { 'my-guard': { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: '/g/deny.sh', timeout: 30 }] }] } };
  const a1 = agy.install.applyHooks(af, ev => `/usr/bin/node /h/.ai-presence/app/src/hook.js antigravity ${ev}`);
  assert.deepEqual(agy.install.applyHooks(a1, ev => `/usr/bin/node /h/.ai-presence/app/src/hook.js antigravity ${ev}`), a1);
  assert.deepEqual(Object.keys(a1['ai-presence']).sort(), [...agy.EVENTS].sort());
  assert.ok(Array.isArray(a1['ai-presence'].PostToolUse[0].hooks), 'PostToolUse is grouped');
  assert.equal(a1['ai-presence'].Stop[0].type, 'command', 'other events are flat');
  assert.deepEqual(a1['my-guard'], af['my-guard']);
  assert.deepEqual(agy.install.removeHooks(a1), af);
});

test('applications: tools without their own app use the generic "AI Presence" app', () => {
  const cfg = { applications: {} };
  assert.equal(DEFAULT_APPS.generic, '1584253209558646827');
  for (const tool of ['antigravity', 'claude-chat', 'chatgpt', 'unknown-tool']) {
    assert.equal(applicationFor(cfg, tool), DEFAULT_APPS.generic, tool);
  }
  assert.equal(applicationFor(cfg, 'claude'), '1574164973779681400', 'Claude Code keeps its own app');
  assert.equal(applicationFor(cfg, 'codex'), '1574523878280007710', 'Codex keeps its own app');
  assert.equal(applicationFor({ applications: { antigravity: '999' } }, 'antigravity'), '999', 'set-app wins');
  assert.equal(applicationFor({ applications: { generic: '888' } }, 'chatgpt'), '888', 'own generic wins');
});
