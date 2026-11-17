# kimi-plugin-cc — Project Context

## Overview

`kimi-plugin-cc` is a Claude Code plugin that bridges Claude Code and the Kimi Code CLI (0.x and 2.x; the legacy Python `kimi-cli` 1.x is rejected), enabling users to:

1. **Review code** with Kimi — adversarial bug hunt (`/kimi:review`), design challenge (`/kimi:challenge`), or an iterative review → Claude fix → Kimi re-verify loop (`/kimi:review-loop`)
2. **Explore codebases** read-only before making changes
3. **Delegate tasks** to Kimi for execution (single, next-ready, or batch waves)
4. **Generate plans** before implementation
5. **Manage background jobs** with status/result/cancel/watch

## Architecture

```
Claude Code ─► slash command ─► broker.mjs ─► dispatch.mjs ─► kimi CLI
                 (.md file)      (args, .env)   runDispatch     (kimi -p, stream-json)
                                                   │
                                   foreground ─────┤──── background
                                   runCrank inline │     spawnSupervisor → `broker supervise`
                                                   │       → the SAME runCrank, detached
```

- `runDispatch` = gates + prompt assembly: resume/checkpoint, origin divergence, preflight, plan review, context/docs/research enrichment (concurrent), role prompt.
- `runCrank` = the crank + every post-run step: exit-75 retry, watchdogs, review schema validation (+1 retry), timeout handling, API validation, diff review, terminal status, auto-commit, task status, external-doc monitoring, telemetry, notification. Foreground and background run the identical pipeline.
- Kimi never commits: the coder role forbids git mutations and the plugin commits per `--auto-commit` (read-only role defaults to `off`).
- The Kimi session id is discovered while a crank runs (`<!-- kimi-plugin-cc session <id> -->` prompt marker matched via `kimi session list --json`), so interrupted cranks stay resumable.
- Command files are named `<name>.md` (no `kimi:` prefix) — Claude Code exposes them as `/kimi:<name>`.
- Commands invoke the broker as `node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs" ...` — never a repo-relative path (the plugin is installed outside the user's project).
- Prompts containing diffs/specs/user text go in via `--prompt-file <path>` or `--prompt-file -` (stdin), never inlined into `--prompt '...'`.
- Review contract (`prompts/review.md`, enforced in `lib/validate-review.mjs`): adversarial, `critical`/`warning` findings need a `scenario`; follow-up rounds return `verification` verdicts. `/kimi:review-loop` chains rounds with `dispatch --continue-session <previous broker session id>`.

## Key Files

| File | Purpose |
|------|---------|
| `plugins/kimi/scripts/broker.mjs` | CLI entry: `.env` allowlist loading, argument parsing/validation, dispatch to handlers |
| `plugins/kimi/scripts/lib/commands.mjs` | Command handlers (status, result, batch, next, doctor, ...) |
| `plugins/kimi/scripts/lib/dispatch.mjs` | The dispatch pipeline (`runDispatch`, `runCrank`, `superviseSession`) |
| `plugins/kimi/scripts/lib/kimi.mjs` | Spawns `kimi` (retry, watchdogs, large-prompt file fallback), transcript parsing, `watch` |
| `plugins/kimi/scripts/lib/kimi-cli.mjs` | CLI detection, argv builder, `kimiBin()` (`KIMI_CLI_BIN`), effort levels |
| `plugins/kimi/scripts/lib/job-control.mjs` | Detached supervisor spawn, cancellation |
| `plugins/kimi/scripts/lib/commit.mjs` | Session-scoped auto-commit (temp index, pre-dirty exclusion, repo lock) |
| `plugins/kimi/scripts/lib/checkpoint.mjs` | Cancel checkpoints (binary patch incl. new files) and restore |
| `plugins/kimi/scripts/lib/state.mjs` | Session meta persistence, liveness, dead-supervisor reconciliation, prune |
| `plugins/kimi/scripts/lib/git.mjs` | Diff capture, origin divergence check |
| `plugins/kimi/scripts/lib/workspace.mjs` | Repo root detection, `.kimi/.session`, `.git/info/exclude` entry for `.kimi/` |
| `plugins/kimi/scripts/lib/paths.mjs` / `exec.mjs` / `flags.mjs` | Shared helpers: data dir, git/exec wrappers, boolean flags |
| `plugins/kimi/scripts/review-gate.mjs` + `lib/review-gate.mjs` | Stop-hook review gate and its runtime toggle |
| `plugins/kimi/roles/*.md` | Role system prompts composed into the head of the `-p` prompt |

## Role Model

Kimi Code 0.x has no `--agent-file` and cannot restrict tools in headless mode, so roles are **prompt contracts**:

| Role | File | Use Case |
|------|------|----------|
| `coder` | `roles/coder.md` | Task execution (`/kimi:crank`, batch, next) and planning (`--mode plan`) |
| `explore` | `roles/explore.md` | Read-only by prompt: reviews, challenges, exploration. The output format always comes from the task prompt (review = `file`/`line`/`scenario`, challenge = `topic`). |

## Session Model

- Sessions live in `~/.kimi-plugin-cc/sessions/<uuid>/`: `meta.json`, `output.jsonl` (kimi transcript), `kimi.log` (kimi stderr), `pid` (supervisor, `"<pid> <epoch_ms>"`), `kimi.pid` (crank), `supervisor.log`, optional `prompt.md` (oversized prompts).
- `meta.pre_dirty_paths` records the user's own uncommitted work at dispatch time; auto-commit and checkpoints never attribute those paths to Kimi.
- The latest session per repo is tracked in `<repo>/.kimi/.session`; per-repo state (warnings, checkpoints, monitors, origin cache) lives under `<repo>/.kimi/state/`. `.kimi/` is added to `.git/info/exclude` automatically.
- A background session whose supervisor died is reconciled to `interrupted` by `status`, `watch`, `batch` and list views.

## Configuration

- Kimi Code config: `~/.kimi-code/config.toml` (`KIMI_CODE_HOME` overrides the dir)
- Plugin data: `~/.kimi-plugin-cc/` (or `KIMI_PLUGIN_DATA`)
- Review gate toggle: `~/.kimi-plugin-cc/review-gate.json` (`broker review-gate --enable|--disable`; no reload needed)
- `.env` (cwd, walking up to the repo root) is **untrusted**: only API keys and numeric/enum tuning vars on the allowlist in `broker.mjs` (`ENV_FILE_ALLOWLIST`) are imported. Command/path vars (`KIMI_NOTIFY_CMD`, `CODEX_CMD`, `KIMI_CLI_BIN`, `KIMI_PLUGIN_DATA`, ...) must come from the real environment.

### Runtime env contract

| Env var | Default | Effect |
|---------|---------|--------|
| `KIMI_PLUGIN_DATA` | `~/.kimi-plugin-cc/` | Root dir for session state |
| `KIMI_CLI_BIN` | `kimi` | The kimi executable used by every spawn site (doctor, cranks, export, review gate) |
| `KIMI_DISPATCH_TIMEOUT_MS` | `2400000` (40m) | Hard wall-clock timeout per crank attempt. On expiry: SIGTERM to the process group, SIGKILL after 2s. |
| `KIMI_IDLE_TIMEOUT_MS` | `300000` (5m) | Idle-output watchdog (transcript bytes or log/transcript mtime count as activity). |
| `KIMI_MAX_COST_USD` | `0` (off) | Live cost-estimate watchdog (`--max-cost` overrides). |
| `KIMI_REVIEW_GATE_TIMEOUT_MS` | `900000` (15m) | One review-gate Kimi check (hooks.json registers the Stop hook with a 960s limit — keep it above this). |
| `KIMI_DEEP_RESEARCH_TIMEOUT_MS` | `1200000` (20m) | Whole Tavily deep-research task (create + poll). |
| `KIMI_HTTP_TIMEOUT_MS` | `60000` (60s) | Each third-party HTTP request (`AbortSignal.timeout`). |
| `KIMI_GIT_FETCH_TIMEOUT_MS` | `30000` (30s) | `git fetch` / `ls-remote` against origin (non-interactive). |
| `KIMI_CODEX_TIMEOUT_MS` | `300000` (5m) | One Codex review (run without a shell; process group killed on expiry). |
| `KIMI_PROMPT_ARG_MAX_BYTES` | `100000` | Prompts larger than this are written to `<session>/prompt.md` and Kimi is told to read it (avoids `E2BIG`). |

All timeout defaults live in `plugins/kimi/scripts/lib/timeouts.mjs` (`timeoutMs(name)`); invalid env values fall back to the default. Never hardcode a timeout elsewhere.

A timeout is **terminal** — never retried (only exit-75 transient errors retry, up to 3x) and never auto-committed under any policy. It resolves with the internal sentinel `TIMEOUT_EXIT_CODE` (124) and surfaces as broker exit code **6** with `status: failed`, `reason: timeout` (or `max-cost`), `timeout_kind: idle|wall-clock|max-cost`, `committed: false` — identically for foreground and background cranks.

### Broker exit codes (`dispatch`)

| Code | Meaning |
|------|---------|
| 0 | ok / dispatched |
| 2 | origin-diverged (origin moved on `touches_paths` since the local branch forked; local-only commits are not divergence) |
| 3 | buggy-evals |
| 4 | review-pause (plan/diff review or api-validation concern) |
| 5 | checkpoint-conflict |
| 6 | timeout (wall-clock, idle-output or max-cost watchdog killed the crank) |

### Batch semantics

`batch` runs waves of background cranks in the same working tree. A wave only holds tasks with disjoint `touches_paths`; a task without `touches_paths` always runs alone. At most `--max-parallel` tasks per wave. Git index writes are serialized by a repo lock (`.kimi/state/git.lock`).

## Testing

- Lint: `npm run lint` (syntax, unused imports, no dynamic builtin imports — zero dependencies)
- Unit tests: `npm test` (Node.js built-in test runner)
- Smoke tests: `npm run smoke` (end-to-end with a temp git repo; `KIMI_SMOKE_FAKE=1` uses a scripted kimi, as CI does)
- CI: GitHub Actions on push/PR to main — ubuntu + macOS × Node 20/22, lint + unit + smoke

## Release Checklist

1. Update version in `package.json`, `marketplace.json`, `plugin.json`, `kimi.plugin.json`
2. Add release notes to `CHANGELOG.md`
3. Run `npm run lint && npm test && KIMI_SMOKE_FAKE=1 npm run smoke`
4. Commit, tag, push
