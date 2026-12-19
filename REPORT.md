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
- **One common event schema** (`src/schema.js`) with 10 types. Adapters translate native payloads.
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

`npm test`: **40 passed, 0 failed** (Node 22.23.5, Linux) at the first release. The scenario suite was
run 3 times in a row with no flakes. The table below describes that run.

**Current (1.0.3):** 52 tests, including `test/issue2.test.js` (8) for the fixes from the first
Windows test (#2). On Windows 32 pass and 20 are skipped (Unix-socket scenarios); CI
(ubuntu/macos/windows × Node 18/20/22) runs all of them and is green on all 9 jobs.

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

### Real-machine check on macOS (2026-11-29)

Run at `bce99c7` on **macOS 13.7.8 Ventura (22H730), Intel x86_64**, Node **22.23.5** (a tarball
install in `~/.local/opt`, not on `PATH`), Discord desktop stable, Claude Code 2.1.331 inside the
Claude desktop app. Codex and Antigravity configs were present, their binaries were not.

| Check | Result |
|---|---|
| `npm test` | **38 passed, 0 failed, 2 skipped** (the two `/proc` PID-reuse tests are Linux-only), 15 s |
| `ai-presence demo` (fake Discord) | all 7 steps show the expected card |
| `ps` snapshot on the real process table | 572 rows parsed, start times match `process.uptime()` |
| Owner detection from a real hook context | resolved the bundled `claude` binary of the Claude desktop app as owner, alive check true |
| Install into a temporary home seeded with the real `~/.claude/settings.json` and `~/.codex/config.toml` | hooks registered for all three tools; second run changes nothing; the existing `claude-code-discord-presence` hooks are reported as a conflict |
| `install --migrate` (temporary home, then the real home) | legacy hooks removed after a backup, its `disable` ran (`"enabled": false`), its LaunchAgent reported; `doctor` all OK afterwards |
| Real Discord, direct `SET_ACTIVITY` with the built-in Claude and Codex application IDs | accepted; Discord reports the activity names `ClaudeCode` and `Codex`; clearing works |
| `demo --live` against real Discord, 20 s per step | all 7 steps correct, including the app-ID switch to Antigravity (generic app) and back |
| Real install, first hook from Claude Code | daemon started on demand, connected to Discord, card `Claude Code · <project> \| Running commands · … tokens · ~$…` with model and effort in the tooltip |

Findings:

- **`demo --live` at the default 1.5 s per step shows stale cards** for steps 5 and 6 (pin and
  fallback). Against real Discord the daemon keeps the 4 s publish throttle and reconnects when the
  application changes, so the status read 1.5 s later still shows the previous card. The plugin is
  correct; the demo step is too short for live mode.
- **Node in `~/.local/opt/node*/bin` is not in the installer's search list** (Homebrew, nvm, volta,
  fnm, asdf). The CLI install works when started with that Node; the `.command` installer may not
  find it.
- **Hooks store the versioned `process.execPath`.** Removing that Node version breaks the hooks
  until `install` is run again with the new one.
- **`parsePs` splits the executable at the first space**, so a binary under
  `Application Support` gets `comm = "Application"`. Owner matching still works through `args`.

### Real-machine E2E check on Windows (2026-12-19)

Run at `7ecf56b` (`1.1.4`) on **Windows 11**, **Node.js v26.12.1**, real Discord desktop client:

| Check | Result |
|---|---|
| Direct Discord IPC (`DiscordIPC` + `presence.build`, 20 s hold + clear) | **PASS** — connected to `\\?\pipe\discord-ipc-0`, `SET_ACTIVITY` returned full payload (`ClaudeCode` `1574164973779681400`, `type: 3`, `mp:external/...` asset URLs for `claude.png` & `state-working.png`, start timestamp), cleared with `null` after 20 s and closed cleanly (`exit 0`) |
| Live background daemon (`ai-presence status`, pid 38612, v1.1.4) | **PASS** — connected to Discord, tracking live `antigravity` session (`project=ai-presence`) alongside `claude` and `claude-chat` sessions |
| Visual profile card on real Discord | **PASS** — showed `Ogląda ClaudeCode` (generic app `1574164973779681400`), `Antigravity · ai-presence`, `Using tools · 163k tokens`, Antigravity logo + green `Working` badge, and live elapsed timer (`2:03`) |

Notes:
- With the production daemon actively publishing Antigravity via `DEFAULT_APPS.generic` (`1574164973779681400`), a parallel test using the same `application_id` is overwritten on the profile card whenever the live session updates; pausing the daemon (`ai-presence pause 1`) avoids contention during standalone tests.
- In sandboxed terminal environments on Windows, named pipes (`\\?\pipe\discord-ipc-*` and `\\.\pipe\ai-presence-*`) are isolated and fail with `ENOENT` / show `not running` until run unsandboxed.

## 4. Not verified here (honest list)

- **A real Discord client on Linux.** On macOS (see above) and Windows (#2) the real client was
  verified. On Linux all Discord traffic went to `src/fake-discord.js`, which speaks the same framing.
- **A real Antigravity CLI (`agy`).** Its payloads and hook formats come from the reference
  implementations above and are covered by fixtures. A real **Codex** CLI
  (0.171, bundled with Codex Desktop) was verified on Windows (#2), including the hook trust hashes.
- **Windows on a real machine: verified since 2026-11-29** (Windows 11, Node in `C:\Program Files`,
  real Discord, Claude Code 2.1.332, Codex CLI 0.171; installer 1.0.0 → 1.0.2 → 1.0.3; see #2). Before
  that, only the code paths were known to exist (`ps` parser is unit-tested; Windows uses named pipes,
  CIM process query, 8.3 short paths for agy, and a PowerShell `commandWindows` for Codex). The test
  suite skips its Unix-socket scenarios on Windows. CI (ubuntu/macos/windows ×
  Node 18/20/22) passes on all 9 jobs since `8ccd807`; that runs the unit and install tests on all three, and the Unix-socket scenarios on Linux and macOS.
- **Antigravity desktop: verified on a real machine since 2026-12-01** (by Raxu14: Windows 11,
  ai-presence 1.1.3, the real desktop app, real Discord, an own Discord application). The card shows
  Thinking, Using tools, Waiting for input and Idle with real token counts; see the README screenshots
  (#13). Still open there: the cards show no project name ("Using Antigravity"), the plan and limits
  in the tooltip were not checked, and macOS was not tried. The local API stays undocumented. The
  Antigravity CLI token lookup through the server is still a guess at shared infrastructure; if it
  does not apply, agy shows no tokens, as before.
- **Shared Discord application for Antigravity.** There is no built-in one yet. Raxu14's own
  application works through `ai-presence set-app antigravity <id>`; without one, the card uses the
  generic application and its text still names Antigravity.
- **Card images** are loaded from `https://raw.githubusercontent.com/MarcelBaka/ai-presence/main/assets`.
  They appear once the repository is published under that name (or change `assetBaseUrl`). The
  images in `assets/` are the tools' own logos (Claude Code, Claude, ChatGPT, Codex, and the Google
  sparkle for Antigravity), used only to name the tool; trademarks of their owners.
