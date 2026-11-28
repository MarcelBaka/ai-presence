'use strict';
// Installer, end to end, in a throw-away home directory.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { world, sleep, ROOT } = require('./helpers');

const CLI = path.join(ROOT, 'bin', 'ai-presence.js');
const posix = process.platform !== 'win32';

function cli(env, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30000 });
}
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8'));

test('install → run installed hooks like each tool does → migrate legacy → uninstall', { timeout: 60000, skip: !posix && 'posix shell quoting' }, async () => {
  const w = await world();
  const env = { ...w.env, AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json') };
  try {
    // pre-existing user configuration, including a legacy presence
    fs.mkdirSync(path.join(w.base, '.claude', 'discord-presence'), { recursive: true });
    const marker = path.join(w.base, 'legacy-disabled');
    fs.writeFileSync(path.join(w.base, '.claude', 'discord-presence', 'cli.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, process.argv[2])`);
    const claudeOrig = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }], SessionStart: [{ hooks: [{ type: 'command', command: `node ${w.base}/.claude/discord-presence/hook.js` }] }] } };
    fs.writeFileSync(env.AIP_CLAUDE_SETTINGS, JSON.stringify(claudeOrig));
    fs.mkdirSync(w.env.CODEX_HOME, { recursive: true });
    const codexOrig = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'notify' }] }] } };
    fs.writeFileSync(path.join(w.env.CODEX_HOME, 'hooks.json'), JSON.stringify(codexOrig));
    // Antigravity config does not exist yet: it is created

    // 1. install without --migrate reports the conflict but does not touch the legacy hook
    let r = cli(env, 'install');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONFLICT: Claude Code: claude-code-discord-presence/);
    assert.match(r.stdout, /CONFLICT: claude-code-discord-presence is installed/);
    const claudeCfg = readJ(env.AIP_CLAUDE_SETTINGS);
    assert.equal(claudeCfg.model, 'opus');
    assert.ok(claudeCfg.hooks.SessionStart.some(g => g.hooks[0].command.includes('discord-presence/hook.js')), 'legacy kept without --migrate');
    assert.ok(fs.existsSync(path.join(env.AIP_HOME, 'app', 'src', 'hook.js')));
    const backups = fs.readdirSync(path.join(env.AIP_HOME, 'backups'));
    assert.equal(backups.filter(b => b.startsWith('claude-')).length, 1);
    assert.equal(backups.filter(b => b.startsWith('codex-')).length, 1);
    const agyCfg = readJ(env.AIP_AGY_HOOKS);
    assert.ok(agyCfg['ai-presence'].PreInvocation[0].command.endsWith('antigravity PreInvocation'));

    // 2. idempotent
    const snap = [env.AIP_CLAUDE_SETTINGS, path.join(w.env.CODEX_HOME, 'hooks.json'), env.AIP_AGY_HOOKS].map(f => fs.readFileSync(f, 'utf8'));
    r = cli(env, 'install');
    assert.equal(r.status, 0);
    assert.deepEqual([env.AIP_CLAUDE_SETTINGS, path.join(w.env.CODEX_HOME, 'hooks.json'), env.AIP_AGY_HOOKS].map(f => fs.readFileSync(f, 'utf8')), snap);
    assert.equal(fs.readdirSync(path.join(env.AIP_HOME, 'backups')).length, backups.length, 'no new backup when nothing changed');

    // 3. the installed commands work exactly as the tools run them
    const owner = w.owner();
    const runEnv = { ...env, AIP_OWNER_PID: String(owner.pid) };
    const proj = w.project('installed');
    const claudeCmd = readJ(env.AIP_CLAUDE_SETTINGS).hooks.UserPromptSubmit.find(g => g.hooks[0].command.includes('ai-presence')).hooks[0].command;
    let h = spawnSync('sh', ['-c', claudeCmd], { env: runEnv, input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'inst-c', cwd: proj }), encoding: 'utf8' });
    assert.equal(h.status, 0); assert.equal(h.stdout, '');
    const agyCmd = readJ(env.AIP_AGY_HOOKS)['ai-presence'].SessionStart[0].command.split(' '); // agy splits on spaces, no shell
    h = spawnSync(agyCmd[0], agyCmd.slice(1), { env: runEnv, input: JSON.stringify({ conversationId: 'inst-g', workspacePaths: [proj] }), encoding: 'utf8' });
    assert.equal(h.status, 0); assert.equal(h.stdout, '{}');
    const codexCmd = readJ(path.join(w.env.CODEX_HOME, 'hooks.json')).hooks.SessionStart.find(g => g.hooks[0].statusMessage === 'AI Presence').hooks[0].command;
    h = spawnSync('sh', ['-c', codexCmd], { env: runEnv, input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'inst-x', cwd: proj, source: 'startup' }), encoding: 'utf8' });
    assert.equal(h.status, 0);
    await w.until(s => s.sessions.length === 3, 8000, 'three tools registered through installed hooks');
    const st = w.status();
    assert.deepEqual(st.sessions.map(s => s.tool).sort(), ['antigravity', 'claude', 'codex']);
    await w.fake.waitFor(x => x && /installed/.test(x.details));

    // 4. doctor sees our hooks and the legacy conflict
    r = cli(env, 'doctor');
    assert.match(r.stdout, /OK +Claude Code: hooks registered/);
    assert.match(r.stdout, /FAIL Claude Code: conflicting claude-code-discord-presence/);

    // 5. migrate removes the legacy hook (backup first) and disables the legacy daemon
    r = cli(env, 'install', '--migrate');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /migrated: Claude Code: removed claude-code-discord-presence/);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'disable');
    const migrated = readJ(env.AIP_CLAUDE_SETTINGS);
    assert.ok(!JSON.stringify(migrated).includes('discord-presence/hook.js'));
    assert.deepEqual(migrated.hooks.Stop[0], claudeOrig.hooks.Stop[0], 'foreign hook untouched');

    // 6. status command
    r = cli(env, 'status');
    assert.match(r.stdout, /Sessions|Shown/);

    // 7. uninstall: only our entries go; everything else is exactly as the user had it
    r = cli(env, 'uninstall');
    assert.equal(r.status, 0, r.stderr);
    const after = readJ(env.AIP_CLAUDE_SETTINGS);
    assert.deepEqual(after, { model: 'opus', hooks: { Stop: claudeOrig.hooks.Stop } });
    assert.deepEqual(readJ(path.join(w.env.CODEX_HOME, 'hooks.json')), codexOrig);
    assert.deepEqual(readJ(env.AIP_AGY_HOOKS), {});
    assert.ok(!fs.existsSync(path.join(env.AIP_HOME, 'app')));
    assert.ok(fs.readdirSync(path.join(env.AIP_HOME, 'backups')).length >= 3, 'backups kept');
  } finally { await w.close(); }
});

test('install refuses to touch a config file it cannot parse', { timeout: 30000 }, async () => {
  const w = await world({ discord: false });
  const env = { ...w.env, AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json') };
  try {
    fs.mkdirSync(path.dirname(env.AIP_CLAUDE_SETTINGS), { recursive: true });
    fs.writeFileSync(env.AIP_CLAUDE_SETTINGS, '{ "hooks": { oops');
    const r = cli(env, 'install');
    assert.equal(r.status, 0);
    assert.match(r.stdout, /warning: cannot parse .*settings\.json/);
    assert.equal(fs.readFileSync(env.AIP_CLAUDE_SETTINGS, 'utf8'), '{ "hooks": { oops');
    assert.ok(fs.existsSync(path.join(w.env.CODEX_HOME, 'hooks.json')), 'other tools still installed');
  } finally { await w.close(); }
});

test('antigravity install is skipped with a clear warning when a path contains spaces (agy splits on spaces)', { skip: process.platform === 'win32' && 'windows uses 8.3 short paths' }, () => {
  const { commands } = require('../src/install');
  const prev = process.env.AIP_NODE;
  process.env.AIP_NODE = '/opt/my node/bin/node';
  try {
    const c = commands('antigravity');
    assert.match(c.error, /contains spaces/);
    assert.match(commands('claude').cmd('Stop'), /^'\/opt\/my node\/bin\/node' '.*hook\.js' claude Stop$/);
  } finally { if (prev === undefined) delete process.env.AIP_NODE; else process.env.AIP_NODE = prev; }
});
