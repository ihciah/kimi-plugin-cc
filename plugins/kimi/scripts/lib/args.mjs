/**
 * The broker's command-line grammar: known flags per command, boolean vs
 * value flags, and the parser. Shared by broker.mjs and the review-gate hook.
 */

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
export const BOOLEAN_FLAGS = new Set([
  'background', 'force_dispatch', 'skip_preflight', 'no_context', 'plan_review',
  'diff_review', 'no_docs', 'research', 'deep_research', 'patterns', 'force_commit',
  'resume', 'force_resume', 'fresh', 'raw', 'verbose', 'restore', 'list', 'check',
  'yes', 'enable', 'disable', 'help',
]);

/**
 * Flags every command accepts. `--provider kimi|codex|zcode` selects the
 * agent CLI (default kimi): the /codex:* and /zcode:* commands pass their own.
 * Session-bound commands (status/result/cancel/watch/...) take the provider
 * from the session's meta; for them it only scopes the "latest session"
 * fallback and list views.
 */
export const GLOBAL_FLAGS = ['provider'];

export const KNOWN_FLAGS = {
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
  [...GLOBAL_FLAGS, ...Object.values(KNOWN_FLAGS).flat()].filter((f) => !BOOLEAN_FLAGS.has(f)),
);

/**
 * @returns {string|null} an "Unknown flag" diagnostic (with a did-you-mean
 *   suggestion), or null when every flag is known for `cmd`
 */
export function flagError(cmd, args) {
  const known = KNOWN_FLAGS[cmd];
  if (!known) return null;
  const accepted = [...known, ...GLOBAL_FLAGS];
  for (const key of Object.keys(args)) {
    if (accepted.includes(key)) continue;
    const flag = `--${key.replace(/_/g, '-')}`;
    const valid = accepted.map((f) => `--${f.replace(/_/g, '-')}`);
    let suggestion = '';
    let best = null;
    for (const f of accepted) {
      const d = levenshtein(key, f);
      if (d <= 2 && (best === null || d < best.d)) best = { f, d };
    }
    if (best) suggestion = ` Did you mean --${best.f.replace(/_/g, '-')}?`;
    return `Unknown flag ${flag} for "${cmd}".${suggestion}\nValid flags: ${valid.join(', ')}`;
  }
  return null;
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
