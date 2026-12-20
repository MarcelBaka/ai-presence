# Changelog

## 1.1.5 – 2026-12-20

- **"Watching AI Presence" instead of "Watching ClaudeCode".** Antigravity, the Claude desktop
  chat and ChatGPT have no Discord application of their own, so their card borrowed the Claude
  Code application and Discord showed "Watching ClaudeCode". They now use a dedicated *AI Presence*
  application; the card text still names the tool. Claude Code and Codex keep their own
  applications, and `ai-presence set-app` still lets you use your own.

## 1.1.4 – 2026-12-03

- **A working project keeps the card.** Opening another session no longer takes the card from a
  project whose agent is working; sending a prompt there does. The Claude desktop app starts a
  session for every project you click on, so the card jumped to projects nobody was using.
- **Chat mode: long tasks no longer turn into "Using Claude".** The Claude desktop window counted as
  Claude Code only for `chatCodeGraceMinutes` after the last prompt, even while the task was still
  running. It now does for as long as a Claude Code session of the app is working.

## 1.1.3 – 2026-11-30

- **README shows real Discord cards.** The ASCII mock-up at the top is replaced by screenshots of
  the Claude Code and Claude desktop cards, taken from the Discord desktop app on macOS
  (`docs/screenshots/`). No code changes; Codex and ChatGPT screenshots will follow.
- `REPORT.md` has a real-machine check on macOS 13 (Intel) with a real Discord client (#1).

## 1.1.2 – 2026-11-29

- **Card images refresh when they change.** Discord caches images by URL, so a new image under the
  same URL never showed (the card kept the old "CC" badge). Image URLs now end in `?v=` plus a short
  hash of the image shipped with the version, so a changed image gets a new URL. Own images set in
  `images` are used exactly as given.
- **Chat mode and the login item:** `doctor` no longer tells you to remove the login item while chat
  apps are on (it checks that it exists instead), `install` gives the right reason for it and re-adds
  it when chat needs it, and starts the resident background process right away, so chat detection
  does not stay off until the next agent event or sign-in.
- **Card images are now the tools' own logos:** the Claude Code pixel mascot, the Claude asterisk,
  ChatGPT (white on black), the Codex cloud and the Google sparkle for Antigravity. They replace
  the 1.1.0 icons. Images load from the repository, so existing installs get them without updating.

## 1.1.1 – 2026-11-29

- **Protection against hung background processes.** `install` / `uninstall` end daemons of this
  installation that are still running after "stop" (matched by the full path of its `daemon.js`,
  other node processes are never touched) and say so. A daemon checks every minute that its own
  socket answers with its own pid and exits otherwise; `shutdown` always ends the process within
  3 s. Found on Windows: a 1.0.0 daemon released its pipe on "stop" but kept running.

## 1.1.0 – 2026-11-29

- **Optional Claude and ChatGPT desktop apps** (`ai-presence chat on|off`, Windows and macOS): the
  card shows "Using Claude" / "Using ChatGPT" · Chatting while the app's window is in front. Only
  which app is in front is read (never window titles or content). Claude desktop counts as Claude
  Code while you used Claude Code there in the last `chatCodeGraceMinutes` (10).
- **New card icons** (original designs, no vendor logos): Claude Code (terminal), Claude (chat
  bubble), ChatGPT (chat bubble).

## 1.0.3 – 2026-11-29

- The installers ended with the old "Codex: open /hooks once" hint; they now say to choose
  "Trust all and continue" in the Codex CLI, like `install` and `doctor`.

## 1.0.2 – 2026-11-29

The remaining problems from the first real Windows test (#2).

- **Antigravity desktop is detected by its installed app, not by `~/.gemini/antigravity`.** A
  leftover data folder made `install` add a login item and `doctor` say "installed" on machines
  without the app. A login item that was added automatically is removed again on the next
  `install` when the app is not found; `--autostart` / `ai-presence autostart on|off` stay as chosen.
- **`doctor` checks that Codex trusts our hooks** (the hashes in `~/.codex/config.toml`) and says
  how to trust them. Before, untrusted hooks were skipped by Codex silently while `doctor` said OK.
  `install` now says the trust must be given in the Codex CLI ("Trust all and continue").
- `install --migrate` also removes the Codex trust entries of hooks that no longer exist (e.g. the
  old presence's `interrupt` hook) and moves the login items of old presences (e.g.
  `Claude Code Discord Presence.vbs`) to the backups folder. Both with a backup.
- `status` shows the model from the transcript (Claude Code's hooks do not carry it).
- New `ai-presence sessions [list]`.
- `demo` no longer prints an empty `|` field.
- Tests: every test now runs in a fully isolated home; the 1.0.1 test of `NOT INSTALLED` removed
  the real Windows login item of the machine running the tests.

## 1.0.1 – 2026-11-29

- **Windows: Antigravity hooks are installed again when Node.js or the user profile is in a
  folder with spaces** (e.g. `C:\Program Files\nodejs`). The 8.3 short-path lookup passed its
  quotes to `cmd.exe` in a form cmd does not understand, so every such path was rejected (#2).
- Antigravity hooks written with 8.3 short paths are recognised as ours by `doctor`, reinstall
  and uninstall.
- `install` lists a tool it could not set up as `NOT INSTALLED: …` with the reason, and `doctor`
  shows that reason instead of suggesting `ai-presence install` again.

## 1.0.0 – 2026-11-28

First release.

- One Discord Rich Presence for **Claude Code**, **Codex**, **Antigravity CLI** and the
  **Antigravity desktop app**: the card follows the agent you are using.
- One background process started on demand by the agents' official hooks (Antigravity desktop:
  a login item, because the app has no hooks).
- Session selection: pinned → your latest interaction → latest prompt → fallback; agents working in
  the background never take the card. Crash detection by process PID + start time.
- Real token usage (Claude transcript, Codex rollout, Antigravity local server) with deduplication,
  estimated cost at API list prices; never estimated from text.
- Installer for all three agents with backups, idempotent re-runs, conflict detection and
  `--migrate` from claude-code-discord-presence, codex-discord-presence and
  antigravity-discord-presence. Clean uninstall.
- `status`, `doctor`, `pin`, `pause`, `alias`, `hide`, `set-app`, `autostart`, `demo`.
- Tested on Linux, macOS and Windows (Node 18, 20, 22) in CI.
