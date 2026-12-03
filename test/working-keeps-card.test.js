'use strict';
// A project whose agent is working keeps the card: against sessions that are only opened, and
// against the Claude desktop window being mistaken for chat during a long task.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Registry, select, WORKING_FRESH_MS } = require('../src/registry');
const { Daemon } = require('../src/daemon');

const MIN = 60000;
const T0 = 1_800_000_000_000;
const ev = (sessionId, type, at, extra = {}) => ({ tool: 'claude', sessionId, type, at, ...extra });
const shown = (r, currentKey = null) => { const x = select(r.live(), { currentKey }).session; return x && x.key; };

function working(r, id, at) {
  r.apply(ev(id, 'session_start', at, { source: 'startup' }));
  r.apply(ev(id, 'prompt', at + 1000));
  r.apply(ev(id, 'tool', at + 2000, { activity: 'search' }));
}

test('clicking through projects does not take the card from a working one; a prompt does', () => {
  const r = new Registry();
  working(r, 'kreovra', T0);
  r.apply(ev('kreovra', 'tool', T0 + 14 * MIN, { activity: 'run' }));
  r.apply(ev('horror', 'session_start', T0 + 15 * MIN, { source: 'resume' }));
  r.apply(ev('overflow', 'session_start', T0 + 15 * MIN + 5000, { source: 'startup' }));
  assert.equal(shown(r, 'claude:kreovra'), 'claude:kreovra');
  // the task ends: the card stays there, it does not jump to a project nobody used
  r.apply(ev('kreovra', 'turn_end', T0 + 16 * MIN));
  assert.equal(shown(r, 'claude:kreovra'), 'claude:kreovra');
  r.apply(ev('horror', 'prompt', T0 + 17 * MIN));
  assert.equal(shown(r, 'claude:kreovra'), 'claude:horror');
});

test('opening a session still takes the card when the shown one is not working', () => {
  const r = new Registry();
  working(r, 'a', T0);
  r.apply(ev('a', 'turn_end', T0 + MIN));
  r.apply(ev('b', 'session_start', T0 + 2 * MIN, { source: 'startup' }));
  assert.equal(shown(r, 'claude:a'), 'claude:b');
});

test('an interrupted turn (no Stop hook) does not hold the card forever', () => {
  const r = new Registry();
  working(r, 'a', T0);
  r.apply(ev('b', 'session_start', T0 + WORKING_FRESH_MS + MIN, { source: 'startup' }));
  assert.equal(shown(r, 'claude:a'), 'claude:b');
});

test('a background agent does not block opening a session: only the one last used counts', () => {
  const r = new Registry();
  working(r, 'background', T0);
  r.apply(ev('used', 'prompt', T0 + MIN));
  r.apply(ev('used', 'turn_end', T0 + 2 * MIN));
  r.apply(ev('new', 'session_start', T0 + 3 * MIN, { source: 'startup' }));
  assert.equal(shown(r, 'claude:used'), 'claude:new');
});

test('/clear and polled sources (the user looks at the app) still take the card from a working one', () => {
  for (const extra of [{ source: 'clear' }, { source: 'startup', startAt: T0 + MIN }]) {
    const r = new Registry();
    working(r, 'a', T0);
    r.apply(ev('b', 'session_start', T0 + MIN, extra));
    assert.equal(shown(r, 'claude:a'), 'claude:b', JSON.stringify(extra));
  }
  // chatting is not an agent working: opening a project takes the card from a chat
  const r = new Registry();
  r.apply({ tool: 'claude-chat', sessionId: 'desktop', type: 'session_start', at: T0, startAt: T0 });
  r.apply({ tool: 'claude-chat', sessionId: 'desktop', type: 'tool', activity: 'chat', at: T0 });
  r.apply(ev('p', 'session_start', T0 + MIN, { source: 'startup' }));
  assert.equal(shown(r, 'claude-chat:desktop'), 'claude:p');
});

test('Claude desktop window counts as Claude Code for the whole task, not only chatCodeGraceMinutes', () => {
  const now = Date.now();
  const desktopArgs = 'C:\\Users\\a\\AppData\\Local\\Claude-Data\\x\\claude-code\\2.1.331\\abc\\claude.exe';
  const make = (patch, args = desktopArgs, lastWrite = 0) => {
    const s = { key: 'claude:k', tool: 'claude', sessionId: 'k', owner: { pid: 5, start: 1 }, state: 'working', activity: 'run', lastPrompt: now - 20 * MIN, lastInteraction: now - 20 * MIN, lastEvent: now - MIN, ...patch };
    return Daemon.prototype.claudeCodeActive.call({ cfg: { chatCodeGraceMinutes: 10 }, registry: new Registry([s]), rows: new Map([[5, { args }]]), readers: new Map([['claude:k', { reader: { lastWrite } }]]) });
  };
  assert.equal(make({}), true, 'still working 20 minutes after the prompt');
  assert.equal(make({ state: 'approval', activity: null }), true, 'waiting for an approval');
  assert.equal(make({ state: 'waiting', activity: null }), false, 'finished, last prompt long ago: the window is chat');
  assert.equal(make({ state: 'waiting', activity: null, lastPrompt: now - MIN }), true, 'finished, but used a minute ago');
  assert.equal(make({ lastEvent: now - 45 * MIN }), false, 'no sign of life for 45 minutes');
  assert.equal(make({ lastEvent: now - 45 * MIN }, desktopArgs, now - MIN), true, 'the transcript is still being written');
  assert.equal(make({}, 'node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'), false, 'a CLI in a terminal does not count');
});
