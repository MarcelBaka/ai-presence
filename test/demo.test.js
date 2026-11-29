'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('demo: scripted multi-tool run produces the expected card sequence', { timeout: 60000, skip: process.platform === 'win32' && 'unix socket fake Discord' }, async () => {
  const { cards } = await require('../src/demo').run({ quiet: true, stepMs: 900 });
  const seq = cards.map(c => c.selected);
  assert.deepEqual(seq, ['claude:demo-claude', 'codex:demo-codex', 'codex:demo-codex', 'antigravity:demo-agy', 'claude:demo-claude', 'codex:demo-codex', null]);
  assert.match(cards[0].card, /^Claude Code · webshop {2}\| {2}Editing files · 15k tokens · ~\$0\.12/);
  assert.match(cards[1].card, /^Codex · api-server {2}\| {2}Running commands · 8\.9k tokens · ~\$0\.03/);
  assert.match(cards[3].card, /^Antigravity · docs-site {2}\| {2}Thinking$/, 'no empty trailing field');
  assert.equal(cards[4].reason, 'pinned-tool');
  assert.equal(cards[6].card, '(card cleared)');
});
