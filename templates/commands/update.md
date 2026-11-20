---
name: {{provider}}:update
description: Check for plugin updates and install the latest version.
argument-hint: [--check-only]
allowed-tools: [Bash, Read]
---

# /{{provider}}:update

> Check for updates and install the latest version of the {{Agent}} plugin.

## Usage

```
/{{provider}}:update
/{{provider}}:update --check-only
```

## Process

1. **Check current version**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} check-update")
   ```

2. **Marketplace install (`install: "marketplace"`)**
   - There is no git checkout to pull; tell the user to run `/plugin marketplace update ihciah-kimi`, update `{{provider}}@ihciah-kimi` from `/plugin`, then `/reload-plugins`. Stop here.

3. **If behind (`behind: true`)**
   - `check-update` resolves the plugin repo from the broker's own location and prints the exact command in `update_command` — run that, never a pull in the user's project repo:
   ```
   Bash("cd \"<plugin-repo-path from update_command>\" && git pull")
   ```
   - Verify with `git log --oneline -1`

4. **Reload plugin**
   ```
   /reload-plugins
   ```

5. **Verify new version**
   ```
   Bash("node \"${CLAUDE_PLUGIN_ROOT}/scripts/broker.mjs\"{{P}} check-update")
   ```

6. **Report**

   ```
   | Check        | Before | After | Status |
   |--------------|--------|-------|--------|
   | Version      | 0.2.1  | 0.3.0 | ✅     |
   | Git pull     | —      | —     | ✅     |
   | Plugin reload| —      | —     | ✅     |
   ```

## `--check-only`

Reports whether an update is available without installing it:

```
/{{provider}}:update --check-only
# → Update available: 0.2.1 → 0.3.0
# → Run /{{provider}}:update to install
```

## Notes

- Requires the plugin was installed from git (not npm)
- If installed via `/plugin marketplace add ihciah/kimi-plugin-cc`, update through `/plugin` instead
- Safe to run at any time — does nothing if already on latest
