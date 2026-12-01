---
name: {{provider}}:plan
description: Generate a structured implementation plan via the broker's plan mode. Read-only.
argument-hint: <feature-description>
allowed-tools: [Bash, Read, Task]
---

# /{{provider}}:plan

> Produce a detailed implementation plan for a feature or task.

## Usage

```
/{{provider}}:plan "Add OAuth2 authentication"
```

## Process

1. **Gather context**
   - Read `CLAUDE.md`, `README.md`, and relevant source files.
   - Identify extension points, hooks, and existing patterns.

2. **Dispatch to {{Agent}}**
   - Use `--role coder` with `--mode plan` — the prompt instructs planning only, no file changes.
   - Prompt includes feature description + gathered context.
   - Pass the prompt on stdin via a quoted heredoc (no shell-quoting issues, no argv size limit):
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} dispatch --prompt-file - --role coder --mode plan <<'KIMI_PROMPT'
   Create an implementation plan for: <feature>

   ## Context
   <gathered context>
   KIMI_PROMPT")
   ```

3. **Render plan**
   - Parse structured output.
   - Output as markdown.

## Output

- State machine (Mermaid)
- API signatures
- File modification list
- Edge cases table
- Test requirements

## Notes

{{#kimi}}
- Planning is enforced by the prompt (`--mode plan`), not by tool exclusion — Kimi Code cannot exclude tools headlessly.
{{/kimi}}
{{#codex}}
- `--mode plan` runs Codex in its `read-only` sandbox: it can read the code but cannot change it.
{{/codex}}
{{#zcode}}
- `--mode plan` runs ZCode in its `plan` permission mode: it can read the code, but writes and mutating commands are denied.
{{/zcode}}
- Can be fed into `/{{provider}}:crank` for execution.
