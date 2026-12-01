---
name: zcode:setup
description: Verify ZCode CLI install, auth, default model, role prompts, and the review gate.
argument-hint: [--enable-review-gate] [--disable-review-gate]
allowed-tools: [Bash, Read, Write, Edit]
---
<!-- Generated from templates/commands/setup.md by `npm run gen:commands` — edit the template, not this file. -->

# /zcode:setup

> Verify the ZCode CLI installation, auth, default model, and configure the review gate.

## Process

1. **Run the broker doctor**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider zcode doctor")
   ```
   This reports, as JSON: CLI version + headless surface (`--prompt`, `--resume`), the default model and reasoning level from ZCode's provider config, auth state (OAuth login or a configured API-key provider — key names only, never secret values; no quota spent), and role-prompt availability.

2. **Interpret the binary check**
   - `generation: "zcode"` → OK. An `upgrade_recommended` note means the CLI predates the version this plugin was verified against.
   - `generation: "unsupported"` → the CLI has no headless `--prompt` / `--resume`: upgrade ZCode.
   - `generation: "missing"` → install the ZCode CLI, then `zcode login`. `ZCODE_CLI_BIN` pins a specific binary.

3. **Interpret auth + model**
   - `auth.ok: false` → instruct the user to run `!zcode login` (Z.AI or BigModel browser login), or configure a provider with an API key inside ZCode.
   - Report `config.default_model` / `config.reasoning_level`: ZCode has no per-run `--model` / `--effort`, so this is what every run uses. Change it inside ZCode (`/model`).

4. **Interpret MCP + roles**
   - MCP servers are managed inside ZCode (`/mcp`); doctor does not list them.
   - `roles.ok: false` means the plugin install is damaged — recommend reinstalling the plugin.

5. **Review gate toggle** (if flags provided)
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider zcode review-gate --enable")
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider zcode review-gate --disable")
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\" --provider zcode review-gate")   # status
   ```
   - The plugin always registers a Claude Code `Stop` hook running `scripts/review-gate.mjs`; it is a no-op until enabled. When enabled it asks ZCode to sanity-check each proposed response and blocks the stop on critical findings. It is fail-open (hook errors never block).
   - The toggle is a state file in the plugin data dir (`~/.kimi-plugin-cc/review-gate-zcode.json`): it takes effect on the next Stop — no `/reload-plugins` needed — and survives plugin updates/reinstalls. Each provider plugin (`/kimi`, `/codex`, `/zcode`) has its own gate and toggle.
   - The gate runs ZCode in its `plan` permission mode (plus the same prompt-level constraint) with ZCode's default model and reasoning level.
   - `KIMI_REVIEW_GATE_TIMEOUT_MS` sets the timeout (default 15 min — a slow gate check can hold a Stop that long).
   - Loop safeguards: the gate exits immediately when the Stop payload has `stop_hook_active`, and a circuit breaker allows the stop after 3 consecutive blocks for the same Claude session (`KIMI_REVIEW_GATE_MAX_BLOCKS` to override).

6. **Report status**

   ```
   | Check         | Status |
   |---------------|--------|
   | Binary        | zcode 0.18.0 |
   | Default model | zai/glm-5 (reasoning: high) |
   | Auth          | PASS (oauth) |
   | Roles         | PASS   |
   | Review gate   | off    |
   ```

## Notes

- Does not mutate user config without explicit flags.
- Never probes auth by making a model call.
- Safe to run at any time.
