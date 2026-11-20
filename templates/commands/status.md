---
name: {{provider}}:status
description: Check the status of a {{Agent}} session or list all sessions.
argument-hint: [--session-id <id>]
allowed-tools: [Bash, Read]
---

# /{{provider}}:status

> Check session status. Lists all sessions if no ID given.

## Usage

```
/{{provider}}:status
/{{provider}}:status --session-id <id>
```

## Watch Progress Stream

During long sessions, stream live progress events:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs"{{P}} watch --session-id <id>
```

Events emitted:
- `[exploring] reading <file>` / `[exploring] $ <cmd>` — file reads, searches, read-only shell commands
- `[editing] <file>` — file writes/edits/patches
- `[verifying] <cmd>` — test/eval/lint commands
- `[done] <status> <commit-sha>` — Session completion

Add `--verbose` to include reasoning summaries.

## Notes

- Without a session id, lists this plugin's ({{Agent}}) sessions only; `status <id>` works for any session and includes the native handoff command ({{resumeCmd}}-style) when the {{Agent}} session id is known.
