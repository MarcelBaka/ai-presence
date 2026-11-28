'use strict';
// Real token usage from a Codex rollout JSONL ($CODEX_HOME/sessions/**/rollout-*.jsonl).
//
// Codex writes `event_msg` / `token_count` events carrying the running thread total
// (info.total_token_usage) and the last request (info.last_token_usage). The same snapshot
// can be written more than once, so usage is the *difference between consecutive totals*:
// a repeated snapshot adds 0 and a decreasing one is ignored. Newer builds also write
// `token_usage_record` rows keyed by response_id, deduplicated by that id.
// Model and effort come from `turn_context`.
const { FileTail, parseLine } = require('./tail');
const pricing = require('./pricing');

const KEYS = ['input', 'cached', 'output', 'reasoning', 'write'];
const FIELDS = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'cache_write_input_tokens'];

function counters(v) {
  if (!v || v.input_tokens === undefined || v.output_tokens === undefined) return null;
  const u = {};
  KEYS.forEach((k, i) => { u[k] = v[FIELDS[i]] ?? 0; });
  if (Object.values(u).some(n => !Number.isSafeInteger(n) || n < 0) || u.cached + u.write > u.input || u.reasoning > u.output) return null;
  return u;
}
const sub = (a, b) => Object.fromEntries(KEYS.map(k => [k, a[k] - b[k]]));

class CodexUsage {
  constructor(transcript) {
    this.transcript = transcript;
    this.tail = transcript ? new FileTail(transcript) : null;
    this.clear();
  }
  clear() {
    this.total = null; this.records = []; this.responses = new Set(); this.turnModels = new Map();
    this.model = null; this.effort = null; this.turn = null; this.lastWrite = 0;
  }

  poll() {
    if (!this.tail) return;
    const { lines, reset } = this.tail.poll();
    if (reset) this.clear();
    for (const l of lines) this.consume(parseLine(l));
    this.lastWrite = this.tail.mtimeMs || this.lastWrite;
  }

  consume(row) {
    const d = row && row.payload;
    const at = Date.parse(row && row.timestamp);
    if (!d || !Number.isFinite(at)) return;
    const turn = typeof d.turn_id === 'string' ? d.turn_id : null;
    if (row.type === 'turn_context') {
      if (typeof d.model === 'string') this.model = d.model;
      this.effort = typeof (d.effort || d.reasoning_effort) === 'string' ? (d.effort || d.reasoning_effort) : this.effort;
      if (turn && this.model) this.turnModels.set(turn, this.model);
      if (turn) this.turn = turn;
      return;
    }
    if (row.type === 'token_usage_record') {
      const id = typeof d.response_id === 'string' ? d.response_id : null;
      if (!id || this.responses.has(id)) return;
      const u = counters(d.usage);
      if (!u) return;
      this.responses.add(id);
      this.add(counters(d.thread_token_usage), u, at, this.turnModels.get(turn) || this.model);
      return;
    }
    if (row.type === 'event_msg' && d.type === 'token_count' && d.info) {
      this.add(counters(d.info.total_token_usage), counters(d.info.last_token_usage), at, this.turnModels.get(turn || this.turn) || this.model);
    }
  }

  add(total, last, at, model) {
    let change = last;
    if (total) {
      if (this.total) {
        change = sub(total, this.total);
        if (Object.values(change).some(n => n < 0)) return;
      } else if (!change) { this.total = total; return; } // baseline only
      else if (KEYS.some(k => change[k] > total[k])) return;
      this.total = total;
    }
    if (!change || !KEYS.some(k => change[k] > 0)) return;
    this.records.push({ at, model, usage: change });
  }

  totals(since = 0, countMode = 'no_cache_read', fallbackModel = null) {
    const t = { available: !!(this.tail && this.tail.exists), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0, cost: 0, priced: true, model: this.model || fallbackModel, effort: this.effort };
    for (const r of this.records) {
      if (since && r.at < since) continue;
      const u = r.usage;
      t.input += u.input - u.cached - u.write; t.cacheRead += u.cached; t.cacheWrite += u.write; t.output += u.output;
      t.messages++;
      const c = pricing.codexCost(r.model || fallbackModel, u);
      if (c === null) t.priced = false; else t.cost += c;
    }
    t.tokens = countMode === 'output' ? t.output
      : countMode === 'all' ? t.input + t.cacheRead + t.cacheWrite + t.output
      : t.input + t.cacheWrite + t.output;
    if (!t.messages) t.priced = false;
    return t;
  }
}

module.exports = { create: transcript => new CodexUsage(transcript), CodexUsage, counters };
