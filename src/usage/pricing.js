'use strict';
// API list prices (USD per million tokens) used for the *estimated* cost. Subscriptions are not
// billed per token; the value is the API-equivalent price and is always shown with "~".
// Unknown models are never guessed: their cost is left out and the total is marked partial.
const fs = require('fs');
const path = require('path');

function load(name) { return JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8')); }
const claudeTable = load('pricing-claude.json').models;
const codexTable = load('pricing-codex.json').models;

function claudePrice(model) {
  if (!model) return null;
  const id = String(model).toLowerCase().replace(/^((us|eu|apac|global)\.)?anthropic\./, '').replace(/\[.*\]$/, '');
  for (const [prefix, p] of claudeTable) if (id.startsWith(prefix)) return p;
  return null;
}

function claudeCost(m) {
  const p = claudePrice(m.model);
  if (!p) return null;
  const u = m.usage;
  let w5 = u.c5m, w1 = u.c1h;
  if (!(w5 + w1)) { w5 = u.cache_creation_input_tokens; w1 = 0; }
  const mult = m.speed === 'fast' ? 2 : 1;
  return mult * (u.input_tokens * p.input + u.output_tokens * p.output + w5 * p.w5 + w1 * p.w1 + u.cache_read_input_tokens * p.read) / 1e6;
}

function codexPrice(model) {
  if (!model) return null;
  return Object.prototype.hasOwnProperty.call(codexTable, model) ? codexTable[model] : null;
}

// u: { input (incl. cached and cache writes), cached, output, write }
function codexCost(model, u) {
  const r = codexPrice(model);
  if (!r) return null;
  if (u.write && r.write30m === undefined) return null;
  return ((u.input - u.cached - u.write) * r.input + u.cached * r.cached + u.output * r.output + u.write * (r.write30m || 0)) / 1e6;
}

module.exports = { claudePrice, claudeCost, codexPrice, codexCost };
