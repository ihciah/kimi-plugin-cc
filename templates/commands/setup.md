---
name: {{provider}}:setup
{{#kimi}}
description: Verify Kimi Code install, auth, role prompts, MCPs, review gate, and AFK defaults.
argument-hint: [--enable-review-gate] [--disable-review-gate] [--enable-afk-default] [--disable-afk-default]
{{/kimi}}
{{#codex}}
description: Verify Codex CLI install, auth, role prompts, MCPs, and the review gate.
argument-hint: [--enable-review-gate] [--disable-review-gate]
{{/codex}}
{{#zcode}}
description: Verify ZCode CLI install, auth, default model, role prompts, and the review gate.
argument-hint: [--enable-review-gate] [--disable-review-gate]
{{/zcode}}
allowed-tools: [Bash, Read, Write, Edit]
---

# /{{provider}}:setup

{{#kimi}}
> Verify the Kimi Code installation, auth, MCP config, and configure the review gate and AFK defaults.
{{/kimi}}
{{#codex}}
> Verify the Codex CLI installation, auth, MCP config, and configure the review gate.
{{/codex}}
{{#zcode}}
> Verify the ZCode CLI installation, auth, default model, and configure the review gate.
{{/zcode}}

## Process

1. **Run the broker doctor**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} doctor")
   ```
{{#kimi}}
   This reports, as JSON: binary generation + version, `kimi doctor` config validation, auth state (no quota spent), configured MCP servers, and role-prompt availability.

2. **Interpret the binary check**
   - `generation: "kimi-code"` (0.x / 2.x) → OK.
   - `generation: "legacy"` (1.x) → tell the user to migrate: `npm i -g @moonshot-ai/kimi-code`, or run `/upgrade` inside the legacy CLI (it migrates config and sessions automatically).
   - `generation: "missing"` → install Kimi Code: `npm i -g @moonshot-ai/kimi-code` (or the native installer from https://www.kimi.com/code), then `kimi login`.

3. **Interpret auth**
   - `auth.ok: false` → instruct the user to run `!kimi login` (device-code flow, no TUI needed).
{{/kimi}}
{{#codex}}
   This reports, as JSON: binary version + headless surface (`codex exec --json`, `codex exec resume`), config file location, auth state via `codex login status` (no quota spent), enabled MCP servers, and role-prompt availability.

2. **Interpret the binary check**
   - `generation: "codex"` → OK.
   - `generation: "unsupported"` → the CLI is too old for `codex exec --json` / `codex exec resume`: `npm i -g @openai/codex@latest`.
   - `generation: "missing"` → install the Codex CLI: `npm i -g @openai/codex`, then `codex login`. `CODEX_CLI_BIN` pins a specific binary.

3. **Interpret auth**
   - `auth.ok: false` → instruct the user to run `!codex login` (or `!codex login --device-auth` without a browser, `!codex login --with-api-key` for an API key).
{{/codex}}
{{#zcode}}
   This reports, as JSON: CLI version + headless surface (`--prompt`, `--resume`), the default model and reasoning level from ZCode's provider config, auth state (OAuth login or a configured API-key provider — key names only, never secret values; no quota spent), and role-prompt availability.

2. **Interpret the binary check**
   - `generation: "zcode"` → OK. An `upgrade_recommended` note means the CLI predates the version this plugin was verified against.
   - `generation: "unsupported"` → the CLI has no headless `--prompt` / `--resume`: upgrade ZCode.
   - `generation: "missing"` → install the ZCode CLI, then `zcode login`. `ZCODE_CLI_BIN` pins a specific binary.

3. **Interpret auth + model**
   - `auth.ok: false` → instruct the user to run `!zcode login` (Z.AI or BigModel browser login), or configure a provider with an API key inside ZCode.
   - Report `config.default_model` / `config.reasoning_level`: ZCode has no per-run `--model` / `--effort`, so this is what every run uses. Change it inside ZCode (`/model`).
{{/zcode}}

4. **Interpret MCP + roles**
{{^zcode}}
   - Report the configured MCP server count and names.
{{/zcode}}
{{#zcode}}
   - MCP servers are managed inside ZCode (`/mcp`); doctor does not list them.
{{/zcode}}
   - `roles.ok: false` means the plugin install is damaged — recommend reinstalling the plugin.

5. **Review gate toggle** (if flags provided)
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} review-gate --enable")
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} review-gate --disable")
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} review-gate")   # status
   ```
   - The plugin always registers a Claude Code `Stop` hook running `scripts/review-gate.mjs`; it is a no-op until enabled. When enabled it asks {{Agent}} to sanity-check each proposed response and blocks the stop on critical findings. It is fail-open (hook errors never block).
   - The toggle is a state file in the plugin data dir (`~/.kimi-plugin-cc/{{gateStateFile}}`): it takes effect on the next Stop — no `/reload-plugins` needed — and survives plugin updates/reinstalls. Each provider plugin (`/kimi`, `/codex`, `/zcode`) has its own gate and toggle.
{{#kimi}}
   - The gate runs Kimi read-only (prompt-level constraint: no file writes, no mutating commands, no subagents) at low thinking effort.
{{/kimi}}
{{#codex}}
   - The gate runs Codex in its `read-only` sandbox (plus the same prompt-level constraint) at low reasoning effort.
{{/codex}}
{{#zcode}}
   - The gate runs ZCode in its `plan` permission mode (plus the same prompt-level constraint) with ZCode's default model and reasoning level.
   - `KIMI_REVIEW_GATE_TIMEOUT_MS` sets the timeout (default 15 min — a slow gate check can hold a Stop that long).
{{/zcode}}
{{^zcode}}
   - `{{envPrefix}}_REVIEW_GATE_MODEL` overrides the model, `{{envPrefix}}_REVIEW_GATE_EFFORT` the effort (default `low`), `KIMI_REVIEW_GATE_TIMEOUT_MS` the timeout (default 15 min — a slow gate check can hold a Stop that long).
{{/zcode}}
   - Loop safeguards: the gate exits immediately when the Stop payload has `stop_hook_active`, and a circuit breaker allows the stop after 3 consecutive blocks for the same Claude session (`KIMI_REVIEW_GATE_MAX_BLOCKS` to override).

{{#kimi}}
6. **AFK default toggle** (if flags provided)
   - `--enable-afk-default`: set `default_permission_mode = "auto"` in `~/.kimi-code/config.toml` (edit the existing key if present).
   - `--disable-afk-default`: set it back to `"default"`.
   - Note: broker dispatches already run headless with auto permission — this toggle governs *interactive* `kimi` sessions.

7. **Report status**

   ```
   | Check         | Status |
   |---------------|--------|
   | Binary        | kimi-code 0.28.1 |
   | Config        | PASS (kimi doctor) |
   | Auth          | PASS   |
   | MCPs          | 3      |
   | Roles         | PASS   |
   | Review gate   | off    |
   | AFK default   | on     |
   ```
{{/kimi}}
{{#codex}}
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
{{/codex}}
{{#zcode}}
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
{{/zcode}}

## Notes

- Does not mutate user config without explicit flags.
- Never probes auth by making a model call.
- Safe to run at any time.
