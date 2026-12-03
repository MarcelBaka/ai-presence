# Writing an adapter

An adapter connects one AI agent to AI Presence. It is one CommonJS module in `src/adapters/`,
registered in `src/adapters/index.js`. Everything else is shared: the hook entry point, the inbox,
the daemon, session selection, the Discord card and the installer.

```
agent hook ──► node ~/.ai-presence/app/src/hook.js <tool> <NativeEvent>
                 │  adapter.parse(event, stdinJson)   → partial event
                 │  owner process lookup (pid + start time)
                 │  schema.normalize()               → common event, metadata only
                 ▼
          ~/.ai-presence/state/inbox/*.json ──► daemon ──► registry ──► select ──► Discord
                                                   └── adapter.usage().create(transcript)
```

## The module

```js
module.exports = {
  id: 'mytool',               // short id, used on the command line of the hook
  displayName: 'My Tool',     // shown on the card
  EVENTS: [...],              // native hook events the installer registers
  parse(nativeEvent, input),  // → { type, sessionId, cwd?, transcript?, model?, activity?, turn?, source? } | null
  hookOutput(nativeEvent),    // exact stdout the agent requires ('' for most, '{}' for agy)
  ownerMatch(row),            // row = { pid, ppid, comm, args, start }: is this the agent process?
  install: {
    configFile(),             // where the agent reads hooks from
    applyHooks(data, cmd),    // pure: returns new config with our hooks (idempotent, foreign hooks untouched)
    removeHooks(data, { legacy }),
    inspect(data),            // → { ours: [events], legacy: [{ name, events }] }  (conflict detection)
    isOurs(handler),
  },
  usage: () => ({ create(transcript) { return { poll() {}, totals(sinceMs, countMode, fallbackModel) {}, lastWrite: 0 }; } }),
};
```

### Event types (`src/schema.js`)

| type | meaning | moves the card? |
|---|---|---|
| `session_start` | a session was opened, resumed or cleared (`source`) | yes (except `compact`, and except when the shown session's agent is working; `clear` always does) |
| `prompt` | the user sent a prompt | yes |
| `thinking` | the model is generating | no |
| `tool` | the agent uses a tool; `activity` is one of `thinking edit read search run web agent plan mcp tool` | no |
| `tool_done` | a tool finished | no (yes if it answers a pending approval) |
| `approval` | the agent waits for the user to approve | no |
| `turn_end` | the agent finished and waits for input | no |
| `cwd` | the working directory changed | no |
| `focus` | the user opened or switched to this session, no state change (Antigravity desktop: the conversation was viewed again) | yes |
| `session_end` | the session closed | (removes it) |

`normalize()` drops everything else. Prompt text, tool inputs, file names and commands never
reach the inbox. Use `categorize(toolName)` from `categorize.js` to map tool names to activities.

### Rules for hooks

- Never block the agent. The hook has a 4 s hard stop, always exits 0 and prints only
  `hookOutput()`.
- Async hooks (`PreToolUse`/`PostToolUse`) can arrive late. Pass a `turn` id when the agent has one,
  so the registry can drop events from a finished turn. Events older than the last state change are
  ignored anyway.
- Do not register hooks whose silence changes the agent's behaviour. For example, agy `PreToolUse`
  needs a decision.

### Token usage

Read only what the agent really recorded and deduplicate by the agent's own response id. Return
`available: false` when nothing is recorded. The card then shows no tokens. Never estimate from
text length.

## The three built-in adapters and their sources

### Claude Code (`claude.js`)
- Hooks: `SessionStart`, `UserPromptSubmit`, `PreToolUse` (async), `PostToolUse` (async),
  `Notification` (`permission_prompt`), `Stop`, `CwdChanged`, `SessionEnd` in `~/.claude/settings.json`.
- Payload: `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `source`, `tool_name`,
  `notification_type`, `new_cwd`, `reason`, `prompt_id`.
- Stdout of SessionStart/UserPromptSubmit is added to Claude's context, so the hook prints nothing.
- Usage: transcript JSONL `assistant` records, deduplicated by `message.id` (one line per content
  block carries the same usage), subagents in `<session>/subagents/*.jsonl`, `<synthetic>` skipped.
- Reference: MarcelBaka/claude-code-discord-presence @ `14bc9bd`.

### Codex (`codex.js`)
- Hooks in `$CODEX_HOME/hooks.json`: `SessionStart` (matcher `startup|resume|clear|fork`),
  `UserPromptSubmit`, `PreToolUse`/`PostToolUse` (async), `PermissionRequest`, `Stop`, `SessionEnd`.
  Each new hook must be trusted once in `/hooks` (Codex CLI: "Hooks need review" → Trust all).
  Trust is `[hooks.state.'<hooks.json>:<event>:<group>:<handler>'] trusted_hash` in
  `config.toml`; `src/codex-trust.js` recomputes the hash so `doctor` can report untrusted hooks.
- Payload: `session_id`, `turn_id`, `tool_name`, `model`, `cwd`, `transcript_path`, `source`.
- Usage: rollout `event_msg/token_count` (`total_token_usage` differenced, so repeated snapshots add
  0) and `token_usage_record` deduplicated by `response_id`. Model and effort come from `turn_context`.
- Reference: MarcelBaka/codex-discord-presence @ `4bb9f1a`.

### Antigravity CLI (`antigravity.js`)
- Hooks in `~/.gemini/config/hooks.json` (not `settings.json`). Top-level keys are hook names. We
  own `"ai-presence"`. `PostToolUse` uses `[{matcher, hooks}]` groups and the other events use flat
  handler lists. `timeout` is in seconds.
- Events used: `SessionStart`, `PreInvocation`, `PostInvocation`, `PostToolUse`, `Stop`.
  **`PreToolUse` is never registered**, because agy treats a hook's "allow" as auto-approval.
- Stdin is camelCase protojson **without an event name**, so the event is on our command line.
  Fields used: `conversationId`, `workspacePaths[0]`, `transcriptPath`, `modelName`, `invocationNum`.
- Stdout is parsed with strict protojson, so we print exactly `{}`.
- agy runs the command without a shell and splits it on spaces. Paths must be bare and space-free.
- No prompt hook: the newest transcript node (`brain/<id>/.system_generated/logs/transcript.jsonl`,
  `USER_INPUT` vs `PLANNER_RESPONSE`) tells a new prompt from a follow-up model call. After
  `PostInvocation`, the `tool_calls` of the newest `PLANNER_RESPONSE` say what runs next.
- No readable token usage, so the card shows none.
- Sources: thedotmack/claude-mem @ `ad682a3` (`src/cli/adapters/antigravity-cli.ts`,
  `src/services/integrations/AntigravityCliHooksInstaller.ts`, verified there against agy 1.2.1–1.4.9),
  and the official page <https://antigravity.google/docs/hooks/> (hook file locations, event list,
  `/hooks`).

### Antigravity desktop (`src/sources/antigravity-desktop.js`, a polled source)
- No hooks exist, so the daemon polls the app's own language server. Its port and a local CSRF
  token are in `~/.gemini/antigravity/daemon/hub_<port>.json`, and only `127.0.0.1` is contacted.
  Connect-JSON POSTs to `exa.language_server_pb.LanguageServerService/<Method>`.
- Read-only methods: `GetAllCascadeTrajectories` (run status, last view time, project id),
  `GetCascadeTrajectorySteps` (last steps → activity / approval), `ReadProject` (project name),
  `GetCascadeTrajectoryGeneratorMetadata` (real per-response `inputTokens`/`outputTokens`, read
  incrementally by offset), `RetrieveUserQuotaSummary` (weekly / 5-hour limits),
  `GetUserStatus` (plan name only; name and email are never read).
- It emits the same events as a hook adapter. `session_start` is dated at the moment the user last
  viewed the conversation, `focus` when they view it again, and `prompt` for a new
  `USER_INPUT` step. So a conversation working in the background never steals the card, and opening
  it does. The owner is the language server process, so the session ends when the app closes.
- When a conversation id is already owned by Antigravity CLI hooks, the source only adds token usage
  for it and sends no state events.
- Started by a login item (`daemon.js --resident`), because the app cannot start the daemon.
- Source: Raxu14/antigravity-discord-presence @ `9cddb3c` (MIT), adapted to the common event model.
