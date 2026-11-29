# Changelog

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
