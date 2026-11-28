# AI Presence: implementation report

Date: 2026-11-28 · Version 1.0.0 · Node.js v22.23.5 · Linux 6.18 (x64)

## 1. Reference projects analysed

| Project | Commit | Used for |
|---|---|---|
| MarcelBaka/claude-code-discord-presence | `14bc9bd3e450e513b7d703cb5f80f7b3f357ae2d` | Claude hook set and payload fields, transcript token dedup by `message.id`, subagent files, Discord IPC framing and socket locations (incl. Flatpak/Snap), singleton lock, settings.json merge and backup, "watching" activity type, legacy marker `discord-presence/hook.js` |
| MarcelBaka/codex-discord-presence | `4bb9f1a5d1681a75edd69ccc757300cd5e83f821` | Codex `hooks.json` format, events and trust flow, `statusMessage` tag, rollout `token_count` differencing and `token_usage_record` dedup, process-table owner resolution (pid + start), legacy tag `Codex Discord Presence` |
| leonardssh/vscord | `1807e6d0e0c63adf4019d9a4d654cd3742ab559b` | coexistence: vscord publishes a default ("Playing") activity, so AI Presence defaults to "Watching" and both cards are shown |
| thedotmack/claude-mem | `ad682a38da4cdbd2076451f595adc7db512a626c` | Antigravity CLI hooks as verified there against agy 1.2.1–1.4.9: `~/.gemini/config/hooks.json`, named-hook schema, flat vs grouped events, camelCase payload without an event name, strict-protojson stdout `{}`, space-split commands, PreToolUse auto-approval hazard, transcript node types, no readable token usage |
| Raxu14/antigravity-discord-presence | `9cddb3c8935f20e1b28fae998b7b2524af3dba90` | Antigravity **desktop** source: hub file discovery, local language-server API methods and response shapes (status, steps, real token usage, project, quota, plan), step-type → activity mapping, its data dir / config / login item for migration. **It contains no Discord application ID**: `config.example.json` has `YOUR_APPLICATION_ID`, the tests use the placeholder `123456789012345678`, and the full history (3 commits) has no other ID |
| k153636/codex-discord-presence | `d8fbeb9f6d53355a0c1590ce873a5d2933346d64` | cross-check of Antigravity data available to integrations (statusLine payload). Not used, because hooks are the official integration point |

The official page <https://antigravity.google/docs/hooks/> could not be fetched from this sandbox
(the network policy blocks the host). Its contents (file locations, the event list including
`SessionStart`, `/hooks`) were taken from search-result excerpts and agree with claude-mem's
implementation.

## 2. Architecture decisions

- **Zero dependencies, CommonJS, Node ≥ 18.** Hooks run on every agent event, so startup cost
  matters and there is nothing to `npm install`.
- **Hook → inbox file → one daemon.** A hook writes one normalized event (atomic rename), pings the
  daemon socket and starts the daemon if it does not answer. A missing or crashed daemon never loses
  events, and a hook never waits on Discord.
- **One common event schema** (`src/schema.js`) with 9 types. Adapters translate native payloads.
  The daemon, selection, card and installer know nothing about any tool. `normalize()` whitelists
  fields, so prompt text, tool inputs and paths cannot reach the inbox by accident.
- **Selection is driven by user interactions only** (prompt, session open/resume/clear, approval
  answered). The order is pinned > interaction > prompt > fallback, and ties keep the current
  session.
- **Session liveness = owner process (pid + start time).** The owner is found by walking the hook's
  ancestors to the agent binary (`/proc` on Linux, `ps` on macOS, CIM on Windows) and cached per
  session. A recycled PID has a different start time and counts as dead.
- **One Discord application per tool.** When the shown tool changes, the daemon clears its activity
  and reconnects with that tool's application ID, so Discord names the right tool.
- **Antigravity without PreToolUse.** Activity comes from `PostInvocation` plus the transcript's
  `tool_calls`. This avoids silently auto-approving tools.
- **No token estimation, ever.** Antigravity shows no token count.

## 3. Test results

`npm test`: **40 passed, 0 failed** (Node 22.23.5, Linux). The scenario suite was run 3 times in a
row with no flakes.

| File | What it covers |
|---|---|
| `test/unit.test.js` (19) | schema whitelist; tool categorisation for all agents; adapter payload mapping (incl. agy prompt vs follow-up call, PostInvocation tool_calls, `{}` stdout, no PreToolUse); registry state machine (late async events, turn ids, approval answered = interaction, `/clear` timer, resume in a new process, foreign SessionEnd); prune (dead owner, stale ownerless, unverifiable kept); selection rules incl. pin of a gone session, ties, background activity; card content, aliases, hidden projects, idle, privacy; Claude usage dedup, subagents, synthetic, partial lines, truncation, unknown model; Codex usage differencing and `response_id` dedup; agy usage unavailable unless explicit counters; PID-reuse detection; `ps` parser and owner matchers; IPC framing; install formats for all three tools (idempotent, foreign hooks untouched, legacy detect and migrate, exact restore) |
| `test/scenarios.test.js` (11, real hook processes + detached daemon + fake Discord) | 1 single Claude session with real tokens, stable timer, privacy · 2 switching tools follows the user and the Discord app ID follows the tool · 3 background work does not steal the card · 4 pin, and fallback when the pinned session ends · 5 crash without SessionEnd · 6 Discord restart reconnects with the same timer · 7 Antigravity hooks end-to-end (`{}` stdout, no tokens, own app) · 8 eight concurrent hooks start one daemon · 9 late async PreToolUse after Stop · 10 PID reuse · 11 pause/resume · 12 broken input, no daemon, no Discord: hooks exit 0 silently |
| `test/install.test.js` (3) | real install into a temp home with existing configs and a legacy presence; conflict report; idempotence (no new backups); **installed** commands executed as each tool runs them (`sh -c` for Claude/Codex, whitespace split without a shell for agy); doctor; `--migrate` removes the legacy hook and runs its `disable`; uninstall restores the user's original files exactly; an unparsable config is left untouched; agy skipped when a path has spaces |
| `test/antigravity-desktop.test.js` (5) | fake Antigravity language server (same shapes as Raxu14's test) + resident daemon: card with real tokens, approval, waiting, cleared when the app closes; title/email/name never sent; desktop + Claude: background work does not steal, viewing the conversation does; Antigravity CLI conversation gets real tokens from the server by id; install adds the login item when Antigravity desktop is installed, `--migrate` sets only `"enabled": false` in antigravity-discord-presence's config and reports its login item, uninstall removes ours |
| `test/demo.test.js` (1) | the scripted demo yields the expected card sequence |

### Live check with a real agent

Claude Code **2.1.332** (the CLI in this sandbox) was run with `claude -p`, using our hooks from a
temporary `--settings` file and an isolated data directory pointing at the fake Discord socket. The
cards received, in order:

```
Claude Code · proj | Waiting for input                      (SessionStart)
Claude Code · proj | Thinking                               (UserPromptSubmit)
Claude Code · proj | Running commands                       (PreToolUse Bash)
Claude Code · proj | Thinking · 13k tokens · <$0.01         (PostToolUse + real transcript usage)
Claude Code · proj | Waiting for input · 13k tokens · <$0.01 (Stop)
null                                                        (SessionEnd → card cleared)
```

The timer stayed the same across all of them. Owner detection resolved the real `claude` process
(`/opt/node22/bin/claude`) from the hook's ancestor chain.

## 4. Not verified here (honest list)

- **A real Discord client.** All Discord traffic went to `src/fake-discord.js`, which speaks the
  same framing. The handshake and `SET_ACTIVITY` shapes match the reference projects, which were
  verified against real Discord. Activity type 3 ("Watching") and external image URLs are what the
  Claude reference uses in production.
- **Real Codex and Antigravity binaries.** They are not installed in this sandbox. Their payloads
  and hook formats come from the reference implementations above and are covered by fixtures.
- **macOS and Windows.** The code paths exist (`ps` parser is unit-tested; Windows uses named pipes,
  CIM process query, 8.3 short paths for agy, and a PowerShell `commandWindows` for Codex). The test
  suite skips its Unix-socket scenarios on Windows. CI (ubuntu/macos/windows ×
  Node 18/20/22) passes on all 9 jobs since `8ccd807`; that runs the unit and install tests on all three, and the Unix-socket scenarios on Linux and macOS.
- **Antigravity desktop** was tested only against a fake server built from Raxu14's code and test. The
  API is undocumented. The Antigravity CLI token lookup through the server is a guess at shared
  infrastructure; if it does not apply, agy shows no tokens, as before.
- **Discord application for Antigravity.** None exists yet. Until one is created and set with
  `ai-presence set-app antigravity <id>`, the card uses the generic application, and its text still
  names Antigravity.
- **Card images** are loaded from `https://raw.githubusercontent.com/MarcelBaka/ai-presence/main/assets`.
  They appear once the repository is published under that name (or change `assetBaseUrl`). The
  images in `assets/` are original monogram badges, not the vendors' logos.
