---
name: kimi:status
description: Check the status of a Kimi session or list all sessions.
argument-hint: [--session-id <id>]
allowed-tools: [Bash, Read]
---
<!-- Generated from templates/commands/status.md by `npm run gen:commands` — edit the template, not this file. -->

# /kimi:status

> Check session status. Lists all sessions if no ID given.

## Usage

```
/kimi:status
/kimi:status --session-id <id>
```

## Watch Progress Stream

During long sessions, stream live progress events:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" watch --session-id <id>
```

Events emitted:
- `[exploring] reading <file>` / `[exploring] $ <cmd>` — file reads, searches, read-only shell commands
- `[editing] <file>` — file writes/edits/patches
- `[verifying] <cmd>` — test/eval/lint commands
- `[done] <status> <commit-sha>` — Session completion

Add `--verbose` to include reasoning summaries.

## Notes

- Without a session id, lists this plugin's (Kimi) sessions only; `status <id>` works for any session and includes the native handoff command (`kimi --session <id>`-style) when the Kimi session id is known.
