# AI Presence

**One Discord Rich Presence for all your AI coding agents.** Install once and Discord shows which
agent you are using right now (**Claude Code**, **Codex**, **Antigravity CLI** or the **Antigravity desktop app**), the project,
what the agent is doing, how long the session has run, and (where the agent records it) the real
token usage and an estimated cost.

| Claude Code | Claude desktop app (`ai-presence chat on`) | Antigravity desktop app |
|---|---|---|
| ![Discord card for Claude Code: "Claude Code · webshop", "Editing files · 125k tokens · ~$0.93", session timer](docs/screenshots/card-claude-code.png) | ![Discord card for the Claude desktop app: "Using Claude", "Chatting", session timer](docs/screenshots/card-claude-chat.png) | ![Discord card for the Antigravity desktop app: "Using Antigravity", "Thinking · 23k tokens", session timer](docs/screenshots/card-antigravity.png) |

The card shows the agent and project, what it is doing, the real token usage and an estimated
cost, and a session timer that never resets. The Claude screenshots are from the Discord desktop
app on macOS (Polish UI: "Ogląda" = "Watching"), the Antigravity ones are from Windows 11 (English
UI, light profile theme).

More Antigravity desktop states:

| Using tools | Waiting for input | Idle |
|---|---|---|
| ![Discord card for Antigravity: "Using tools · 23k tokens"](docs/screenshots/card-antigravity-using-tools.png) | ![Discord card for Antigravity: "Waiting for input · 34k tokens"](docs/screenshots/card-antigravity-waiting.png) | ![Discord card for Antigravity: "Idle · 34k tokens"](docs/screenshots/card-antigravity-idle.png) |

Switch to Codex in another terminal and send a prompt, and the card follows you. An agent that
keeps working in the background does not take the card back. Close everything and the card
disappears.

- **One install, every agent.** Hooks go into all three tools. They do nothing until that tool runs,
  so you can install an agent later.
- **One background process.** It starts on demand from the first hook and exits by itself after
  30 minutes without sessions. No autostart, no server, no account and no bot token. It needs
  **zero npm dependencies**.
- **Built on official interfaces.** It uses Claude Code hooks, Codex hooks and Antigravity CLI hooks.
  Token usage comes from the transcripts each tool already writes.
- **Private.** Only the tool name, project name (which you can alias or hide), a coarse activity
  ("Editing files"), the token count, the cost and the timer reach Discord. Prompts, code, file
  names, commands, URLs and paths never leave your machine.

> Not affiliated with Anthropic, OpenAI, Google or Discord. The card shows each tool's logo only to
> name the tool; the logos and names are trademarks of their owners.

## Capabilities by agent

| | Claude Code | Codex (CLI / IDE / app) | Antigravity CLI (`agy`) | Antigravity desktop (IDE) |
|---|---|---|---|---|
| Integration | hooks in `~/.claude/settings.json` | hooks in `~/.codex/hooks.json` | hooks in `~/.gemini/config/hooks.json` | local language server, read-only (no hooks exist) |
| One-time step after install | restart open sessions | trust the hooks once in the Codex CLI ("Trust all and continue") | check `/hooks` lists `ai-presence` | none (login item added automatically) |
| Session start / end | ✅ SessionStart / SessionEnd | ✅ SessionStart / SessionEnd | ✅ SessionStart; end by process exit | ✅ app running / closed |
| Prompt detected (moves the card) | ✅ UserPromptSubmit | ✅ UserPromptSubmit | ✅ first PreInvocation of a turn (read from the transcript) | ✅ new user step; opening a conversation also counts |
| Live activity (editing, running, reading…) | ✅ before each tool (PreToolUse) | ✅ before each tool (PreToolUse) | ✅ when the model asks for tools (PostInvocation); PreToolUse is deliberately **not** used, see below | ✅ current step type |
| Waiting for input | ✅ Stop | ✅ Stop | ✅ Stop | ✅ |
| Needs approval | ✅ Notification `permission_prompt` | ✅ PermissionRequest | ❌ no hook signal | ✅ step waiting |
| Real token usage | ✅ transcript, dedup by `message.id`, subagents included | ✅ rollout `token_count`, totals differenced, dedup by `response_id` | ⚠️ only when the local Antigravity server knows the conversation, otherwise **none shown** (never estimated) | ✅ per-response usage from the server |
| Estimated cost | ✅ API list prices | ✅ API list prices | ❌ | ❌ (no public price list); weekly limit % and plan in the tooltip instead |
| Model on the card | ✅ | ✅ | ✅ (`modelName`) | ✅ |
| Crash detection (no end event) | ✅ owner PID + start time | ✅ | ✅ | ✅ server process |

The timer starts when the session opens and survives Discord restarts, daemon restarts and
`/clear` (the same process keeps its timer). A resumed session that runs in a new process starts a new timer.

### Antigravity desktop

The Antigravity desktop app (IDE) has no hooks. Its own language server runs locally and publishes
its port in `~/.gemini/antigravity/daemon/hub_*.json`, and AI Presence reads it with read-only
calls on `127.0.0.1`: which conversation is running, the last steps, the project name, the real
token usage, the model, the plan name and the weekly / 5-hour limits. Because nothing starts the
background process from the app, the installer adds a **login item** (`--resident` mode) when
the Antigravity desktop app is installed (its executable is found, or it is running) (`ai-presence autostart on|off`). The local API is undocumented: if
an Antigravity update changes it, the desktop card disappears (no guessing) and `doctor` says so.
This part is adapted from [Raxu14/antigravity-discord-presence](https://github.com/Raxu14/antigravity-discord-presence)
(MIT). `install --migrate` turns that plugin off (`"enabled": false` in its config).

### Claude and ChatGPT desktop (optional)

`ai-presence chat on` also shows the **Claude** and **ChatGPT** desktop apps, as
`Using Claude` / `Using ChatGPT` · **Chatting** with a timer. These apps have no hooks and expose
nothing about the conversation, so AI Presence only checks **which app owns the window in
front**: process name and path, read locally, never window titles or what you write. No project,
model or tokens are shown.

- The app comes to the front: the card moves to it, like a prompt does. It goes to the
  background: "In the background". After `chatIdleMinutes` (5) in the background the chat session ends.
- **Claude desktop also hosts Claude Code.** Its window counts as Claude Code, not chat, while you
  prompted a Claude Code session of the desktop app within `chatCodeGraceMinutes` (10), and for as
  long as such a session is working on a task.
- The browser versions (claude.ai, chatgpt.com) are not detected; that would need a browser extension.
- Windows: one small PowerShell helper reads the foreground window. macOS: `lsappinfo` (no
  permission needed). Linux: not supported. `chat on` adds a login item, because the background
  process must keep running without agent sessions. `chat off` removes it again.
- The card shows "Watching AI Presence" until you set your own Discord application (see *Discord applications*).

## Install

Requirements: **Node.js 18+**, the **Discord desktop app** (the browser version has no local RPC),
and at least one of the agents. Supported platforms are macOS, Linux and Windows.

**Easiest: download the installer** from the
[latest release](https://github.com/MarcelBaka/ai-presence/releases/latest) (install
[Node.js 18+](https://nodejs.org) first):

- **Windows:** `ai-presence-<version>-windows.zip` → Extract All → double-click `install-windows.cmd`
  (SmartScreen: **More info** → **Run anyway**).
- **macOS:** `ai-presence-<version>-macos.zip` → unzip → double-click `install-macos.command`
  (the first time: right-click → **Open** → **Open**).
- **Linux:** `ai-presence-<version>-linux.zip` → unzip → `bash install-linux.sh`.

The installer finds Node (also Homebrew, nvm, volta, fnm, asdf), installs, offers to turn off other
Discord presences it finds, optionally asks for your Antigravity Discord Application ID, and runs
`doctor`. The scripts are not code-signed; they only run `node bin/ai-presence.js install` from the
unzipped folder. Checksums: `SHA256SUMS.txt` in the release.

**Or from the command line:**

```bash
git clone https://github.com/MarcelBaka/ai-presence.git
cd ai-presence
node bin/ai-presence.js install
```

The installer:

1. copies the app to `~/.ai-presence/app`, so the clone can be deleted afterwards,
2. adds our hooks to Claude Code, Codex and Antigravity. Other hooks and settings are never
   changed. Each file is backed up to `~/.ai-presence/backups/` before it changes. A file it cannot
   parse is left untouched and reported. Running the installer again changes nothing.
3. **detects other Discord presences** (for example `claude-code-discord-presence` and
   `codex-discord-presence`) that would fight over the card, and reports them.

To replace those older presences in one go:

```bash
node bin/ai-presence.js install --migrate
```

`--migrate` removes their hook entries, after a backup, and runs their own `disable` command so they
release the card. Their files stay in place, so you can uninstall them later with their own
uninstallers. Login items of other presences are listed so you can remove them.

Then:

- **Claude Code:** restart open sessions.
- **Codex:** start the Codex CLI in a terminal (`codex`) once and choose **Trust all and continue**
  on the "Hooks need review" screen (or open `/hooks` and trust the **AI Presence** entries).
  Until then Codex skips the hooks without any message. `ai-presence doctor` checks the trust
  stored in `~/.codex/config.toml` and says which hooks are not trusted.
- **Antigravity CLI:** run `/hooks` in `agy` and check that `ai-presence` is listed. agy runs hook
  commands without a shell and splits them on spaces, so the path of Node and of
  `~/.ai-presence` must not contain spaces. The installer warns and skips agy if they do. On
  Windows it uses the 8.3 short path.

Check everything with:

```bash
node ~/.ai-presence/app/bin/ai-presence.js doctor
```

To try it without any agent: `node bin/ai-presence.js demo` plays a scripted Claude → Codex →
Antigravity session through the real pipeline against a local fake Discord. `demo --live` sends
it to your real Discord.

## Which session is shown

Rules, first match wins:

1. **Pinned.** `ai-presence pin claude|codex|antigravity` pins a tool. `pin current` or
   `pin <session-key>` pins one session. If a pinned session ends, the card falls back
   automatically and the pin is cleared.
2. **Latest user interaction.** This is a prompt you sent, a session you opened, resumed or
   cleared, or an approval you answered. Only *your* actions move the card. An agent's own tool
   calls never take it from another session. Just opening a session does not take the card from a
   project whose agent is working; sending a prompt does.
3. **Latest prompt.**
4. **Fallback.** The card stays on the session shown now while it is alive. Otherwise it goes to the
   most recently active session, then the most recently opened one.

Equal timestamps keep the current session, so the card does not flicker. A session is dropped when
its owner process is gone. The process is identified by PID **and start time**, so a recycled PID
never keeps a dead session alive. A session whose owner cannot be identified expires after 4 hours
without any sign of life.

The card states are **Working** (with the activity), **Waiting for input**, **Needs approval** and
**Idle** (waiting for more than 15 minutes, configurable).

## Commands

```
ai-presence status               what is shown and why
ai-presence sessions [list]      the open sessions (* = shown), keys for pin <session>
ai-presence doctor               check everything that can prevent the card from showing
ai-presence pin <tool|session|current> / unpin
ai-presence pause [minutes] / resume
ai-presence enable / disable
ai-presence alias <project-folder> <name>   ai-presence hide <project-folder>   ai-presence project off
ai-presence set-app <tool> <discord-application-id|default>
ai-presence chat on|off          also show the Claude / ChatGPT desktop apps (optional)
ai-presence start / stop / logs / demo [--live]
ai-presence install [--migrate] [--tools=claude,codex] / uninstall [--keep-config]
```

(After installing, the command is `node ~/.ai-presence/app/bin/ai-presence.js`. Add an alias if you
like.)

## Configuration

`~/.ai-presence/config.json`. Only the keys you want to change are needed.

| Key | Default | |
|---|---|---|
| `showProject` | `true` | show the project (git root folder name) |
| `aliases` / `hiddenProjects` | `{}` / `[]` | rename or hide projects |
| `showActivity` / `showTokens` / `showCost` / `showModel` | `true` | parts of the card |
| `tokenCount` | `"no_cache_read"` | `all`, `no_cache_read` (input + cache writes + output) or `output` |
| `activityType` | `"watching"` | `watching` (default: shown next to the VS Code Discord extension *vscord*, which uses `playing`), `playing`, `listening` or `competing` |
| `idleAfterMinutes` | `15` | show "Idle" after waiting this long |
| `applications` | built-in | Discord application per tool (see below) |
| `assetBaseUrl` | repo `assets/` | where the card images are loaded from (`"none"` disables images) |
| `exitAfterIdleMinutes` | `30` | the background process exits after this long without sessions |
| `chatApps` | `false` | Claude / ChatGPT desktop detection (`ai-presence chat on|off`) |
| `chatIdleMinutes` | `5` | a chat session ends after this long in the background |
| `chatCodeGraceMinutes` | `10` | Claude desktop counts as Claude Code while you prompted it there this recently (or it is working) |
| `images` | bundled | your own image URL per tool, e.g. `{"claude": "https://…/my.png"}` (only on your card) |

### Discord applications

Discord shows the *application name* after "Watching"/"Playing". So each tool uses its own application, and
the daemon reconnects with the right application ID when the shown tool changes. Claude Code and Codex
have built-in applications. Antigravity and the chat apps use the generic *AI Presence* application,
so their card shows "Watching AI Presence" and the text names the tool ("Antigravity · project").
To get "Watching Antigravity" instead, create an application named *Antigravity* at
<https://discord.com/developers/applications> and run
`ai-presence set-app antigravity <application-id>`.
The same goes for the chat apps: create applications named *Claude* and *ChatGPT* and run
`ai-presence set-app claude-chat <id>` / `ai-presence set-app chatgpt <id>`.

## Uninstall

```bash
node ~/.ai-presence/app/bin/ai-presence.js uninstall
```

This removes only our hook entries, the app and its state. Your other hooks and settings stay as
they were. Backups of every config file we ever changed are kept in `~/.ai-presence/backups/`.

## Adding another agent

Every agent is one adapter module that turns its native hook payload into the common event format.
The daemon, selection, Discord card and installer are shared. See
[docs/adapters.md](docs/adapters.md).

## Known limits

- **Antigravity CLI: token count only via the local server.** agy writes no readable usage. Tokens
  are shown only if the Antigravity language server answers for that conversation id. That is
  untested with a real agy, so it may never apply. Otherwise none are shown; nothing is estimated.
- **Antigravity desktop relies on an undocumented local API.** It is read-only, and the card goes
  away rather than guessing when the API changes.
- **Antigravity activity shows when the model asks for tools.** We do not register `PreToolUse`.
  An agy `PreToolUse` hook must return a decision, and agy treats "allow" as auto-approval, which
  would silently skip your permission prompts.
- **Antigravity "needs approval" is not shown.** agy exposes no hook for it.
- **Codex desktop/IDE.** Several threads can share one app-server process. A thread that you leave
  open stays a live session until the app closes it.
- **Linux Discord via Flatpak/Snap** is supported through the usual socket locations
  (`$XDG_RUNTIME_DIR/app/com.discordapp.Discord`, `snap.discord`, Vesktop).
- **WSL**, with Discord on the Windows side, is not supported.

See [REPORT.md](REPORT.md) for what was verified, how and with which versions.
