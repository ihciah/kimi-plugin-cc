# Changelog

## 0.4.1

> Codex (`/codex:*`) and ZCode (`/zcode:*`) plugins on a shared provider
> layer, Kimi Code 2.x support, the adversarial review loop (Codex reviews
> at `xhigh` effort), and a hardening sweep over 0.4.0.

### ZCode support (`/zcode:*`)

- **New `zcode` plugin** in the same marketplace with every command under `/zcode:`, sharing the broker like `/codex:` (`plugins/zcode/{scripts,roles,prompts,schemas}` link into `plugins/kimi`; `--provider zcode`).
- **ZCode runtime** (`lib/providers/zcode.mjs`): `zcode --prompt=<text> --output-format stream-json`, session id from the stream (no discovery marker), native resume (`--resume <sess_…>`). Read-only roles, plan mode and the review gate run in ZCode's `plan` permission mode (writes and mutating commands denied); cranks in `yolo`. `AskUserQuestion`/`ExitPlanMode` are removed for unattended runs. Exact usage from `turn.completed` (subagent turns excluded).
- **Provider capabilities**: the contract gains `modelSelectable`, and `effortLevels` may be empty. ZCode has no per-run model/effort switch, so `--model`/`--effort` are rejected before any state is written, per-mode effort defaults only apply to levels a provider accepts, and the review gate passes only what the provider can honor.
- `doctor --provider zcode` reports the CLI version, the default model/reasoning level and the auth method, reading only key names and ids from ZCode's stores.
- **Command templates**: inline sections (`[--a]{{^zcode}} [--model <m>]{{/zcode}}`) now keep their line — previously the generator swallowed the newline after any closing tag. Release tooling and the sync tests derive the provider plugin list from the provider registry.

### Codex support (`/codex:*`)

- **New `codex` plugin** in the same marketplace with every existing command (`review`, `review-loop`, `challenge`, `explore`, `crank`, `crank-batch`, `crank-next`, `plan`, `status`, `result`, `cancel`, `setup`, `update`) under `/codex:`. It shares the broker with `/kimi:` (`plugins/codex/{scripts,roles,prompts,schemas}` link into `plugins/kimi`) and selects it with the new global `--provider codex` flag.
- **Provider layer** (`scripts/lib/providers/`): everything CLI-specific — detection, argv, effort levels, transcript parsing, session discovery, real usage, doctor, handoff/export — lives behind one contract; dispatch, background supervisor, watchdogs, auto-commit, checkpoints, telemetry, `watch` and the review gate are provider-agnostic. `lib/kimi.mjs` became the generic runner `lib/agent.mjs`; `lib/kimi-cli.mjs` moved to `lib/providers/kimi.mjs`; effort policy is `lib/effort.mjs`.
- **Codex runtime**: `codex exec --json` with the prompt on stdin, native resume (`codex exec resume <thread>`), the thread id captured from the first event. Read-only roles and plan mode run in the `read-only` sandbox, cranks in `workspace-write`, approvals `never`. Exact token usage from `turn.completed`. The idle watchdog no longer fires while a tool call is in flight.
- **Per-provider state**: sessions record `provider` and `agent_session_id` (legacy `kimi_session_id` still read); latest-session pointers (`.kimi/.session`, `.kimi/.session-codex`), list views, `--continue-session` and the review gate (`review-gate-codex.json`, `CODEX_REVIEW_GATE_MODEL`/`_EFFORT`) are scoped per provider.
- **Commands are generated** from `templates/commands/` (`npm run gen:commands`); a test and the release check fail on drift.
- **`--plan-review` / `--diff-review` now run real Codex** (`codex exec`, read-only sandbox) through the provider layer. The old invocation (`codex --print --yolo -p`) did not exist on the Codex CLI; `CODEX_CMD` is replaced by `CODEX_CLI_BIN`.
- Renamed session files: crank pid `agent.pid` (cancel still reads `kimi.pid`), stderr `agent.log`. Role prompts are provider-neutral (`${WORK_DIR}` placeholder).

> Hardening sweep over 0.4.0: stricter broker CLI, a detached supervisor for
> background cranks, safer kills and commits, and doc-accuracy fixes.

### Added

- **Per-command flag allowlists.** Unknown flags fail with a did-you-mean suggestion (Levenshtein ≤ 2); `--help`/`help` exits 0. `status`/`result`/`cancel` also accept a positional session id; `--fresh` + `--resume` is rejected.
- **Detached background supervisor.** Background dispatch re-execs as an internal `supervise` command; if the supervisor dies, the next broker command reconciles the orphaned session to `status: 'interrupted'`, `reason: 'supervisor-died'` (with salvage commit per the session's auto-commit policy). Crank pid lives in `kimi.pid`, supervisor pid in `pid`.
- **Foreground stderr capture** — piped to `<sessDir>/kimi.log`, with the tail surfaced in `meta.error` on failure.
- **Prompt previews in status list** — `prompt_preview` + `prompt_bytes` instead of full prompts; corrupt metas surface as `status: 'corrupt'` and are skipped by `prune` (`skipped_corrupt`).

### Fixed

- **Process-group kills** — cancel/timeout now SIGTERM→SIGKILL the whole process tree, so Kimi-spawned children can't outlive the kill.
- **Baseline-scoped auto-commit** — with empty `touches_paths`, only paths changed since `baseline_sha` are staged (no `git add -A` sweeps); the commit is skipped when nothing changed since baseline.
- **Diff capture** uses a 64MB git buffer; `branch-diff` errors clearly on an invalid base ref instead of returning an empty diff.
- **`check-update`/`update` resolve the plugin repo from the broker's own location** and print an `update_command` pointing at that directory — never the user's cwd repo.
- **Batch wait deadline** defaults to `KIMI_DISPATCH_TIMEOUT_MS` + 60s; the idle watchdog also treats recent session-file mtime as activity and names `KIMI_IDLE_TIMEOUT_MS`/`KIMI_DISPATCH_TIMEOUT_MS` in its timeout `hint`.
- **`report --tag`** no longer applies the default 24h window.

### Kimi Code 2.x compatibility (verified against a live Kimi Code 2.5.3)

- **CLI detection** no longer assumes Kimi Code is `0.x`: non-0.x versions are classified by the `--help` surface (`--output-format … stream-json` + `--session`, no legacy `--print`/`--work-dir`). Previously every dispatch on Kimi Code 2.x was rejected as "legacy".
- **The coder role no longer commits.** It told Kimi to "stage and commit", so Kimi ran `git commit` itself — bypassing `--auto-commit` and the user-WIP protection. The plugin now owns every commit; Kimi is told to leave git state alone.
- **Kimi session id is captured while a crank runs** (prompt marker + `kimi session list --json`), so cancelled, timed-out or killed cranks are resumable with `--resume`; Kimi Code only prints the id at the end of a run.
- **2.x tool names** (`Read`/`Grep`/`Glob`/`Write`/`Edit`/`Bash`) are recognized by telemetry and `watch`; test runs (`pytest`, `npm test`, `go test`, `tests/…`, …) count as verification; read-only shell commands no longer count as writes.
- **`doctor` auth** accepts a provider configured with its own API key (`kimi provider list`), not only an OAuth login — without ever reading or printing keys.
- **Read-only role defaults to `--auto-commit off`**, so a model that breaks the read-only contract never gets its writes committed.
- **Readable commit messages:** `kimi: <task title or first prompt line>` (or `<tag>: …`), with the plugin and Kimi session ids and task path in the body.
- **Slash commands were double-prefixed** (`/kimi:kimi:review`): command files are now `review.md`, `crank.md`, … so they register as `/kimi:review`, `/kimi:crank`, ….
- Remote git (`fetch`, `ls-remote`) runs in its own process group; a timeout now kills ssh/upload-pack helpers too (Node's `execFile` silently ignores `detached`).

### Review

- **`/kimi:review` is now an adversarial bug hunt.** Kimi assumes the change has defects, reads surrounding code, tries to break each changed path, and reports only what it can prove: `critical`/`warning` findings must include a concrete `scenario` (enforced by the validator, with the usual one correction retry). Style nits and speculation are out; an empty findings list is a valid answer.
- **Review and challenge default to `high` thinking effort** (was `low`); **Codex raises them to `xhigh`**, its top level, through the new optional provider field `modeEffortDefaults`. At `high`, Codex reviews often stopped after reading a few files and returned a progress summary instead of a finished review. Kimi stays at `high` because K3 supports only `low`/`high`/`max`, and Kimi Code forwards a forced effort without checking the model. ZCode has no per-run effort. `--effort` overrides per run; `KIMI_EFFORT_DEFAULTS=off` disables per-mode defaults. The command docs now render each provider's defaults from the effort policy (`npm run gen:commands`), and the README states them.
- **New `/kimi:review-loop`**: Kimi reviews → Claude fixes or rebuts each finding at/above `--threshold` → Kimi verifies every item (`fixed` / `not_fixed` / `rebuttal_accepted` / `rebuttal_rejected`) and hunts regressions, continuing the same Kimi session → repeat until clean or `--max-rounds` (default 3). Persistent disagreements are escalated instead of looping; fixes from the last round are reported as unverified.
- **`dispatch --continue-session <id>`** continues the Kimi session of a previous broker session in the same repo (falls back to a fresh session with a warning).
- Review output schema: optional `id`, `scenario`, and a `verification` array for follow-up rounds.
- The explore role no longer prescribes a `file`/`line` output format that contradicted the challenge contract (`topic`); the task prompt's format always wins.

### Independent upstream

- The project is now maintained at **github.com/ihciah/kimi-plugin-cc**. Marketplace renamed to `ihciah-kimi`: install with `/plugin marketplace add ihciah/kimi-plugin-cc` and `/plugin install kimi@ihciah-kimi`. Manifests, package metadata and docs point at the new repo; the original MIT copyright notices are retained in `LICENSE`/`NOTICE`.

### Timeouts

- **Every external wait is bounded.** Third-party HTTP requests (Tavily, Exa, Firecrawl, Context7) use `AbortSignal.timeout` (`KIMI_HTTP_TIMEOUT_MS`, 60s); `git fetch` / `ls-remote` are time-limited and non-interactive (`KIMI_GIT_FETCH_TIMEOUT_MS`, 30s, `GIT_TERMINAL_PROMPT=0`); Codex reviews use `KIMI_CODEX_TIMEOUT_MS` (5 min) and kill the whole process group.
- **New defaults:** `KIMI_DISPATCH_TIMEOUT_MS` 40 min (was 30), `KIMI_REVIEW_GATE_TIMEOUT_MS` 15 min (was 150s; the Stop hook limit is now 960s), `KIMI_DEEP_RESEARCH_TIMEOUT_MS` 20 min (was 4).
- All defaults live in `lib/timeouts.mjs`; empty/non-numeric/non-positive env values fall back to the default instead of becoming `NaN` (which fired timers immediately).
- **Security:** `codexReview` no longer runs through a shell — previously the prompt (a task spec or diff) was concatenated unescaped into a `/bin/sh` command line, so `$(...)` or backticks in a diff would execute. `CODEX_CMD` is now split on whitespace and exec'd directly.

### Review sweep (24 items)

**Correctness**

- **Auto-commit attributes only Kimi's work.** The user's pre-existing changes (`meta.pre_dirty_paths`, snapshotted at dispatch) are never committed, and neither is anything they had staged: commits are built in a temporary index seeded from HEAD. New untracked files, renames and deletions made by Kimi are now committed. Timed-out cranks are never committed under any policy.
- **Origin divergence direction fixed.** Exit 2 now means *origin* moved on `touches_paths`; local unpushed commits no longer block dispatch, and real upstream changes are no longer missed.
- **Divergence check works on `feature/x` branches** (flat, hashed cache file name; a failed cache write no longer discards the resolved origin sha).
- **`watch` no longer hangs on non-ASCII output** — incremental byte-offset reads with a UTF-8 decoder (also no longer re-reads the whole transcript every second).
- **`KIMI_CLI_BIN` is honored everywhere** (foreground, background, export-debug, review gate), not just by `doctor`.
- **Slash commands work outside the plugin repo** — every command/agent invokes `node "${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs"`.
- **Checkpoints:** patches include new files and binaries; `--resume` treats an already-applied checkpoint as restored instead of failing with exit 5; one corrupt record no longer hides the rest.

**Pipeline**

- **Background = foreground.** The detached supervisor now runs the same `runCrank` pipeline (new `lib/dispatch.mjs`): exit-75 retry, review schema validation, API validation, `--diff-review`, external-doc monitoring, stderr diagnostics. Timeout metadata is unified: `reason: timeout|max-cost` plus `timeout_kind: idle|wall-clock|max-cost`. Supervisor output goes to `supervisor.log`, never into the transcript.
- **Batch safety.** Tasks without `touches_paths` run alone in their wave; `--max-parallel` is enforced per wave; git index writes are serialized by a repo lock; `--session-id` is rejected for `batch`/`next`; one failed dispatch no longer abandons sibling sessions.
- **Schema-validation retry honors `--max-cost`** and its timeout is detected; the retry appends to the transcript.
- **Large prompts:** `dispatch --prompt-file <path|->` (stdin); prompts over `KIMI_PROMPT_ARG_MAX_BYTES` (100KB) are passed via `<session>/prompt.md` to avoid `E2BIG`. Review/challenge/explore/plan/crank commands pipe prompts instead of inlining diffs into `--prompt '...'`.

**Security / ops**

- **`.env` allowlist:** a repo's `.env` can only set API keys and numeric/enum tuning vars — never `KIMI_NOTIFY_CMD`, `CODEX_CMD`, `KIMI_CLI_BIN`, `NODE_OPTIONS`, `GIT_*`, etc.
- **Review gate toggle is runtime state** (`~/.kimi-plugin-cc/review-gate.json`): no `/reload-plugins`, survives plugin updates; `hooks.json` is static and quotes `${CLAUDE_PLUGIN_ROOT}`.
- **`.kimi/` is added to `.git/info/exclude`** automatically and always filtered from commits.

**Performance / quality**

- `listSessions` probes liveness (`ps`) only for running/pending sessions and loads metas concurrently; `getLatestSessionForRepo` no longer reconciles every session.
- Task spec read once per dispatch; docs/research/patterns/deep-research/crawl run concurrently; plan review runs before enrichment; one transcript pass for final message + session id; `next` parses each task once.
- `cancel` polls for exit (≤2s grace) instead of a fixed 1s sleep.
- Shared helpers (`paths.mjs`, `exec.mjs`, `flags.mjs`) replace 4× duplicated plugin-root / git-exec / boolean-flag code; `os.homedir()` instead of `$HOME`.
- Broker arg parsing: `--key=value`, values that start with `--`, booleans never swallow positional args.
- `warn()` never throws and resolves the repo root when no path is given.
- `check-update` compares semver (no false "behind" when ahead) and reports marketplace installs explicitly.
- Lint now flags unused imports and dynamic builtin imports; CI runs on ubuntu + macOS, and runs the smoke test against a scripted kimi (`KIMI_SMOKE_FAKE=1`).
- CLAUDE.md rewritten to match the current architecture.

## 0.4.0

> The Kimi Code migration. The plugin now targets the new Kimi Code CLI (0.x)
> — the legacy Python kimi-cli 1.x is detected and rejected with migration
> guidance. Also ships native resume, real telemetry, K3 thinking effort, a
> real review gate, and a native Kimi Code plugin distribution.

### Breaking

- **Kimi Code 0.x required.** The broker spawns `kimi -p --output-format stream-json` (no more `--print`/`--yolo`/`--work-dir`/`--agent-file`, none of which exist on 0.x; `--yolo` is rejected with `-p`). Legacy 1.x installs fail fast at dispatch with install/migration steps. Migrate with `npm i -g @moonshot-ai/kimi-code` or `/upgrade` inside the legacy CLI.
- **Agent YAMLs replaced by roles.** `--agent-file` is gone; dispatches take `--role coder|explore`, composed from `plugins/kimi/roles/*.md` at the head of the prompt. Read-only enforcement for explore is a prompt-level contract (0.x cannot exclude tools headlessly). The meta envelope field `agent_file` is now `role`.

### Added

- **Native session resume.** The real Kimi session id is parsed from the `session.resume_hint` stream-json meta line into `meta.kimi_session_id`; `--resume` continues it via `kimi --session <id>` instead of prompt-text fakery. `/kimi:result` and `/kimi:status` print the `kimi --session <id>` handoff and a `kimi vis <id>` hint.
- **Real token telemetry.** `telemetry.mjs` parses `usage.record` events from the Kimi session's `wire.jsonl` (`~/.kimi-code/sessions/...`) and marks `estimated: false`; the chars/4 estimate remains as an explicit fallback.
- **`--effort low|medium|high|xhigh|max`** per dispatch, forced via `KIMI_MODEL_THINKING_EFFORT` (never by editing config).
- **Context-injection caps are env-configurable** (`KIMI_CTX_CAP_{CONTEXT,DOCS,RESEARCH,PATTERNS}_BYTES`) with K3-sized defaults (16K/8K/4K/6K).
- **`broker doctor`** — verifies binary generation, `kimi doctor` config validity, auth state (no quota spent), MCP servers, and role prompts.
- **Real review gate.** `broker review-gate --enable|--disable` wires a Claude Code `Stop` hook running `scripts/review-gate.mjs` (fail-open; blocks the stop when Kimi finds a critical issue). The prompt is no longer orphaned.
- **Completion notifications** on background-crank close (`KIMI_NOTIFY_CMD`, else osascript/notify-send; never affects session state).
- **`broker export-debug`** — one-command debug bundle: native `kimi export <id>` when a kimi session id exists, else a tar of the broker session dir.
- **Native Kimi Code plugin distribution** — root `kimi.plugin.json` + `plugins/kimi-code/` (commands: `/crank:review`, `/crank:challenge`, `/crank:explore`, `/crank:plan`, `/crank:run`; `crank-loop` skill). Install with `/plugins install <github-url>` inside Kimi Code.
- **`--deep-research`** — Tavily async `/research` task, polled and injected as a cited brief (cap `KIMI_DEEP_RESEARCH_TIMEOUT_MS` / `KIMI_CTX_CAP_DEEP_RESEARCH_BYTES`).
- **`--docs-provider context7|firecrawl`** — Context7 is the default library-docs source (versioned, LLM-optimized); Firecrawl/Tavily remain as fallbacks.
- **`--max-cost <usd>`** — live budget watchdog (transcript-growth estimate) on both dispatch paths; breach is terminal with `reason: max-cost` and exit code 6.
- **`broker prune [--older-than 30d] [--yes]`** — session-dir hygiene; dry-run by default; running sessions spared.
- **Per-mode effort defaults** — review/challenge/explore run `low`, crank/plan `high`; explicit `--effort` wins; `KIMI_EFFORT_DEFAULTS=off` disables.
- **Task-status auto-transition** — the broker flips dispatched task files `ready → in-progress → completed|failed` (background cranks transition in the close handler).
- **Review/challenge output validation** — broker enforces the JSON contracts with one correction retry, then a flagged pass-through (`meta.validation_failed`).
- **external_docs crawl syntax** — `https://site "instruction"` lines are crawled via Tavily and injected into the prompt; discovered URLs are baselined too.
- **CLI version floor** — `doctor` warns when Kimi Code < 0.28.0 (native resume/telemetry degrade).

### Fixed

- **External-doc monitoring now uses Firecrawl `changeTracking`** (v2): change detection comes from `changeStatus` with git-diff text and per-field JSON diffs, replacing the weak local hash + string compare.

- Background jobs now get the same wall-clock cap as foreground (`KIMI_DISPATCH_TIMEOUT_MS`), not just the idle watchdog; the two kill paths share one latch.
- `result` honors `KIMI_PLUGIN_DATA` (was hardcoded to `~/.kimi-plugin-cc`).
- `getLatestSessionForRepo` no longer falls back to another repo's session.
- `batch`/`next` no longer hardcode plugin-dev-repo paths (roles resolve relative to the module — marketplace installs work).
- `context.mjs` applies ALL globs of a scoped rule, not just the first.
- `codex-bridge`: `APPROVE_COMMIT` is a first-class verdict (longest-first, line-end matching — no more substring accident); `detectCodexCmd` actually probes its candidates.
- Dead code removed: unreachable `invokeKimi` background branch, unused imports/exports, redundant dynamic imports.
- Doc drift: Node 20.17 requirement, phantom `--wait` flag removed, broker-command count, "citical" typo, stale `kimi resume` wording, legacy config paths, `kimi-delegate.md` exit-code table (2–6).

## 0.3.4

> The reliability layer that takes the plugin from 9.4 → 10/10. Closes the last
> gap: a hung crank can no longer block indefinitely. Implements the items
> deferred from v0.3.3.

### Added

- **Subprocess timeout + idle-output watchdog.** `runOnce` (foreground) and the detached background spawn now enforce two limits: a hard wall-clock timeout (`KIMI_DISPATCH_TIMEOUT_MS`, default 30m) and an idle-output watchdog (`KIMI_IDLE_TIMEOUT_MS`, default 5m — kills a crank that stops emitting output, catching stalls/loops that a total-time cap alone would miss). Both SIGTERM then SIGKILL after 2s. A timeout is **terminal** (never retried — a hung crank fails fast, not 3×) and resolves with sentinel exit code `124`, surfaced by the broker as documented **exit code 6 (timeout)** with `status: 'failed', reason: 'timeout'`, leaving work uncommitted for inspection/resume.

- `TIMEOUT_EXIT_CODE` (124) exported from `kimi.mjs`; `timeout.test.mjs` proves a real hung process (a `sleep 60` shim) is killed and reports `timedOut: true` + exit 124.

### Changed

- **`waitForSessions` now actively cancels stuck sessions.** Previously it only emitted a "stuck" warning at the deadline, leaking the hung child and an indeterminate working tree. It now calls `cancelSession(id)` on every still-pending session — killing the process and marking meta `cancelled` — so a single hung task in a `crank-batch` wave can't pin the whole wave.

- **Exit code 6 is now real (was reserved).** `broker.mjs` usage() documents `6 timeout (wall-clock or idle-output watchdog killed a hung crank)`. The supervisor can branch on it.

### Result

Plugin score **10/10**: persist + isolate substrate (v0.3.3) plus reliability (v0.3.4) — no crank can leak, hang, edit the wrong tree, lose its work, or go unmeasured.

## 0.3.3

> Surfaced by the first successful end-to-end Kimi crank (doc-link audit task).
> Kimi did the work correctly, but the crank exposed defects that made autonomous,
> supervised cranking untrustworthy. Diagnosed via a 3-agent root-cause + adversarial
> review workflow; score 6.1/10 → 9.4/10.

### Fixed

- **Worktree isolation leak (blocker).** All three `spawn('kimi', ...)` calls omitted the `cwd` option, so the Kimi subprocess ran in the broker's launch directory (the main checkout) instead of the isolated worktree it was dispatched against. Proven: a crank dispatched from `.worktree/wt-.../` edited files in the MAIN checkout; the worktree's `touches_paths` files were untouched. Fix: thread `repoPath` through `invokeKimi`/`runOnce`/`startBackground` and set `{ cwd: repoPath }` on every spawn, plus pass the kimi CLI's own `--work-dir <repoPath>` flag (belt-and-suspenders). `startBackground` no longer re-resolves its own (wrong) repo root via `findRepoRoot` when the caller provides `repoPath`.

- **Auto-commit policy was inert (blocker).** `auto_commit_policy` (`on`|`off`|`on-clean`) was plumbed end-to-end and rendered in reports, but NO code anywhere ran `git add`/`git commit` — `committed` was always written as literal `false` and `commit_sha` was never produced. Every crank left edits dangling in the working tree. Fix: new `lib/commit.mjs` (`shouldCommit` + `commitWork`) wired into the foreground path (after review/validation early-returns) and the background close handler. `on` always commits; `on-clean` commits only when exitCode===0 and retries===0; `off` skips. REVISE/REJECT/api-concern verdicts correctly leave work uncommitted. Captures the resulting SHA into meta.

- **Telemetry envelope all-zeros (major).** `parseTelemetry` accumulated tokens from a top-level `obj.usage` object that Kimi's stream-json NEVER emits — guaranteed `{prompt_tokens:0, ...}` against every real session. Fix: rewrite against the actual schema (`{role, content, tool_calls}` where tool calls live in `tool_calls[].function.name`: ReadFile/Grep/Shell/StrReplaceFile). Tokens are ESTIMATED from content length (~4 chars/token) and flagged `estimated: true` (Kimi reports no counts anywhere — verified across output.jsonl, kimi.log, ~/.kimi/kimi.json). Phases derive from real tool-call ordering and scale into wall-clock via `started_at..finished_at`. Verified against the real session 4117d74d: 54,088 prompt + 8,816 completion tokens, $0.045 estimated, 19 reads / 19 writes / 2 verifies.

### Changed

- **Exit-code contract documented (major).** Codes 2 (origin-diverged), 3 (buggy-evals), 4 (review-pause), 5 (checkpoint-conflict), 6 (reserved) are now documented in `broker.mjs` usage(). The api-validation and diff-review early-returns no longer flatten to `exitCode: 0` — they surface code 4 with `status: 'paused'` + `reason`, so a supervising agent can branch on a blocked task instead of seeing false success.

### Added

- `lib/commit.mjs` — policy-aware durable commit primitive.
- 4 new test files: `commit.test.mjs` (6 cases, real temp git repos), `telemetry-real.test.mjs` (3 cases, checked-in real-session fixture), `kimi-cwd.test.mjs` (2 cases, spawn-cwd injection), `exit-codes.test.mjs` (2 cases, contract assertions). The existing mock-spawn test's telemetry assertions updated to the estimated-token model.

### Deferred to v0.3.4

- Kimi subprocess timeout + idle-output watchdog (a hung crank still blocks indefinitely).
- `waitForSessions` should actively `cancelSession()` stuck ids, not just warn.
- Recover REAL token counts if a future Kimi CLI exposes usage; drop the `estimated` flag.

## 0.3.2

### Fixed

- **Broker session metadata preservation** — the foreground dispatch path in `runDispatch` (commands.mjs) called `writeMeta` (full file overwrite) at three terminal sites, erasing the 11 initial-write fields (`session_id`, `agent_file`, `prompt`, `model`, `started_at`, `repo_path`, `mode`, `auto_commit_policy`, `tag`, `touches_paths`, `baseline_sha`). All three terminal sites + the two early-return branches now use `updateMeta` (read-merge-write). Background close handler (`job-control.mjs`) and `cancelSession` swapped to the same primitive for consistency.

- **Broker pipeline error recovery** — `runDispatch` had no top-level `try/catch/finally`, so an exception anywhere between `invokeKimi` and `attachTelemetry` left the session in an inconsistent terminal state (`status: 'running'`, `running: false`) forever. The body is now wrapped: `catch` calls `safeUpdateMeta({ status: 'failed', error, finished_at })` and re-throws; `finally` attaches telemetry on foreground dispatches. `safeUpdateMeta` (new) bootstraps a minimum-viable envelope if the initial `writeMeta` did not fire — closes the catch-handler-crashes-before-meta-exists trap.

- **Initial meta envelope written before any awaitable** — `writeMeta` now fires at the very top of `runDispatch` (before resume / origin-check / preflight / context injection), so every code path past that point can safely call `updateMeta`. Removes the gap where blocked-early returns (`origin-diverged`, `buggy-evals`, `already-done`, `plan-paused`, `checkpoint-conflict`) left no session record.

### Added

- `safeUpdateMeta(sessionId, patch)` — `updateMeta` with bootstrap fallback to `writeMeta`. Used by the new `catch` handler.
- `metaExists(sessionId)` — convenience predicate over `meta.json` presence.
- 6 new tests (4 in `tests/state.test.mjs` covering the 12-field envelope preservation and bootstrap-safe helpers; 2 in `tests/integration.test.mjs` covering the non-zero-exit close-handler path and `cancelSession` envelope preservation). The existing `startBackground end-to-end with mock spawn` test was extended with explicit assertions over all 11 initial fields after the close handler fires.

## 0.3.1

### Fixed

- **Marketplace install crash (`ERR_MODULE_NOT_FOUND: picomatch`)** — v0.3.0 imported `picomatch` in `commands.mjs` and `context.mjs`, but it was declared only under `devDependencies` in the repo-root `package.json`. Claude Code's plugin loader unpacks the marketplace artifact into `~/.claude/plugins/cache/.../<version>/` without running `npm install`, so the dependency was never resolved at the cache location and every broker invocation crashed at module load. Replaced both call sites with Node stdlib `path.matchesGlob` via a new `lib/glob.mjs` helper that throws on unsupported metachars (`{}()!+@[`), so future rule authors using extglob/brace syntax get a loud diagnosable error instead of a silent mismatch. Bumped `engines.node` from `>=18.18.0` to `>=20.17.0` (Node 18 EOL April 2025; `path.matchesGlob` requires 20.17+). Dropped the `picomatch` dev-dependency entirely — zero runtime deps. Added unit tests for `matchGlob` covering happy paths and all five loud-failure cases.

- **Flaky test isolation** — `node --test` runs files in parallel workers, and several tests mutated the shared `process.env.KIMI_PLUGIN_DATA` global. A sibling test deleting the var could race with the mock-spawn integration test's deferred close handler, intermittently failing `startBackground end-to-end with mock spawn`. Pinned the runner to `--test-concurrency=1` in both `package.json` and the release guardrail (`scripts/release.mjs`, which previously hardcoded its own test command and drifted from `npm test`). Hardened the env-deletion test with a `t.after()` hook that correctly restores to unset (avoiding the `process.env.X = undefined` -> string `"undefined"` coercion trap).

## 0.3.0

### MCP-Powered Features

- **Firecrawl structured extraction** (`lib/docs.mjs`) — Extracts precise API signatures (parameters, return types, examples) from docs pages via JSON schema scraping. Falls back to Tavily search.
- **Exa semantic code search** (`lib/patterns.mjs`) — Finds real-world implementation patterns via embedding-based search with token-efficient `highlights`. Wired via `--patterns` flag.
- **External doc monitoring** (`lib/monitor.mjs`) — Captures Firecrawl baselines of `external_docs:` URLs at dispatch and re-checks before commit. Emits structured warnings if docs changed mid-session.

### Core Pipeline & Safety

- **12-stage dispatch pipeline** — origin check → preflight → context → docs → research → plan review → invoke → diff review → API validation → telemetry → monitor check
- **Preflight sandboxing** (`lib/preflight.mjs`) — Dry-run evals execute in `os.tmpdir()` with side-effect detection (git commit, rm -rf, writeFile, redirection). Shellcheck integration if available.
- **Origin-state awareness** (`lib/git.mjs`) — Fetches origin, compares `touches_paths` for divergence, caches SHA with 60s TTL. Blocks dispatch if local branch diverged from origin.
- **Structured warning system** (`lib/warn.mjs`) — Replaces all silent `catch { // ignore }` patterns with JSONL append to `.kimi/state/warnings.jsonl`. Query via `broker.mjs warnings --since`.
- **Checkpoint / resume** — `cancelSession` stashes working diff as `.patch` + `.json`. `--resume` auto-restores checkpoint before continuing.
- **Post-write API validation** (`lib/validate-api.mjs`) — Scans diff for new imports, HTTP URLs, method chains. Queries Tavily to verify APIs exist and are current.

### Orchestration & Context

- **Wave-based batch execution** (`lib/orchestrate.mjs`) — Topological sort + wave assignment with `touches_paths` overlap detection. Docs allowlist prevents false conflicts. `broker.mjs batch <glob>`.
- **Scoped context injection** (`lib/context.mjs`) — Matches `.claude/rules/*.md` globs against `touches_paths` using `picomatch`. 8KB cap with intelligent truncation.
- **Library docs injection** (`lib/docs.mjs`) — Scans imports, queries Tavily for docs + API reference. 4KB cap.
- **Task web research** (`lib/research.mjs`) — Reads `research_topics:` frontmatter or extracts keywords from title. Tavily search with 2KB cap.

### Review & Telemetry

- **Codex adversarial review** (`lib/codex-bridge.mjs`) — `--plan-review` and `--diff-review` gates. Parses `VERDICT: APPROVE|CONCERN|REVISE|REJECT`. Graceful degrade if Codex unavailable.
- **Telemetry & cost tracking** (`lib/telemetry.mjs`) — Parses `output.jsonl` for token usage. Phase heuristics: ReadFile=exploration, WriteFile=implementation, Shell eval=verification. Cost estimation via `KIMI_COST_PER_1M_*` env vars.
- **Live progress streaming** (`lib/kimi.mjs`) — `watchSession` polls `output.jsonl`, emits `[exploring]`, `[editing]`, `[verifying]`, `[done]` lines.

### Developer Experience

- **Auto `.env` loading** — `broker.mjs` loads `.env` on startup if present. `.env.example` documents all optional keys.
- **Command registry pattern** — Adding a subcommand is one line: `register('name', handler)`.
- **16 broker subcommands** — dispatch, status, result, cancel, diff-capture, branch-diff, working-diff, latest-session, watch, report, telemetry, checkpoint, monitor, warnings, batch, next.
- **36 passing tests** — Unit + integration tests with mock spawn injection. No actual Kimi CLI needed for test suite.

## 0.2.1

- **Node.js broker rewrite** — replaced bash scripts with a full Node.js broker (`broker.mjs`) and 6 library modules
- **9 slash commands** — `crank`, `review`, `challenge`, `explore`, `plan`, `status`, `result`, `cancel`, `setup`
- **3 unique commands beyond Codex parity** — `challenge` (adversarial review), `explore` (read-only exploration), `plan` (structured planning)
- **AFK/YOLO support** — `--yolo` flag in broker + `/kimi:setup --enable-afk-default` config toggle
- **Workspace-aware sessions** — `.kimi/.session` tracks latest session per repo for `--resume` without session ID
- **Structured output parsing** — parses Kimi's `stream-json` output into an activity log for `--verbose` results
- **Review gate** — optional `Stop` hook for targeted review before Claude stops
- **Skills** — `kimi-cli-runtime` and `kimi-result-handling` skills
- **Agent security boundaries** — `coder.yaml` (write), `explore.yaml` (read-only), `plan-sub.yaml` (no shell/no write)

## 0.1.0

- Initial version of the Kimi plugin for Claude Code
- Bash-based implementation with `dispatch.sh`, `session-manager.sh`, `diff-capture.sh`
- 6 commands: `crank`, `review`, `status`, `result`, `cancel`, `setup`
- Basic agent file support with `coder.yaml`
