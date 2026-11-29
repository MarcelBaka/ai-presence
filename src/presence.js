'use strict';
// Builds the Discord activity for the selected session. Only these values ever leave the
// machine: tool name, project name (optional, aliasable, hideable), coarse activity, token
// count, estimated cost, model name and the timer. Never prompts, code, paths, commands, URLs.
const fs = require('fs');
const path = require('path');
const adapters = require('./adapters');
const { formatTokens, formatCost } = require('./common');

const ACTIVITY_LABEL = {
  thinking: 'Thinking', edit: 'Editing files', read: 'Reading code', search: 'Searching the codebase',
  run: 'Running commands', web: 'Browsing the web', agent: 'Running agents', plan: 'Planning',
  mcp: 'Using an MCP tool', tool: 'Using tools', chat: 'Chatting',
};
const { TOOLS: CHAT_TOOLS } = require('./sources/chat-apps');
const STATE_TEXT = { working: 'Working', waiting: 'Waiting for input', approval: 'Needs approval', idle: 'Idle' };
const TYPES = { playing: 0, listening: 2, watching: 3, competing: 5 };

const rootCache = new Map();
function projectRoot(cwd) {
  if (!cwd) return null;
  if (rootCache.has(cwd)) return rootCache.get(cwd);
  let dir = cwd; let found = null;
  for (let i = 0; i < 40; i++) {
    try { if (fs.existsSync(path.join(dir, '.git'))) { found = dir; break; } } catch {}
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const res = found || cwd;
  if (rootCache.size > 500) rootCache.clear();
  rootCache.set(cwd, res);
  return res;
}

function projectName(cwd, cfg, reported = null) {
  if (!cfg.showProject || (!cwd && !reported)) return null;
  let base;
  if (cwd) {
    const root = projectRoot(cwd);
    base = path.basename(root || '');
    if (!base || root === path.parse(root).root) return null;
  } else base = reported;
  if ((cfg.hiddenProjects || []).some(h => String(h).toLowerCase() === base.toLowerCase())) return null;
  const alias = cfg.aliases && Object.prototype.hasOwnProperty.call(cfg.aliases, base) ? cfg.aliases[base] : null;
  const name = typeof alias === 'string' ? alias : base;
  return name.replace(/[\u0000-\u001f]/g, '').slice(0, 64) || null;
}

function prettyModel(model) {
  if (!model || typeof model !== 'string') return null;
  const m = model.toLowerCase().replace(/^((us|eu|apac|global)\.)?anthropic\./, '').replace(/\[.*\]$/, '').replace(/-\d{8}$/, '');
  let r = m.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/);
  if (r) return `${r[1][0].toUpperCase()}${r[1].slice(1)} ${r[2]}${r[3] ? '.' + r[3] : ''}`;
  r = m.match(/^gpt-([\d.]+)(?:-(.+))?$/);
  if (r) return `GPT-${r[1]}${r[2] ? ' ' + r[2].split('-').map(w => w === 'codex' ? 'Codex' : w[0].toUpperCase() + w.slice(1)).join(' ') : ''}`;
  r = m.match(/^gemini-([\d.]+)-?(.*)$/);
  if (r) return `Gemini ${r[1]}${r[2] ? ' ' + r[2].split('-').map(w => w[0].toUpperCase() + w.slice(1)).join(' ') : ''}`;
  return model.slice(0, 40);
}

// Discord caches card images by URL, so a changed image under the same URL never shows up. The
// URL therefore carries a short hash of the image file shipped with this version (?v=…): when an
// image changes, its URL changes with it. The host serving assetBaseUrl ignores the query.
const revCache = new Map();
function assetRev(key) {
  if (revCache.has(key)) return revCache.get(key);
  let rev;
  try { rev = require('crypto').createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'assets', `${key}.png`))).digest('hex').slice(0, 8); }
  catch { rev = require('../package.json').version; }
  revCache.set(key, rev);
  return rev;
}

function image(cfg, key) {
  const base = (cfg.assetBaseUrl || '').trim();
  if (!base || base === 'none') return null;
  return `${base.replace(/\/+$/, '')}/${key}.png?v=${assetRev(key)}`;
}

function displayState(s, cfg, now) {
  if (s.state === 'waiting' && cfg.idleAfterMinutes > 0 && now - Math.max(s.stateAt, s.opened) > cfg.idleAfterMinutes * 60000) return 'idle';
  return s.state;
}

// session: registry record; usage: totals() of its reader or null; others: number of other live sessions.
function build(session, usage, cfg, { now = Date.now(), others = 0 } = {}) {
  usage = usage || null;
  const adapter = adapters.get(session.tool);
  const chat = CHAT_TOOLS[session.tool];
  const toolName = adapter ? adapter.displayName : chat ? chat.displayName : session.tool;
  const state = displayState(session, cfg, now);
  const project = projectName(session.cwd, cfg, session.project);

  const stateParts = [];
  if (state === 'working') stateParts.push(cfg.showActivity !== false && ACTIVITY_LABEL[session.activity] ? ACTIVITY_LABEL[session.activity] : STATE_TEXT.working);
  else stateParts.push(chat && (state === 'waiting' || state === 'idle') ? 'In the background' : STATE_TEXT[state]);
  if (cfg.showTokens !== false && usage && usage.available && usage.tokens > 0) {
    stateParts.push(`${formatTokens(usage.tokens)} tokens`);
    if (cfg.showCost !== false && usage.cost > 0) {
      const c = formatCost(usage.cost);
      if (c) stateParts.push(usage.priced ? c : `${c}+`);
    }
  }

  const model = cfg.showModel !== false ? prettyModel((usage && usage.model) || session.model) : null;
  const tip = [toolName, model, usage && usage.effort ? `${usage.effort} effort` : null].filter(Boolean);
  if (usage && usage.plan) tip.push(`${usage.plan} plan`);
  if (usage && usage.quota && usage.quota.weekly) tip.push(`weekly limit ${Math.round(usage.quota.weekly.used * 100)}% used`);
  if (others > 0) tip.push(`+${others} more session${others > 1 ? 's' : ''}`);

  const activity = {
    details: (project ? `${toolName} · ${project}` : `Using ${toolName}`).slice(0, 128),
    state: stateParts.join(' · ').slice(0, 128),
    timestamps: { start: Math.floor(session.start / 1000) * 1000 },
    instance: false,
  };
  const type = TYPES[cfg.activityType];
  if (type !== undefined && type !== 0) activity.type = type;
  const toolImage = (cfg.images && cfg.images[session.tool]) || image(cfg, session.tool);
  const stateImage = image(cfg, `state-${state}`);
  const assets = {};
  if (toolImage) { assets.large_image = toolImage; assets.large_text = tip.join(' · ').slice(0, 128); }
  if (stateImage) { assets.small_image = stateImage; assets.small_text = STATE_TEXT[state]; }
  if (Object.keys(assets).length) activity.assets = assets;
  return { activity, state, project, toolName };
}

module.exports = { build, projectName, prettyModel, ACTIVITY_LABEL, STATE_TEXT, displayState };
