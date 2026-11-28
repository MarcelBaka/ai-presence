'use strict';
// Antigravity CLI does not record token usage in a readable form (its conversations are binary
// protobuf; the transcript.jsonl carries steps, not usage). We never estimate tokens from text.
// If a transcript line ever carries explicit usage counters (Gemini API `usageMetadata` or a
// `usage` object) they are counted, deduplicated by step index; otherwise `available` is false
// and the card simply shows no token count.
const { FileTail, parseLine } = require('./tail');

const n = v => (Number.isSafeInteger(v) && v > 0 ? v : 0);

class AntigravityUsage {
  constructor(transcript) {
    this.transcript = transcript;
    this.tail = transcript ? new FileTail(transcript) : null;
    this.steps = new Map();
    this.lastWrite = 0;
  }
  poll() {
    if (!this.tail) return;
    const { lines, reset } = this.tail.poll();
    if (reset) this.steps.clear();
    for (const l of lines) {
      if (!l || (l.indexOf('usageMetadata') === -1 && l.indexOf('"usage"') === -1)) continue;
      const o = parseLine(l);
      const u = o && (o.usageMetadata || o.usage_metadata || o.usage);
      if (!u || typeof u !== 'object') continue;
      const key = o.step_index ?? o.stepIndex ?? o.id;
      if (key === undefined || this.steps.has(String(key))) continue;
      const input = n(u.promptTokenCount ?? u.prompt_token_count ?? u.input_tokens);
      const cached = n(u.cachedContentTokenCount ?? u.cached_content_token_count ?? u.cache_read_input_tokens);
      const output = n(u.candidatesTokenCount ?? u.candidates_token_count ?? u.output_tokens) + n(u.thoughtsTokenCount ?? u.thoughts_token_count);
      if (!input && !output) continue;
      this.steps.set(String(key), { at: Date.parse(o.timestamp || o.created_at) || 0, input: Math.max(0, input - cached), cached, output });
    }
    this.lastWrite = this.tail.mtimeMs || this.lastWrite;
  }
  totals(since = 0, countMode = 'no_cache_read') {
    const t = { available: false, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0, cost: 0, priced: false, model: null, effort: null };
    for (const s of this.steps.values()) {
      if (since && s.at && s.at < since) continue;
      t.input += s.input; t.cacheRead += s.cached; t.output += s.output; t.messages++;
    }
    t.available = t.messages > 0;
    t.tokens = countMode === 'output' ? t.output : countMode === 'all' ? t.input + t.cacheRead + t.output : t.input + t.output;
    return t;
  }
}

module.exports = { create: transcript => new AntigravityUsage(transcript), AntigravityUsage };
