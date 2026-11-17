#!/usr/bin/env node
import { readFile, access } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHandler } from './lib/commands.mjs';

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
 * process.env is inherited by git and kimi child processes — so only API
 * keys and numeric/enum tuning knobs are accepted. Anything that names a
 * command or a path (KIMI_NOTIFY_CMD, CODEX_CMD, KIMI_CLI_BIN,
 * KIMI_PLUGIN_DATA, KIMI_CODE_HOME, NODE_OPTIONS, GIT_*, DYLD_*, ...) must
 * come from the real environment.
 */
export const ENV_FILE_ALLOWLIST = [
  /^(TAVILY|FIRECRAWL|EXA|CONTEXT7)_API_KEY$/,
  /^KIMI_(DISPATCH|IDLE|DEEP_RESEARCH|REVIEW_GATE|HTTP|GIT_FETCH|CODEX)_TIMEOUT_MS$/,
  /^KIMI_CTX_CAP_[A-Z_]+_BYTES$/,
  /^KIMI_COST_PER_1M_(INPUT|OUTPUT|CACHED)$/,
  /^KIMI_(MAX_COST_USD|RETRY_BACKOFF_MS|PROMPT_ARG_MAX_BYTES|REVIEW_GATE_MAX_BLOCKS)$/,
  /^KIMI_(DOCS_PROVIDER|EFFORT_DEFAULTS|REVIEW_GATE_MODEL)$/,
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
  console.log(`Usage: broker.mjs <command> [options]
Commands:
  doctor             verify Kimi Code 0.x binary, config, auth, MCPs, and role prompts
  dispatch (--prompt <text> | --prompt-file <path|->) [--role coder|explore] [--background] [--model] [--session-id] [--mode]
           [--effort low|medium|high|xhigh|max] [--max-cost <usd>]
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

// Known flags per command (derived from what each cmd* handler actually
// reads). parseArgs normalizes `--foo-bar` to `foo_bar`; validation runs on
// the normalized names and reports them back in --kebab-case.
const DISPATCH_FLAGS = [
  'prompt', 'role', 'background', 'model', 'session_id', 'mode',
  'effort', 'effort_default', 'max_cost', 'auto_commit', 'force_dispatch',
  'skip_preflight', 'no_context', 'plan_review', 'diff_review', 'tag',
  'touches_paths', 'no_docs', 'docs_provider', 'research', 'deep_research',
  'patterns', 'force_commit', 'resume', 'force_resume', 'fresh', 'task_path',
  'prompt_file', 'continue_session',
];

// batch/next dispatch one session per task — a fixed --session-id would be
// shared by every task, so it is not accepted there.
const TASK_DISPATCH_FLAGS = DISPATCH_FLAGS.filter((f) => !['session_id', 'prompt', 'prompt_file', 'continue_session'].includes(f));

// Flags that never take a value. Every other flag consumes the next argv
// entry as its value even when it starts with "--" (a prompt or diff may).
const BOOLEAN_FLAGS = new Set([
  'background', 'force_dispatch', 'skip_preflight', 'no_context', 'plan_review',
  'diff_review', 'no_docs', 'research', 'deep_research', 'patterns', 'force_commit',
  'resume', 'force_resume', 'fresh', 'raw', 'verbose', 'restore', 'list', 'check',
  'yes', 'enable', 'disable', 'help',
]);

const KNOWN_FLAGS = {
  dispatch: DISPATCH_FLAGS,
  // INTERNAL: re-exec target for detached background cranks — not in usage/README.
  supervise: ['session_id'],
  doctor: [],
  status: ['session_id'],
  result: ['session_id', 'raw'],
  cancel: ['session_id'],
  'diff-capture': ['session_id', 'phase'],
  'branch-diff': ['base'],
  'working-diff': [],
  'latest-session': [],
  watch: ['session_id', 'verbose'],
  report: ['since', 'tag', 'format'],
  batch: [...TASK_DISPATCH_FLAGS, 'max_parallel'],
  next: [...TASK_DISPATCH_FLAGS, 'tasks_dir'],
  telemetry: ['session_id'],
  checkpoint: ['session_id', 'restore', 'list'],
  monitor: ['task_path', 'check'],
  prune: ['older_than', 'yes'],
  'review-gate': ['enable', 'disable'],
  'export-debug': ['session_id', 'output'],
  warnings: ['since'],
  'check-update': [],
};

// Tiny Levenshtein for "did you mean" suggestions on near-miss flags.
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[m][n];
}

// Every known non-boolean flag takes a value, even one starting with "--".
const KNOWN_VALUE_FLAGS = new Set(
  Object.values(KNOWN_FLAGS).flat().filter((f) => !BOOLEAN_FLAGS.has(f)),
);

function validateFlags(cmd, args) {
  const known = KNOWN_FLAGS[cmd];
  if (!known) return;
  for (const key of Object.keys(args)) {
    if (known.includes(key)) continue;
    const flag = `--${key.replace(/_/g, '-')}`;
    const valid = known.map((f) => `--${f.replace(/_/g, '-')}`);
    let suggestion = '';
    let best = null;
    for (const f of known) {
      const d = levenshtein(key, f);
      if (d <= 2 && (best === null || d < best.d)) best = { f, d };
    }
    if (best) suggestion = ` Did you mean --${best.f.replace(/_/g, '-')}?`;
    console.error(`Unknown flag ${flag} for "${cmd}".${suggestion}\nValid flags: ${valid.length ? valid.join(', ') : '(none)'}`);
    process.exit(1);
  }
}

export function parseArgs(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--') && a.length > 2) {
      const body = a.slice(2);
      const eq = body.indexOf('=');
      if (eq !== -1) {
        // --key=value: the value is taken verbatim (may be empty or start with --)
        args[body.slice(0, eq).replace(/-/g, '_')] = body.slice(eq + 1);
        continue;
      }
      const key = body.replace(/-/g, '_');
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key)) {
        // Booleans never swallow the next token, except an explicit true/false.
        if (next === 'true' || next === 'false') {
          args[key] = next;
          i++;
        } else {
          args[key] = true;
        }
      } else if (next !== undefined && (!next.startsWith('--') || KNOWN_VALUE_FLAGS.has(key))) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, args };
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

  validateFlags(cmd, args);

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
