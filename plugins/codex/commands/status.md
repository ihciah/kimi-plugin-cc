---
name: codex:status
description: Check the status of a Codex session or list all sessions.
argument-hint: [--session-id <id>]
allowed-tools: [Bash, Read]
---
<!-- Generated from templates/commands/status.md by `npm run gen:commands` — edit the template, not this file. -->

# /codex:status

> Check session status. Lists all sessions if no ID given.

## Usage

```
/codex:status
/codex:status --session-id <id>
```

## Watch Progress Stream

During long sessions, stream live progress events:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" --provider codex watch --session-id <id>
```

Events emitted:
- `[exploring] reading <file>` / `[exploring] $ <cmd>` — file reads, searches, read-only shell commands
- `[editing] <file>` — file writes/edits/patches
- `[verifying] <cmd>` — test/eval/lint commands
- `[done] <status> <commit-sha>` — Session completion

Add `--verbose` to include reasoning summaries.

## Notes

- Without a session id, lists this plugin's (Codex) sessions only; `status <id>` works for any session and includes the native handoff command (`codex exec resume <id>`-style) when the Codex session id is known.
