'use strict';
// Regressions for the problems found in the first real Windows test of 1.0.0 (issue #2, items 2–5).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { world, claudeLine, ROOT } = require('./helpers');

const CLI = path.join(ROOT, 'bin', 'ai-presence.js');
const posix = process.platform !== 'win32';
const cli = (env, ...a) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8', timeout: 30000 });
const trust = require('../src/codex-trust');

function isolated(w, extra = {}) {
  return {
    ...w.env,
    AIP_CLAUDE_SETTINGS: path.join(w.base, '.claude', 'settings.json'),
    AIP_AGY_HOOKS: path.join(w.base, '.gemini', 'config', 'hooks.json'),
    ...extra, // login items, legacy presences etc. are already isolated by world()
  };
}
const loginItem = env => {
  const prev = { ...process.env }; Object.assign(process.env, env);
  try { delete require.cache[require.resolve('../src/autostart')]; return require('../src/autostart').entry().file; } finally { process.env = prev; }
};

// ---- #2: Antigravity desktop detection ------------------------------------------------------------
test('#2 a leftover ~/.gemini/antigravity folder alone is not "Antigravity desktop installed"; the executable is', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  const env = isolated(w);
  try {
    fs.mkdirSync(path.join(w.base, '.gemini', 'antigravity', 'brain'), { recursive: true });
    let r = cli(env, 'install');
    assert.equal(r.status, 0, r.stderr);
    const item = loginItem(env);
    assert.ok(!fs.existsSync(item), 'no login item for a data folder alone');
    assert.doesNotMatch(cli(env, 'doctor').stdout, /Antigravity desktop: installed/);

    const exe = path.join(w.base, 'apps', 'Antigravity.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, '');
    r = cli({ ...env, AIP_AGY_DESKTOP_APP: exe }, 'install');
    assert.ok(fs.existsSync(item), 'login item once the app is installed');
    assert.match(cli({ ...env, AIP_AGY_DESKTOP_APP: exe }, 'doctor').stdout, /Antigravity desktop: installed/);
  } finally { await w.close(); }
});

test('#2 a login item that 1.0.0 added automatically is removed on reinstall when the app is not installed; an explicit choice is kept', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  const env = isolated(w);
  try {
    // state left by 1.0.0: login item created automatically, manifest says autostart: true
    let r = cli(env, 'install', '--autostart');
    const item = loginItem(env);
    assert.ok(fs.existsSync(item));
    const mf = path.join(env.AIP_HOME, 'install-manifest.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8')); delete m.autostartForced; fs.writeFileSync(mf, JSON.stringify(m));

    r = cli(env, 'install');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(item), 'automatic login item removed');
    assert.match(r.stdout, /removed login item .* \(Antigravity desktop is not installed\)/);

    // `autostart on` is the user's choice: install keeps it
    cli(env, 'autostart', 'on');
    r = cli(env, 'install');
    assert.ok(fs.existsSync(item), 'explicit autostart on is kept');
    cli(env, 'autostart', 'off');
  } finally { await w.close(); }
});

// ---- #3: model in status ----------------------------------------------------------------------
test('#3 status shows the model from the Claude transcript even when the hooks carry none', { timeout: 30000, skip: !posix && 'unix-socket based fake Discord' }, async () => {
  const w = await world();
  try {
    const o = w.owner(); const p = w.project('m');
    const t = path.join(w.base, 't.jsonl'); fs.writeFileSync(t, '');
    const C = extra => ({ session_id: 'sm', cwd: p, transcript_path: t, ...extra });
    await w.hook('claude', 'SessionStart', C({ hook_event_name: 'SessionStart', source: 'startup' }), o.pid);
    await w.hook('claude', 'UserPromptSubmit', C({ hook_event_name: 'UserPromptSubmit' }), o.pid);
    fs.appendFileSync(t, claudeLine('m1', 'claude-opus-5-5', { input_tokens: 10, output_tokens: 5 }));
    await w.hook('claude', 'PreToolUse', C({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }), o.pid);
    // wait for both: the model (transcript) and the PreToolUse (hook) may arrive in either order
    const st = await w.until(s => s.sessions.length === 1 && s.sessions[0].model === 'claude-opus-5-5' && s.sessions[0].activity === 'run', 8000, 'model from transcript');
    assert.equal(st.sessions[0].state, 'working');
    assert.match(cli(w.env, 'sessions').stdout, /\* claude:sm {2}working \(run\) {2}project=m {2}model=claude-opus-5-5/);
  } finally { await w.close(); }
});

// ---- #4: Codex trust ----------------------------------------------------------------------------
test('#4 Codex trust hash: sha256 of the sorted compact JSON of the normalized hook (format of Codex CLI 0.171)', () => {
  const h = { type: 'command', command: 'node hook.js codex Stop', statusMessage: 'AI Presence', timeout: 10, commandWindows: 'powershell.exe -EncodedCommand X' };
  const expected = s => 'sha256:' + crypto.createHash('sha256').update(s).digest('hex');
  assert.ok(trust.candidateHashes('Stop', { hooks: [h] }, h, { win: false })
    .has(expected('{"event_name":"stop","hooks":[{"async":false,"command":"node hook.js codex Stop","statusMessage":"AI Presence","timeout":10,"type":"command"}]}')));
  assert.ok(trust.candidateHashes('Stop', { hooks: [h] }, h, { win: true })
    .has(expected('{"event_name":"stop","hooks":[{"async":false,"command":"powershell.exe -EncodedCommand X","statusMessage":"AI Presence","timeout":10,"type":"command"}]}')), 'Windows hashes commandWindows');
  const s = { ...h, timeout: 5 };
  assert.ok(trust.candidateHashes('SessionStart', { matcher: 'startup|resume', hooks: [s] }, s, { win: false })
    .has(expected('{"event_name":"session_start","hooks":[{"async":false,"command":"node hook.js codex Stop","statusMessage":"AI Presence","timeout":5,"type":"command"}],"matcher":"startup|resume"}')));
  // SessionEnd timeouts are clamped by Codex (to 3 s in 0.171)
  assert.ok(trust.candidateHashes('SessionEnd', { hooks: [s] }, s, { win: false })
    .has(expected('{"event_name":"session_end","hooks":[{"async":false,"command":"node hook.js codex Stop","statusMessage":"AI Presence","timeout":3,"type":"command"}]}')));
});

function codexWorld(w) {
  const env = isolated(w);
  fs.mkdirSync(w.env.CODEX_HOME, { recursive: true });
  const r = cli(env, 'install', '--no-autostart', '--tools=codex');
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(w.env.CODEX_HOME, 'hooks.json');
  return { env, file, data: JSON.parse(fs.readFileSync(file, 'utf8')), toml: path.join(w.env.CODEX_HOME, 'config.toml') };
}
function trustAll({ file, data }, { except = null, staleFor = null } = {}) {
  const codex = require('../src/adapters/codex');
  let out = 'model = "x"\n\n[hooks.state]\n\n';
  for (const [ev, groups] of Object.entries(data.hooks)) groups.forEach((g, gi) => g.hooks.forEach((h, hi) => {
    if (!codex.install.isOurs(h) || ev === except) return;
    const hash = ev === staleFor ? 'sha256:' + '0'.repeat(64) : [...trust.candidateHashes(ev, g, h)][0];
    out += `[hooks.state.'${trust.hookKey(file, ev, gi, hi)}']\ntrusted_hash = "${hash}"\n\n`;
  }));
  return out;
}

test('#4 doctor: untrusted or changed Codex hooks are a FAIL that says how to trust them; trusted ones are OK', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  try {
    const c = codexWorld(w);
    let d = cli(c.env, 'doctor');
    assert.match(d.stdout, /FAIL Codex: 7 of 7 hooks not trusted \(.*\) – Codex skips them silently\n\s+→ start the Codex CLI .*Trust all and continue/);
    fs.writeFileSync(c.toml, trustAll(c));
    d = cli(c.env, 'doctor');
    assert.match(d.stdout, /OK +Codex: hooks trusted/);
    fs.writeFileSync(c.toml, trustAll(c, { staleFor: 'Stop' })); // e.g. the hash of the hook that was there before a migration
    assert.match(cli(c.env, 'doctor').stdout, /FAIL Codex: 1 of 7 hooks not trusted \(Stop\)/);
    fs.writeFileSync(c.toml, trustAll(c, { except: 'SessionEnd' }));
    assert.match(cli(c.env, 'doctor').stdout, /FAIL Codex: 1 of 7 hooks not trusted \(SessionEnd\)/);
  } finally { await w.close(); }
});

test('#4 install --migrate removes only Codex trust entries of hooks that no longer exist (with a backup)', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  try {
    const c = codexWorld(w);
    const good = trustAll(c);
    const orphan = `[hooks.state.'${trust.hookKey(c.file, 'Interrupt', 0, 0)}']\ntrusted_hash = "sha256:${'a'.repeat(64)}"\n\n`;
    const custom = `[hooks.state.'${trust.hookKey(c.file, 'PreCompact', 0, 0)}']\ntrusted_hash = "sha256:${'b'.repeat(64)}"\nnote = "kept: not only trust fields"\n\n`;
    const other = `[hooks.state.'/elsewhere/hooks.json:interrupt:0:0']\ntrusted_hash = "sha256:${'c'.repeat(64)}"\n\n[tui]\ntheme = "dark"\n`;
    fs.writeFileSync(c.toml, good + orphan + custom + other);
    const r = cli(c.env, 'install', '--migrate', '--no-autostart', '--tools=codex');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /migrated: Codex: removed the stale trust entry of a hook that no longer exists \(interrupt:0:0\)/);
    assert.equal(fs.readFileSync(c.toml, 'utf8'), good + custom + other);
    assert.ok(fs.readdirSync(path.join(c.env.AIP_HOME, 'backups')).some(b => b.startsWith('codex-config.toml-')), 'config.toml backed up');
    assert.match(cli(c.env, 'doctor').stdout, /OK +Codex: hooks trusted/);
    // without --migrate config.toml is never written
    fs.writeFileSync(c.toml, good + orphan);
    cli(c.env, 'install', '--no-autostart', '--tools=codex');
    assert.equal(fs.readFileSync(c.toml, 'utf8'), good + orphan);
  } finally { await w.close(); }
});

// ---- #5: small ones -----------------------------------------------------------------------------
test('#5 install --migrate moves the login item of an old presence to the backups', { timeout: 60000 }, async () => {
  const w = await world({ discord: false });
  const env = isolated(w);
  try {
    const startup = path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const xdg = path.join(env.XDG_CONFIG_HOME, 'autostart');
    fs.mkdirSync(startup, { recursive: true }); fs.mkdirSync(xdg, { recursive: true });
    const vbs = path.join(startup, 'Claude Code Discord Presence.vbs');
    fs.writeFileSync(vbs, 'old');
    let r = cli(env, 'install', '--no-autostart');
    assert.match(r.stdout, /warning: login item of another presence found: .*Claude Code Discord Presence\.vbs/);
    assert.ok(fs.existsSync(vbs), 'left alone without --migrate');
    r = cli(env, 'install', '--migrate', '--no-autostart');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(vbs));
    const moved = fs.readdirSync(path.join(env.AIP_HOME, 'backups')).find(b => b.endsWith('Claude Code Discord Presence.vbs'));
    assert.ok(moved, 'moved into the backups');
    assert.equal(fs.readFileSync(path.join(env.AIP_HOME, 'backups', moved), 'utf8'), 'old');
    assert.doesNotMatch(cli(env, 'doctor').stdout, /login item of another presence/);
  } finally { await w.close(); }
});

test('#5 sessions / sessions list', { timeout: 30000 }, async () => {
  const w = await world({ discord: false });
  try {
    assert.match(cli(w.env, 'sessions').stdout, /Sessions: none/);
    fs.mkdirSync(path.join(w.env.AIP_HOME, 'state'), { recursive: true });
    fs.writeFileSync(path.join(w.env.AIP_HOME, 'state', 'status.json'), JSON.stringify({ updatedAt: Date.now(), selected: 'codex:x', sessions: [
      { key: 'codex:x', tool: 'codex', state: 'working', activity: 'run', project: 'p', model: 'gpt-6.2-sol', start: Date.now() },
      { key: 'claude:y', tool: 'claude', state: 'waiting', activity: null, project: null, model: null, start: Date.now() },
    ] }));
    const r = cli(w.env, 'sessions', 'list');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\* codex:x {2}working \(run\) {2}project=p {2}model=gpt-6\.2-sol/);
    assert.match(r.stdout, /\n {2}claude:y {2}waiting {2}project=- {2}model=-/);
    assert.notEqual(cli(w.env, 'sessions', 'bogus').status, 0);
  } finally { await w.close(); }
});
