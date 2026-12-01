---
name: codex:setup
description: Verify Codex CLI install, auth, role prompts, MCPs, and the review gate.
argument-hint: [--enable-review-gate] [--disable-review-gate]
allowed-tools: [Bash, Read, Write, Edit]
---
<!-- Generated from templates/commands/setup.md by `npm run gen:commands` — edit the template, not this file. -->

# /codex:setup

> Verify the Codex CLI installation, auth, MCP config, and configure the review gate.

## Process

1. **Run the broker doctor**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex doctor")
   ```
   This reports, as JSON: binary version + headless surface (`codex exec --json`, `codex exec resume`), config file location, auth state via `codex login status` (no quota spent), enabled MCP servers, and role-prompt availability.

2. **Interpret the binary check**
   - `generation: "codex"` → OK.
   - `generation: "unsupported"` → the CLI is too old for `codex exec --json` / `codex exec resume`: `npm i -g @openai/codex@latest`.
   - `generation: "missing"` → install the Codex CLI: `npm i -g @openai/codex`, then `codex login`. `CODEX_CLI_BIN` pins a specific binary.

3. **Interpret auth**
   - `auth.ok: false` → instruct the user to run `!codex login` (or `!codex login --device-auth` without a browser, `!codex login --with-api-key` for an API key).

4. **Interpret MCP + roles**
   - Report the configured MCP server count and names.
   - `roles.ok: false` means the plugin install is damaged — recommend reinstalling the plugin.

5. **Review gate toggle** (if flags provided)
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex review-gate --enable")
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex review-gate --disable")
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider codex review-gate")   # status
   ```
   - The plugin always registers a Claude Code `Stop` hook running `scripts/review-gate.mjs`; it is a no-op until enabled. When enabled it asks Codex to sanity-check each proposed response and blocks the stop on critical findings. It is fail-open (hook errors never block).
   - The toggle is a state file in the plugin data dir (`~/.kimi-plugin-cc/review-gate-codex.json`): it takes effect on the next Stop — no `/reload-plugins` needed — and survives plugin updates/reinstalls. Each provider plugin (`/kimi`, `/codex`, `/zcode`) has its own gate and toggle.
   - The gate runs Codex in its `read-only` sandbox (plus the same prompt-level constraint) at low reasoning effort.
   - `CODEX_REVIEW_GATE_MODEL` overrides the model, `CODEX_REVIEW_GATE_EFFORT` the effort (default `low`), `KIMI_REVIEW_GATE_TIMEOUT_MS` the timeout (default 15 min — a slow gate check can hold a Stop that long).
   - Loop safeguards: the gate exits immediately when the Stop payload has `stop_hook_active`, and a circuit breaker allows the stop after 3 consecutive blocks for the same Claude session (`KIMI_REVIEW_GATE_MAX_BLOCKS` to override).

6. **Report status**

   ```
   | Check         | Status |
   |---------------|--------|
   | Binary        | codex 0.171.0 |
   | Config        | ~/.codex/config.toml |
   | Auth          | PASS (Logged in using ChatGPT) |
   | MCPs          | 2      |
   | Roles         | PASS   |
   | Review gate   | off    |
   ```

## Notes

- Does not mutate user config without explicit flags.
- Never probes auth by making a model call.
- Safe to run at any time.
