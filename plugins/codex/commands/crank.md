---
name: codex:crank
description: Delegate a task file to Codex for execution. Write-capable. Supports resume, model override, auto-commit policy, and Codex review hooks.
argument-hint: <path-to-task-md> [--background] [--model <model>] [--resume] [--fresh] [--effort none|minimal|low|medium|high|xhigh] [--max-cost <usd>] [--deep-research] [--docs-provider context7|firecrawl] [--auto-commit on|off|on-clean] [--plan-review] [--diff-review] [--force-dispatch] [--skip-preflight] [--no-context] [--task-path <path>] [--touches-paths <csv>]
allowed-tools: [Bash, Read, Write, Edit, Task]
---
<!-- Generated from templates/commands/crank.md by `npm run gen:commands` — edit the template, not this file. -->

# /codex:crank

> Delegate a task to Codex's coder agent. Captures diff and returns a session ID.

## Usage

```
/codex:crank tasks/T-20260526-build-kimi-plugin-cc.md
/codex:crank tasks/T-20260526-build-kimi-plugin-cc.md --background
/codex:crank tasks/T-20260526-build-kimi-plugin-cc.md --model gpt-5-codex
/codex:crank --resume                # continue latest session for this repo
/codex:crank --fresh                 # start new session, ignore latest
/codex:crank task.md --auto-commit on-clean
/codex:crank task.md --plan-review --diff-review
```

## Process

1. **Validate input**
   - Check that the argument path exists and matches `tasks/T-*.md` pattern.
   - Handle `--resume`: continue the latest repo session natively — the broker passes the stored Codex session id via `codex exec resume <id>`.
   - Handle `--fresh`: ignore the latest session and start clean (`--fresh` and `--resume` are mutually exclusive).

2. **Pre-flight gates**
   - Origin-state check: fetch origin, abort if touched paths diverged (override with `--force-dispatch`).
   - Preflight eval check: run task-spec validator, abort if evals are buggy (override with `--skip-preflight`).
   - Context injection: prepend CLAUDE.md / AGENTS.md / scoped rules (disable with `--no-context`).

3. **Optional Codex review**
   - `--plan-review`: adversarial plan critique before dispatch.
   - `--diff-review`: adversarial diff review before commit.

4. **Read task file**
   ```
   Read(<task-path>)
   ```

5. **Capture pre-run diff**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex diff-capture --session-id <id> --phase pre")
   ```

6. **Dispatch to Codex via broker**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex dispatch \
     --prompt-file <task-path> \
     --role coder \
     --session-id <id> \
     --mode crank \
     --task-path <task-path> \
     --touches-paths <csv-from-spec> \
     [--background] \
     [--model <model>] \
     [--effort none|minimal|low|medium|high|xhigh] \
     [--auto-commit on|off|on-clean]")
   ```
   - `--prompt-file <task-path>` sends the spec itself as the prompt — never inline spec text into `--prompt '...'` (quotes break the shell; big specs exceed the argv limit).
   - Always pass `--task-path` and `--touches-paths` — omitting them silently disables the origin-divergence check, the preflight buggy-evals gate, context injection, research/patterns/deep-research injection, and `--plan-review`.

7. **Capture post-run diff** (foreground only)
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex diff-capture --session-id <id> --phase post")
   ```

8. **Checkpoint recovery**
   - If a session is cancelled, its uncommitted work stays in the working tree and a patch is saved to `.kimi/state/checkpoints/<id>.patch` (new files included).
   - `dispatch --resume` re-applies it when needed (a patch that is already applied counts as restored); manual restore: `node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" --provider codex checkpoint --session-id <id> --restore`.

9. **Surface results**
   - Foreground: final message + diff delta + session ID.
   - Background: session ID + `/codex:status` reminder.

## Notes

- Uses the `coder` role → write-capable, scoped to working directory.
- `--resume` continues the latest repo session natively (`codex exec resume <id>`); `--fresh` starts clean.
- `--effort` sets the reasoning effort for the run (accepts `none`/`minimal`/`low`/`medium`/`high`/`xhigh`; it is passed as `-c model_reasoning_effort=…`, never by editing your config). Without it, crank and plan default to `high`, review and challenge to `xhigh`, explore to `low`.
- Codex runs the crank in its `workspace-write` sandbox (writes confined to the working tree, approvals `never`); network access follows your `~/.codex/config.toml` (`sandbox_workspace_write.network_access`).
- `--max-cost <usd>` kills the crank when its estimated live cost crosses the budget (reason `max-cost`, exit code 6).
- `--deep-research` injects a cited Tavily research brief (async task, polled with a 4-minute cap) before cranking.
- `--docs-provider context7|firecrawl` picks the library-docs source (Context7 default).
- Task spec `external_docs:` lines accept `https://site "instruction"` for a Tavily crawl injected into context.
- The broker flips the task file's `status:` (`in-progress` → `completed`/`failed`) automatically.
- `--auto-commit` policies: `on` (always commit), `off` (never commit), `on-clean` (default: commit only if evals pass on first try).

## Exit codes

The broker returns one of these on `dispatch`:

```
0  ok / dispatched
2  origin-diverged       (local branch diverged from origin on touched paths)
3  buggy-evals           (preflight found broken eval bodies — fix the spec)
4  review-pause          (plan-review, diff-review, or api-validation flagged it)
5  checkpoint-conflict   (resume could not re-apply the stashed checkpoint)
6  timeout               (wall-clock or idle-output watchdog killed a hung crank)
```

**Exit code 6 means the crank timed out.** It hit either the wall-clock cap (`KIMI_DISPATCH_TIMEOUT_MS`, default 40m) or the idle-output watchdog (`KIMI_IDLE_TIMEOUT_MS`, default 5m). A timeout is terminal — it is not retried. The session is marked `status: failed`, `reason: timeout`, and the work is left **uncommitted** so you can inspect the partial diff or resume with `/codex:crank --resume`.
