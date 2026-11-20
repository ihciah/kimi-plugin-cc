---
name: {{provider}}:result
description: Fetch the final output of a completed {{Agent}} session. Supports verbose activity log.
argument-hint: [<session-id>] [--raw] [--verbose]
allowed-tools: [Bash]
---

# /{{provider}}:result

> Retrieve the output from a finished {{Agent}} job.

## Usage

```
/{{provider}}:result
/{{provider}}:result <session-id>
/{{provider}}:result <session-id> --raw
/{{provider}}:result <session-id> --verbose
```

## Process

1. **Determine session ID**
   - If omitted, use the most recent {{Agent}} session for this repo (tracked under `.kimi/`).

2. **Fetch output**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} result --session-id <id> [--raw]")
   ```

3. **Verbose mode**
   - If `--verbose`, parse the JSONL stream to build an activity log:
     - Files read
     - Files written
     - Shell commands executed
     - Web searches performed
   - Display as a structured table.

## Notes

- If session is still running, note that and suggest `/{{provider}}:status`.
- `--raw` outputs the full JSONL stream for debugging.
