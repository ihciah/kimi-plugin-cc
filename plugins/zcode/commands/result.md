---
name: zcode:result
description: Fetch the final output of a completed ZCode session. Supports verbose activity log.
argument-hint: [<session-id>] [--raw] [--verbose]
allowed-tools: [Bash]
---
<!-- Generated from templates/commands/result.md by `npm run gen:commands` — edit the template, not this file. -->

# /zcode:result

> Retrieve the output from a finished ZCode job.

## Usage

```
/zcode:result
/zcode:result <session-id>
/zcode:result <session-id> --raw
/zcode:result <session-id> --verbose
```

## Process

1. **Determine session ID**
   - If omitted, use the most recent ZCode session for this repo (tracked under `.kimi/`).

2. **Fetch output**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider zcode result --session-id <id> [--raw]")
   ```

3. **Verbose mode**
   - If `--verbose`, parse the JSONL stream to build an activity log:
     - Files read
     - Files written
     - Shell commands executed
     - Web searches performed
   - Display as a structured table.

## Notes

- If session is still running, note that and suggest `/zcode:status`.
- `--raw` outputs the full JSONL stream for debugging.
