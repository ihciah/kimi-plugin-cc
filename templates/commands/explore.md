---
name: {{provider}}:explore
description: Deep codebase exploration via the broker's read-only --role explore. Produces Executive Summary, Health Score, and Architecture Deep Dive.
argument-hint: <question> [--background]
allowed-tools: [Bash, Read, Task]
---

# /{{provider}}:explore

> Structured codebase analysis: Executive Summary + Health Score + Architecture Deep Dive.

## Usage

```
/{{provider}}:explore how does the auth module work?
/{{provider}}:explore find all database connection code
/{{provider}}:explore --background give me an architecture overview
/{{provider}}:explore                     # generic analysis when no question is given
```

## Process

1. **Load explore prompt template**
   ```
   Read("${CLAUDE_PLUGIN_ROOT}/prompts/explore.md")
   ```

2. **Dispatch to {{Agent}}**
   - The free-text question is the primary input; when no question is given, fall back to a generic codebase analysis.
   - Use the `explore` role (`--role explore`).
   - Pass the prompt on stdin via a quoted heredoc, so quotes in the question need no escaping:
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} dispatch --prompt-file - --role explore --mode explore [--background] <<'KIMI_PROMPT'
   <explore template contents>

   ## Question
   <question>
   KIMI_PROMPT")
   ```
   Fallback prompt when no question: "Analyze the codebase at $(pwd). Follow the explore prompt template."

3. **Parse and render**
   - Parse JSON output for `summary`, `healthScore`, `techStack`, `insights`, `architecture`.
   - Render as a markdown report.

## Output

```markdown
## 🎯 Executive Summary
...
### Health Score: 8/10
...
### Tech Stack
...
### Key Insights
...
```

## Notes

- Runs under the broker's `--role explore`: the read-only role prompt in `${CLAUDE_PLUGIN_ROOT}/roles/explore.md` is composed into the head of the headless prompt.
{{#kimi}}
- Read-only enforcement is a prompt-level contract — Kimi Code cannot exclude tools headlessly.
{{/kimi}}
{{#codex}}
- Read-only is enforced by Codex's `read-only` sandbox.
{{/codex}}
{{#zcode}}
- Read-only is enforced by ZCode's `plan` permission mode (writes and mutating commands are denied).
{{/zcode}}
