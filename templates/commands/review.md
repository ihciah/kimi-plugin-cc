---
name: {{provider}}:review
description: Run a read-only adversarial bug-hunting review of uncommitted changes or a branch diff.
argument-hint: [--base <ref>] [--background]
allowed-tools: [Bash, Read, Task]
---

# /{{provider}}:review

> Adversarial, read-only bug hunt over uncommitted changes or a branch diff: every `critical`/`warning` finding carries a concrete failing `scenario`; no style nits. For review → fix → re-verify iterations use `/{{provider}}:review-loop`.

## Usage

```
/{{provider}}:review
/{{provider}}:review --base main
/{{provider}}:review --background --base main
```

## Process

1. **Dispatch to {{Agent}} via broker** — pipe the prompt template plus the diff on
   stdin (`--prompt-file -`). Never inline a diff into `--prompt '...'`: a
   single quote in the diff breaks shell quoting, and large diffs exceed the
   OS argument-size limit.
   - With `--base <ref>`:
   ```
   Bash("{ cat \"${CLAUDE_PLUGIN_ROOT}/prompts/review.md\"; echo; echo '## Diff under review'; echo; git diff <ref>...HEAD; } | node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} dispatch --prompt-file - --role explore --mode review [--background]")
   ```
   - Otherwise (uncommitted changes): same, with `git diff HEAD` in place of `git diff <ref>...HEAD`.
   - If the diff is empty, stop and tell the user there is nothing to review.

2. **Read the result**
   - The broker validates review output against `schemas/review-output.schema.json` itself
     (one correction retry; `validation_failed: true` in the session meta if it still fails).
   - Foreground: the JSON result's `finalMessage` holds the review. Background: fetch it later with `/{{provider}}:result`.
   - Render the findings grouped by severity (critical → warning → info) as a markdown list with `file:line`, each with its `scenario`.
   - {{Agent}} can be wrong: before acting on a finding, read the code and confirm the scenario.

## Output

```json
{
  "summary": "string",
  "findings": [
    {"id": "N1", "severity": "info|warning|critical", "file": "string", "line": 42, "message": "string", "scenario": "input/state → wrong outcome", "suggestion": "string"}
  ]
}
```

## Notes

{{#kimi}}
- Uses `--role explore` → read-only by prompt contract (the `roles/explore.md` prompt forbids writes and mutating shell commands).
{{/kimi}}
{{#codex}}
- Uses `--role explore` → Codex runs in its `read-only` sandbox, and the `roles/explore.md` prompt forbids writes and mutating shell commands.
{{/codex}}
{{#zcode}}
- Uses `--role explore` → ZCode runs in its `plan` permission mode (writes and mutating commands denied), and the `roles/explore.md` prompt forbids them too.
{{/zcode}}
- Validates output against JSON schema for consistency.
