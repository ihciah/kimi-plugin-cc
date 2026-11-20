---
name: codex:crank-batch
description: Dispatch multiple tasks in dependency-respecting waves with parallel safety.
argument-hint: <glob> [--max-parallel N] [--force-dispatch] [--skip-preflight]
allowed-tools: [Bash, Read, Write, Edit, Task]
---
<!-- Generated from templates/commands/crank-batch.md by `npm run gen:commands` — edit the template, not this file. -->

# /codex:crank-batch

> Run a batch of tasks with automatic wave scheduling — parallel where safe, sequential where paths overlap.

## Usage

```
/codex:crank-batch tasks/T-*.md
/codex:crank-batch tasks/T-*.md --max-parallel 2
/codex:crank-batch tasks/T-*.md --force-dispatch --skip-preflight
```

## Process

1. **Run the batch via the broker** — it reads the matching specs, builds the wave graph (topological order for deps, overlap detection for `touches_paths`), dispatches each wave as background Codex cranks (parallel within a wave, sequential across waves) and waits for them:
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex batch '<glob>' [--max-parallel N] [--force-dispatch] [--skip-preflight]")
   ```
   Quote the glob so the shell does not expand it.
2. **Collect results** — the last JSON line is the batch report with per-session outcomes; render it as a table.

## Safety

- Tasks with overlapping non-doc `touches_paths` never run in the same wave
- `--max-parallel` caps concurrency (default: 4)
- Preflight gates run before each dispatch unless `--skip-preflight`
