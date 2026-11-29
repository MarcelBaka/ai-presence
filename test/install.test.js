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

// Regression for the v1.0.0 bug: Node escaped the quotes passed to cmd.exe as \" and every path
// with a space was rejected, so Antigravity hooks were never installed with Node in Program Files.
test('windows: shortPath turns real paths with spaces into existing 8.3 paths', { skip: posix && 'windows only' }, (t) => {
  const os = require('os');
  const { shortPath } = require('../src/install');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const r = shortPath(pf);
  assert.ok(r, `no short path for ${pf}`);
  assert.doesNotMatch(r, /\s/);
  assert.ok(fs.existsSync(r));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aip-sp-'));
  try {
    for (const name of ['with space', 'zażółć gęślą', 'a & b (x)']) {
      const f = path.join(base, name, 'hook.js');
      fs.mkdirSync(path.dirname(f)); fs.writeFileSync(f, '');
      const s = shortPath(f);
      if (!s) {
        // Only acceptable when the volume has 8.3 names disabled: then `dir /x` lists no short name.
        const dir = spawnSync('cmd.exe', ['/d', '/c', `dir /x "${base}"`], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout;
        if (!/~\d/.test(dir)) { t.diagnostic(`8.3 names disabled on ${base}`); continue; }
        assert.fail(`no short path for "${name}" although 8.3 names exist`);
      }
      assert.doesNotMatch(s, /\s/, `short path of "${name}" still has whitespace: ${s}`);
      assert.equal(fs.realpathSync.native(s).toLowerCase(), fs.realpathSync.native(f).toLowerCase());
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('windows: antigravity hook command has no spaces when node lives in a folder with spaces', { skip: posix && 'windows only' }, () => {
  const os = require('os');
  const { commands } = require('../src/install');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aip-node-'));
  const node = path.join(base, 'Program Files', 'nodejs', 'node.exe');
  fs.mkdirSync(path.dirname(node), { recursive: true }); fs.writeFileSync(node, '');
  const prev = process.env.AIP_NODE;
  process.env.AIP_NODE = node;
  try {
    const c = commands('antigravity');
    assert.equal(c.error, undefined, c.error);
    const parts = c.cmd('Stop').split(' ');
    assert.equal(parts.length, 4, c.cmd('Stop'));
    assert.deepEqual(parts.slice(2), ['antigravity', 'Stop']);
    assert.ok(fs.existsSync(parts[0]), `${parts[0]} does not exist`);
  } finally {
    if (prev === undefined) delete process.env.AIP_NODE; else process.env.AIP_NODE = prev;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('antigravity: hooks written with 8.3 short paths are recognised as ours (doctor, reinstall, uninstall)', () => {
  const agy = require('../src/adapters/antigravity');
  const short = ev => `C:/PROGRA~1/nodejs/node.exe C:/Users/JANKOW~1/AI-PRE~1/app/src/hook.js antigravity ${ev}`;
  const foreign = { mine: { Stop: [{ type: 'command', command: 'notify-send done' }] } };
  const installed = agy.install.applyHooks(foreign, short);
  assert.deepEqual(agy.install.inspect(installed).ours.sort(), [...agy.EVENTS].sort());
  assert.deepEqual(agy.install.inspect(installed).legacy, []);
  assert.deepEqual(agy.install.applyHooks(installed, short), installed, 'reinstall is a no-op');
  assert.deepEqual(agy.install.removeHooks(installed), foreign, 'uninstall leaves foreign hooks');
  // a foreign tool that happens to have an app/src/hook.js is not ours
  assert.equal(agy.install.isOurs({ command: 'node C:/tools/other/app/src/hook.js claude Stop' }), false);
});

test('a tool that cannot be installed is reported as NOT INSTALLED, and doctor gives the reason instead of "run install"', { timeout: 30000 }, async () => {
  const w = await world({ discord: false });
  // a node path with a space that has no 8.3 name (it does not exist) → Antigravity cannot get a command
  const env = { ...w.env, AIP_NODE: path.join(w.base, 'no such', 'node'), AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'), AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json') };
  try {
    const r = cli(env, 'install', '--no-autostart');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /NOT INSTALLED: Antigravity: the path of node or the app contains spaces/);
    assert.doesNotMatch(r.stdout, /warning: Antigravity/);
    assert.ok(fs.existsSync(env.AIP_CLAUDE_SETTINGS), 'other tools still installed');
    const d = cli(env, 'doctor');
    assert.match(d.stdout, /FAIL Antigravity: hooks missing[^\n]*\n\s+→ the path of node or the app contains spaces/);
    assert.doesNotMatch(d.stdout, /FAIL Antigravity: hooks missing[^\n]*\n\s+→ run: ai-presence install/);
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
