---
name: codex:review-loop
description: Iterate Codex adversarial review → Claude fixes → Codex re-verifies, until clean or the round limit.
argument-hint: [--base <ref>] [--max-rounds N] [--threshold critical|warning|info] [--effort <level>]
allowed-tools: [Bash, Read, Edit, Write, Grep, Glob]
---
<!-- Generated from templates/commands/review-loop.md by `npm run gen:commands` — edit the template, not this file. -->

# /codex:review-loop

> Codex reviews (read-only, adversarial) → you (Claude) fix or rebut each finding → Codex verifies the fixes and hunts for regressions in the SAME Codex session → repeat until nothing at or above the threshold is left.

## Usage

```
/codex:review-loop                               # uncommitted changes, up to 3 rounds, threshold warning
/codex:review-loop --base main                   # everything since the fork point from main (committed + uncommitted)
/codex:review-loop --max-rounds 5 --threshold critical
/codex:review-loop --effort high                 # faster, cheaper rounds than the xhigh default
```

Defaults: `--max-rounds 3`, `--threshold warning` (findings at `warning` or `critical` must be handled; `info` is reported only). Every round runs at `xhigh` effort unless `--effort` is given.

## Rules for the whole loop

- **Codex never edits.** It runs with `--role explore` (read-only, enforced by Codex's `read-only` sandbox). All code changes are yours.
- **Do not commit, stash, or reset during the loop.** The review target is computed from the working tree each round; committing would make your fixes vanish from an uncommitted-changes review.
- **Verify before you act.** Codex can be wrong. Read the code at each finding before changing anything.
- **Minimal fixes.** Fix the reported defect and its root cause; no unrelated refactors (they create new review surface).
- Run in the foreground; never with `--background`.

## Process

### 0. Set up

```
Bash("LOOP_DIR=\"$(git rev-parse --show-toplevel)/.kimi/state/review-loop/$(date +%Y%m%d-%H%M%S)\"; mkdir -p \"$LOOP_DIR\"; echo \"$LOOP_DIR\"")
```

Shell variables do not survive between Bash calls: remember the printed path and write it literally wherever `$LOOP_DIR` appears below (same for `$BASE`). Determine the review target once:

- With `--base <ref>`: `BASE=$(git merge-base <ref> HEAD)` — the diff command is `git diff $BASE` (fork point vs. the working tree: committed AND uncommitted changes, including your fixes).
- Otherwise: the diff command is `git diff HEAD`.

If the diff is empty and there are no untracked files, stop: nothing to review.

### 1. Round `r` — dispatch the review

Assemble the prompt on stdin (never inline it into `--prompt '...'`): the review template, the ledger (from round 2 on), the diff, and the list of untracked files (which `git diff` does not show).

```
Bash("{ cat \"${CLAUDE_PLUGIN_ROOT}/prompts/review.md\"; [ -f \"$LOOP_DIR/ledger.md\" ] && { echo; cat \"$LOOP_DIR/ledger.md\"; }; echo; echo '## Diff under review'; echo; <diff command>; echo; echo '## Untracked new files (read them directly; they are part of the change)'; git ls-files --others --exclude-standard; } | node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex dispatch --prompt-file - --role explore --mode review --tag review-loop [--continue-session <previous round's sessionId>] [--effort <level>] | tee \"$LOOP_DIR/round-<r>.json\"")
```

- Round 1 has no `--continue-session`. From round 2 on, pass the previous round's `sessionId` so Codex keeps what it already read.
- The broker validates the review JSON (one correction retry). Read `finalMessage` from the JSON result and parse the review object out of it.
- `tee` hides the broker's process exit status — check the JSON instead. If `exitCode` is non-zero (6 = timeout), `status` is `failed`, or no review object can be parsed from `finalMessage`: **stop the loop** and report what happened.

### 2. Round `r` — process `verification` (rounds ≥ 2)

For each ledger item Codex verified:

| Codex says | You do |
|---|---|
| `fixed` | Close the item. |
| `rebuttal_accepted` | Close the item. |
| `not_fixed` | Re-read Codex's note. Fix it properly now, or — if Codex is demonstrably wrong — rebut once more with new evidence. |
| `rebuttal_rejected` | If Codex brought new concrete evidence that convinces you, fix it. If you still disagree, mark it **disputed** — it is closed for the loop and escalated to the user. Never rebut the same item a third time. |

Ledger items Codex did not mention stay open (ask again next round).

### 3. Round `r` — triage new findings

Give each new finding a ledger id `R<r>-<Codex id>` (e.g. `R2-N3`). For every finding at or above the threshold:

1. Read the code at `file:line` and check Codex's `scenario`.
2. Decide:
   - **Real** → fix it (minimal change). Record what you changed.
   - **Not real** → rebut: a short, concrete reason citing code (e.g. "caller `parse()` in src/io.ts:88 already rejects empty input").
3. Below-threshold findings: record them as **noted** (not handled, not sent back as open).

If the project has a fast test/lint command, run it after the round's fixes; a failure you introduced is a defect to fix before the next round.

### 4. Round `r` — write the ledger

Rewrite `$LOOP_DIR/ledger.md` (Write tool) in exactly this shape — it is what Codex reads next round:

```markdown
## Previous rounds (ledger)

Verify every OPEN item first and report each in `verification` (use the ledger id).
CLOSED items are listed only so you do not report them again.

### Open
| id | severity | location | finding | scenario | resolution by Claude |
|---|---|---|---|---|---|
| R1-N1 | critical | src/a.ts:42 | ... | ... | fixed: guarded empty input in parse() |
| R1-N2 | warning | src/b.ts:10 | ... | ... | rebuttal: caller validates length (src/c.ts:88) |

### Closed
- R1-N3 — fixed, verified in round 2
- R1-N4 — disputed, escalated to the user
- R1-N5 — info, noted only
```

### 5. Decide whether to continue

Stop when the FIRST of these holds:

1. **Clean** — this round had no new findings at/above the threshold, and every verified item is `fixed` or `rebuttal_accepted` (no open items remain).
2. **Round limit** — `r == max-rounds`. Fixes made in this last round were never verified by Codex: report them as **fixed, unverified**.
3. **Failure** — a dispatch failed or timed out.

Otherwise go to round `r + 1`.

### 6. Report

```markdown
## Codex review loop — <clean | stopped at round limit | stopped: failure>

| Round | Codex session | New ≥ threshold | Fixed | Rebutted | Verified fixed | Open after round |
|---|---|---|---|---|---|---|
| 1 | <id8> | 4 | 3 | 1 | — | 4 |
| 2 | <id8> | 1 | 1 | 0 | 3 | 1 |
| 3 | <id8> | 0 | 0 | 0 | 1 | 0 |

### Changes made
- `file:line` — R1-N1: what was fixed

### Needs your decision
- R1-N2 (disputed): Codex's claim vs. Claude's rebuttal, side by side

### Not addressed
- Fixed but unverified (round-limit stop), below-threshold notes
```

Nothing is committed — tell the user the fixes are in the working tree and the per-round raw results are in `$LOOP_DIR`.

## Notes

- Each round is a full `codex exec` review: expect minutes per round. The broker's timeouts (`KIMI_DISPATCH_TIMEOUT_MS`, `KIMI_IDLE_TIMEOUT_MS`) apply per round.
- `--continue-session` falls back to a fresh Codex session (with a warning) when the previous round recorded no Codex session id; the ledger still carries all context.
- For a design-level critique rather than bug hunting, use `/codex:challenge`.
