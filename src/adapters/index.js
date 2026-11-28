'use strict';
// Adapter registry. Adding a tool = one module implementing the same shape (see docs/adapters.md).
const ADAPTERS = {
  claude: require('./claude'),
  codex: require('./codex'),
  antigravity: require('./antigravity'),
};

function get(id) { return Object.prototype.hasOwnProperty.call(ADAPTERS, id) ? ADAPTERS[id] : null; }
function all() { return Object.values(ADAPTERS); }

module.exports = { get, all, ids: Object.keys(ADAPTERS) };
