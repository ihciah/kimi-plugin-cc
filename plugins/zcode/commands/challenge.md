---
name: zcode:challenge
description: Run an adversarial review that questions design decisions, trade-offs, and hidden assumptions. Read-only.
argument-hint: [--base <ref>] [--background] [focus text]
allowed-tools: [Bash, Read, Task]
---
<!-- Generated from templates/commands/challenge.md by `npm run gen:commands` — edit the template, not this file. -->

# /zcode:challenge

> Steerable adversarial review. Pressure-test assumptions and challenge the chosen approach.

## Usage

```
/zcode:challenge
/zcode:challenge --base main
/zcode:challenge --background look for race conditions and question the caching design
```

## Process

1. **Dispatch to ZCode** — pipe template + optional focus text + branch diff on
   stdin (`--prompt-file -`); never inline the diff into `--prompt '...'`.
   ```
   Bash("{ cat \"${CLAUDE_PLUGIN_ROOT}/prompts/challenge.md\"; echo; echo '## Focus'; echo '<focus text or none>'; echo; echo '## Diff under review'; echo; git diff <ref>...HEAD; } | node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider zcode dispatch --prompt-file - --role explore --mode challenge [--background]")
   ```
   - Uses the `explore` role (read-only, enforced by ZCode's `plan` permission mode).
   - If the diff is empty, stop and say there is nothing to challenge.

2. **Read the result**
   - The broker validates the output against the challenge schema (one correction retry).
   - Render findings grouped by severity, each with its `topic` and suggested `alternative`.

## Output

```json
{
  "summary": "string",
  "findings": [
    {"severity": "warning", "topic": "concurrency", "message": "...", "alternative": "..."}
  ]
}
```

## Notes

- Read-only. Does not fix code.
- Use before shipping to pressure-test design choices.
