---
name: zcode:cancel
description: Cancel an active background ZCode session.
argument-hint: [<session-id>]
allowed-tools: [Bash]
---
<!-- Generated from templates/commands/cancel.md by `npm run gen:commands` — edit the template, not this file. -->

# /zcode:cancel

> Terminate a running ZCode background job.

## Usage

```
/zcode:cancel
/zcode:cancel <session-id>
```

## Process

1. **Determine session ID**
   - If omitted, cancel the most recent running session for this repo.

2. **Send cancel via broker**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider zcode cancel [--session-id <id>]")
   ```

3. **Confirm**
   - Report success or "session not running".

## Notes

- Sends SIGTERM, then SIGKILL after 1s if needed.
- Updates session metadata status to `cancelled`.
