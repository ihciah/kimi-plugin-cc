---
name: {{provider}}:crank-next
description: Dispatch the single highest-priority ready task whose dependencies are satisfied.
argument-hint: [--force-dispatch] [--skip-preflight]{{^zcode}} [--model <model>]{{/zcode}}
allowed-tools: [Bash, Read, Write, Edit, Task]
---

# /{{provider}}:crank-next

> Pick and run the next ready task from the backlog.

## Usage

```
/{{provider}}:crank-next
/{{provider}}:crank-next --skip-preflight
{{^zcode}}
/{{provider}}:crank-next --model {{exampleModel}}
{{/zcode}}
```

## Process

1. **Scan `tasks/` for specs with `status: ready`**
2. **Select highest priority (P0 > P1 > P2)** whose `depends_on` are all completed
3. **Dispatch via broker** with preflight + origin-state gates (steps 1–3 are one call):
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} next [--tasks-dir <dir>] [--force-dispatch] [--skip-preflight]{{^zcode}} [--model <model>]{{/zcode}}")
   ```
4. **Return session ID** and task summary

## Notes

- If no tasks are ready, exits with message "No ready tasks"
- Honors `--force-dispatch` and `--skip-preflight` overrides
