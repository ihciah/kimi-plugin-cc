---
name: {{provider}}:cancel
description: Cancel an active background {{Agent}} session.
argument-hint: [<session-id>]
allowed-tools: [Bash]
---

# /{{provider}}:cancel

> Terminate a running {{Agent}} background job.

## Usage

```
/{{provider}}:cancel
/{{provider}}:cancel <session-id>
```

## Process

1. **Determine session ID**
   - If omitted, cancel the most recent running session for this repo.

2. **Send cancel via broker**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} cancel [--session-id <id>]")
   ```

3. **Confirm**
   - Report success or "session not running".

## Notes

- Sends SIGTERM, then SIGKILL after 1s if needed.
- Updates session metadata status to `cancelled`.
