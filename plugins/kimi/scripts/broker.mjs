#!/usr/bin/env node
import { readFile, access } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHandler } from './lib/commands.mjs';
import { parseArgs, flagError } from './lib/args.mjs';
import { getProvider, providerNames } from './lib/providers/index.mjs';

export { parseArgs } from './lib/args.mjs';

// Locate .env: cwd first (historic behavior), then walk UP toward the git
// repo root so invoking the broker from a subdirectory still finds it.
// Stops at the first directory containing .git (the repo root) and never
// reads anything above it.
async function findEnvFile() {
  let dir = process.cwd();
  while (true) {
    const candidate = path.join(dir, '.env');
    try {
      await access(candidate);
      return candidate;
    } catch {
      // not here — keep walking
    }
    try {
      await access(path.join(dir, '.git'));
      return null; // repo root reached without finding .env — stop
    } catch {
      // not the root yet
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null; // filesystem root
    dir = parent;
  }
}

/**
 * .env keys the broker will import. A repo's .env is UNTRUSTED input (you
 * may run the plugin in a freshly cloned repo), and everything in
 * process.env is inherited by git and agent child processes — so only API
 * keys and numeric/enum tuning knobs are accepted. Anything that names a
 * command or a path (KIMI_NOTIFY_CMD, KIMI_CLI_BIN, CODEX_CLI_BIN, ZCODE_CLI_BIN,
 * KIMI_PLUGIN_DATA, KIMI_CODE_HOME, CODEX_HOME, ZCODE_STORAGE_DIR, NODE_OPTIONS, GIT_*,
 * DYLD_*, ...) must come from the real environment.
 */
export const ENV_FILE_ALLOWLIST = [
  /^(TAVILY|FIRECRAWL|EXA|CONTEXT7)_API_KEY$/,
  /^KIMI_(DISPATCH|IDLE|DEEP_RESEARCH|REVIEW_GATE|HTTP|GIT_FETCH|CODEX)_TIMEOUT_MS$/,
  /^KIMI_CTX_CAP_[A-Z_]+_BYTES$/,
  /^(KIMI|CODEX|ZCODE)_COST_PER_1M_(INPUT|OUTPUT|CACHED)$/,
  /^KIMI_(MAX_COST_USD|RETRY_BACKOFF_MS|PROMPT_ARG_MAX_BYTES|REVIEW_GATE_MAX_BLOCKS)$/,
  /^KIMI_(DOCS_PROVIDER|EFFORT_DEFAULTS)$/,
  /^(KIMI|CODEX)_REVIEW_GATE_(MODEL|EFFORT)$/,
];

export function envKeyAllowed(key) {
  return ENV_FILE_ALLOWLIST.some((re) => re.test(key));
}

// Load .env if present (Node 20+ --env-file is preferred, but this works everywhere)
async function loadEnv() {
  const file = await findEnvFile();
  if (!file) return;
  let data;
  try {
    data = await readFile(file, 'utf-8');
  } catch {
    return;
  }
  const ignored = [];
  for (const line of data.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, '').trim();
    let value = trimmed.slice(eq + 1).trim();
    // Remove surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!key || process.env[key] !== undefined) continue;
    if (!envKeyAllowed(key)) {
      ignored.push(key);
      continue;
    }
    process.env[key] = value;
  }
  if (ignored.length && process.env.KIMI_ENV_DEBUG) {
    process.stderr.write(`[broker] ignored non-allowlisted .env keys: ${ignored.join(', ')}\n`);
  }
}

function usage(exitCode = 1) {
  console.log(`Usage: broker.mjs [--provider ${providerNames().join('|')}] <command> [options]
Global:
  --provider         agent CLI to drive (default kimi). Session-bound commands
                     use the session's own provider; this scopes "latest session"
                     and list views.
Commands:
  doctor             verify the agent CLI binary, config, auth, MCPs, and role prompts
  dispatch (--prompt <text> | --prompt-file <path|->) [--role coder|explore] [--background] [--model] [--session-id] [--mode]
           [--effort <level>] [--max-cost <usd>]
           [--auto-commit on|off|on-clean] [--force-dispatch] [--skip-preflight] [--no-context]
           [--plan-review] [--diff-review] [--tag <tag>] [--touches-paths <csv>]
           [--no-docs] [--docs-provider context7|firecrawl] [--research] [--deep-research] [--patterns] [--force-commit] [--resume] [--force-resume]
           [--continue-session <id>]
  status [--session-id <id>]
  result [--session-id <id>] [--raw]
  cancel [--session-id <id>]
  diff-capture --session-id <id> --phase <pre|post>
  branch-diff --base <ref>
  working-diff
  latest-session
  watch --session-id <id> [--verbose]
  report [--since <iso>] [--tag <tag>] [--format table|json|md]
  batch <glob> [--max-parallel N] [--force-dispatch] [--skip-preflight]
  next [--tasks-dir <dir>] [--force-dispatch] [--skip-preflight] [--model <model>]
  telemetry --session-id <id>
  checkpoint --session-id <id> [--restore] [--list]
  monitor --task-path <path> [--check]
  prune [--older-than 30d] [--yes]
  review-gate [--enable|--disable]
  export-debug [--session-id <id>] [--output <path>]
  warnings [--since <iso>]
  check-update

Exit codes (dispatch):
  0  ok / dispatched
  2  origin-diverged   (local branch diverged from origin on touches_paths)
  3  buggy-evals       (preflight found broken eval bodies — fix the spec)
  4  review-pause      (plan-review or diff-review returned CONCERN/REVISE/REJECT)
  5  checkpoint-conflict (resume could not re-apply the stashed checkpoint)
  6  timeout           (wall-clock or idle-output watchdog killed a hung crank)
`);
  process.exit(exitCode);
}

async function main() {
  await loadEnv();
  const { positional, args } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (cmd === 'help' || args.help) {
    usage(0);
  }

  const handler = getHandler(cmd);

  if (!handler) {
    usage();
  }

  const error = flagError(cmd, args);
  if (error) {
    console.error(error);
    process.exit(1);
  }
  // Validate the provider once, up front (throws "Unknown provider ...").
  if (args.provider === true) throw new Error(`--provider needs a value: ${providerNames().join(', ')}`);
  args.provider = getProvider(args.provider).name;

  await handler(args, positional);
}

// Run only as a CLI — importing this module (tests) must not execute it.
function isMainModule() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
