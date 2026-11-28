'use strict';
// Real token usage from Claude Code transcripts.
//
// Claude Code writes one JSONL line per content block (thinking, text, tool_use) of an API
// response, and every one of them carries the SAME usage object of the same message.id. Usage is
// therefore keyed by message.id and counted once (on a rewrite of the same id the larger values
// win, never the sum). Subagents write <transcript-dir>/<session>/subagents/agent-*.jsonl with
// their own message ids and are included. Synthetic messages are skipped.
const fs = require('fs');
const path = require('path');
const { FileTail, parseLine } = require('./tail');
const pricing = require('./pricing');

const FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const num = v => (Number.isFinite(v) && v > 0 ? v : 0);

class ClaudeUsage {
  constructor(transcript) {
    this.transcript = transcript;
    this.tails = new Map();
    this.messages = new Map(); // id -> { ts, file, model, speed, usage }
    this.model = null; this.modelTs = 0; this.effort = null;
    this.lastWrite = 0;
    this.duplicates = 0;
    if (transcript) this.tails.set(transcript, new FileTail(transcript));
  }

  discover() {
    if (!this.transcript) return;
    const dir = path.join(path.dirname(this.transcript), path.basename(this.transcript, '.jsonl'), 'subagents');
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) if (n.endsWith('.jsonl')) {
      const f = path.join(dir, n);
      if (!this.tails.has(f)) this.tails.set(f, new FileTail(f));
    }
  }

  poll() {
    this.discover();
    for (const [file, tail] of this.tails) {
      const { lines, reset } = tail.poll();
      if (reset) for (const [id, m] of this.messages) if (m.file === file) this.messages.delete(id);
      for (const l of lines) this.ingest(l, file);
      if (tail.mtimeMs > this.lastWrite) this.lastWrite = tail.mtimeMs;
    }
  }

  ingest(line, file) {
    if (!line || line.indexOf('"usage"') === -1) return;
    const o = parseLine(line);
    if (!o || o.type !== 'assistant' || !o.message || !o.message.usage) return;
    const m = o.message;
    if (m.model === '<synthetic>') return;
    const id = m.id || o.requestId;
    if (!id) return;
    const u = {};
    for (const f of FIELDS) u[f] = num(m.usage[f]);
    const cc = m.usage.cache_creation || {};
    u.c5m = num(cc.ephemeral_5m_input_tokens); u.c1h = num(cc.ephemeral_1h_input_tokens);
    const ts = Date.parse(o.timestamp) || 0;
    if (file === this.transcript && m.model && ts >= this.modelTs) { this.modelTs = ts; this.model = m.model; this.effort = o.effort || this.effort; }
    const prev = this.messages.get(id);
    if (prev) {
      this.duplicates++;
      for (const k of Object.keys(u)) prev.usage[k] = Math.max(prev.usage[k], u[k]);
      return;
    }
    this.messages.set(id, { ts, file, model: m.model || null, speed: m.usage.speed || o.speed || null, usage: u });
  }

  // Totals for messages at or after `since` (ms). countMode: all | no_cache_read | output.
  totals(since = 0, countMode = 'no_cache_read') {
    const t = { available: !!(this.tails.get(this.transcript) || {}).exists, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0, cost: 0, priced: true, model: this.model, effort: this.effort };
    for (const m of this.messages.values()) {
      if (since && m.ts && m.ts < since) continue;
      t.input += m.usage.input_tokens; t.output += m.usage.output_tokens;
      t.cacheRead += m.usage.cache_read_input_tokens; t.cacheWrite += m.usage.cache_creation_input_tokens;
      t.messages++;
      const c = pricing.claudeCost(m);
      if (c === null) t.priced = false; else t.cost += c;
    }
    t.tokens = countMode === 'output' ? t.output
      : countMode === 'all' ? t.input + t.cacheWrite + t.cacheRead + t.output
      : t.input + t.cacheWrite + t.output;
    if (!t.messages) t.priced = false;
    return t;
  }
}

module.exports = { create: transcript => new ClaudeUsage(transcript), ClaudeUsage };
