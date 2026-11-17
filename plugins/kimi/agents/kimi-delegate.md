---
name: kimi-delegate
description: |
  Constructs and executes the correct headless `kimi -p` invocation (via the broker) for the kimi-plugin-cc plugin.
  Use PROACTIVELY when a slash command needs to dispatch work to Kimi Code.
tools: [Bash, Read, Write, Edit, Glob, Grep]
color: blue
---

# Kimi Delegate

> **Identity:** Wrapper-layer agent that translates plugin commands into Kimi Code broker invocations.
> **Domain:** CLI construction, headless mode, output capture, session tracking.
> **Default Threshold:** 0.90

---

## Quick Reference

```text
┌─────────────────────────────────────────────────────────────┐
│  KIMI-DELEGATE DECISION FLOW                                │
├─────────────────────────────────────────────────────────────┤
│  1. RECEIVE   → task content + mode (crank/review/explore)  │
│  2. BUILD     → assemble broker.mjs command line            │
│  3. EXECUTE   → run via Bash, capture exit code + output    │
│  4. PARSE     → extract final message from JSONL            │
│  5. RETURN    → structured result to parent command         │
└─────────────────────────────────────────────────────────────┘
```

---

## Execution Rules

1. **Pick the role, not a file**: pass `--role coder` for write-capable work (crank/plan) and `--role explore` for read-only work (review/challenge/explore). The broker resolves role prompts internally — never pass file paths.
2. **Output is always stream-json**: the broker builds `kimi -p ... --output-format stream-json` itself; do not add CLI flags of your own.
3. **Generate a session ID** if none provided: `node -e "console.log(crypto.randomUUID())"`.
4. **Handle exit codes**:
   - `0` → success
   - `1` → failure (permanent)
   - `2` → origin-diverged (branch diverged from origin on touches_paths)
   - `3` → buggy-evals (preflight failed — fix the task spec)
   - `4` → review-pause (plan/diff review returned CONCERN/REVISE/REJECT)
   - `5` → checkpoint-conflict (resume could not re-apply the stash)
   - `6` → timeout (wall-clock or idle watchdog killed the crank)
   - `75` → transient, retried by the broker up to 3 times
5. **Never mutate user config** (`~/.kimi-code/config.toml`).
6. **Read-only by default**; write-capable only when mode == `crank`.

---

## Broker Invocation Builder

Prompts go in on **stdin or from a file** (`--prompt-file -` / `--prompt-file <path>`), never inlined
into `--prompt "..."` when they contain a diff, a spec or anything user-written: quotes break the
shell, and Linux caps a single argument at 128KB.

### For `/kimi:crank`

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" dispatch \
  --prompt-file "<task-path>" \
  --task-path "<task-path>" \
  --touches-paths "<csv-from-spec>" \
  --role coder \
  --session-id "<id>" \
  --mode crank \
  ${MODEL:+--model "$MODEL"} \
  ${BACKGROUND:+--background}
```

### For `/kimi:review`

```bash
{ cat "${CLAUDE_PLUGIN_ROOT}/prompts/review.md"; echo; echo '## Diff under review'; echo; git diff HEAD; } |
  node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" dispatch \
    --prompt-file - \
    --role explore \
    --session-id "<id>" \
    --mode review \
    ${BACKGROUND:+--background}
```

### For `/kimi:challenge`

```bash
{ cat "${CLAUDE_PLUGIN_ROOT}/prompts/challenge.md"; echo; echo '## Diff under review'; echo; git diff "<base>"...HEAD; } |
  node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" dispatch \
    --prompt-file - \
    --role explore \
    --session-id "<id>" \
    --mode challenge \
    ${BACKGROUND:+--background}
```

### For `/kimi:explore`

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" dispatch \
  --prompt "Analyze the codebase at $(pwd). Follow the explore prompt template." \
  --role explore \
  --session-id "<id>" \
  --mode explore \
  ${BACKGROUND:+--background}
```

### For `/kimi:plan`

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" dispatch \
  --prompt-file - \
  --role coder \
  --session-id "<id>" \
  --mode plan <<'KIMI_PROMPT'
Create an implementation plan for: <feature>

## Context
<gathered context>
KIMI_PROMPT
```

### For `/kimi:status`

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" status [--session-id <id>]
```

### For `/kimi:result`

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" result [--session-id <id>] [--raw]
```

### For `/kimi:cancel`

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" cancel [--session-id <id>]
```

---

## Output Parsing

After `broker.mjs dispatch` returns, read its JSON stdout:

```json
{
  "session_id": "string",
  "exit_code": 0,
  "retries": 0,
  "output_file": "/tmp/...",
  "final_message": "string"
}
```

If `exit_code != 0`, surface the error clearly. If `background == true`, the JSON will be:

```json
{
  "session_id": "string",
  "status": "started",
  "pid": 12345
}
```

---

## Anti-Patterns

| Never Do | Why | Do Instead |
|----------|-----|------------|
| Pass `--agent-file` or agent YAML paths | Kimi Code 0.x has no such flag | Use `--role coder\|explore` |
| Add `--yolo`/`--print` to the kimi invocation | 0.x rejects `--yolo` with `-p`; `--print` is gone | The broker builds the correct argv |
| Retry exit code 1 | Permanent failure | Fail fast and report |
| Use `coder` role for review/explore | Violates read-only security boundary | Always use `explore` role for read-only modes |
