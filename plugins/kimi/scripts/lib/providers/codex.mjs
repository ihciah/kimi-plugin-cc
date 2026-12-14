import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from '../exec.mjs';
import { effortNormalizer } from '../effort.mjs';

/**
 * OpenAI Codex CLI provider.
 *
 * Headless runs are `codex exec --json … -` with the prompt on stdin (no
 * argv size limit). The transcript is Codex's JSONL event stream:
 *
 *   {"type":"thread.started","thread_id":"…"}            ← first line: the native session id
 *   {"type":"turn.started"}
 *   {"type":"item.started","item":{"id","type":"command_execution",…}}
 *   {"type":"item.completed","item":{"id","type":"agent_message","text":"…"}}
 *   {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens",…}}
 *   {"type":"turn.failed","error":{"message"}} / {"type":"error","message"}
 *
 * Item types: agent_message, reasoning, command_execution, file_change,
 * mcp_tool_call, web_search, todo_list, error.
 *
 * Unlike Kimi Code, Codex enforces the role's access level itself: read-only
 * roles run in the `read-only` sandbox, coders in `workspace-write` (writes
 * confined to the working tree). Approvals are always `never` — the run is
 * unattended. Resume is native: `codex exec resume <thread_id> -`.
 */

/** CODEX_CLI_BIN pins a specific install; read at call time so tests can repoint it. */
export function codexBin() {
  return process.env.CODEX_CLI_BIN || 'codex';
}

function codexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

/** Reasoning-effort levels accepted by Codex (`model_reasoning_effort`). */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

export const normalizeEffort = effortNormalizer(EFFORT_LEVELS);

/**
 * argv for a headless Codex run; the prompt is read from stdin (`-`).
 * Config overrides (`-c key=value`, TOML values) work identically on
 * `exec` and `exec resume`, so both share one option list.
 */
export function buildCodexArgs({ model, effort, resumeSessionId, readOnly = false } = {}) {
  const opts = [
    '--json',
    // The broker decides the working tree (repo root, or cwd outside git).
    '--skip-git-repo-check',
    '-c', `sandbox_mode="${readOnly ? 'read-only' : 'workspace-write'}"`,
    '-c', 'approval_policy="never"',
  ];
  if (model) opts.push('-m', model);
  if (effort) opts.push('-c', `model_reasoning_effort="${normalizeEffort(effort)}"`);
  return resumeSessionId
    ? ['exec', 'resume', ...opts, resumeSessionId, '-']
    : ['exec', ...opts, '-'];
}

// ------------------------------------------------------------------
// Detection
// ------------------------------------------------------------------

let cached = null;

/**
 * Detect the Codex CLI and verify the headless surface the broker uses
 * (`codex exec --json`, `codex exec resume`).
 *
 * @returns {Promise<{ok: boolean, bin: string, generation: 'codex'|'unsupported'|'missing'|'unknown', version: string, error?: string}>}
 */
export async function detectCodexCli(opts = {}) {
  if (cached && !opts.fresh) return cached;
  const bin = opts.bin || codexBin();
  const execFileImpl = opts.execFileImpl || execFile;
  const probe = (args) => new Promise((resolve) => {
    execFileImpl(bin, args, { timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });

  const result = await (async () => {
    const v = await probe(['--version']);
    if (v.err) {
      return { ok: false, bin, generation: 'missing', version: '', error: String(v.stderr || v.err.message || 'spawn failed').trim() };
    }
    const out = v.stdout.trim();
    const m = out.match(/\d+\.\d+\.\d+/);
    if (!m) return { ok: false, bin, generation: 'unknown', version: out, error: `unrecognized version output: ${out}` };
    const h = await probe(['exec', '--help']);
    const help = `${h.stdout}\n${h.stderr}`;
    if (!isCodexExecHelp(help)) {
      return {
        ok: false, bin, generation: 'unsupported', version: m[0],
        error: 'this Codex CLI has no `codex exec --json` / `codex exec resume` — upgrade it',
      };
    }
    return { ok: true, bin, generation: 'codex', version: m[0] };
  })();

  cached = result;
  return result;
}

/** True when `codex exec --help` advertises JSONL output and native resume. */
export function isCodexExecHelp(help) {
  const text = String(help || '');
  return /--json\b/.test(text) && /\bresume\b/.test(text);
}

export async function assertCodexSupported(opts = {}) {
  const d = await detectCodexCli(opts);
  if (d.ok) return d;
  if (d.generation === 'missing') {
    throw new Error(`codex binary not usable at "${d.bin}" (${d.error}). Install the Codex CLI (npm i -g @openai/codex) and run "codex login".`);
  }
  if (d.generation === 'unsupported') {
    throw new Error(`Codex CLI ${d.version} at "${d.bin}" is too old: ${d.error} (npm i -g @openai/codex@latest).`);
  }
  throw new Error(`Could not determine the Codex CLI version from "${d.bin}": ${d.error}`);
}

/** Test-only: clear the per-process detection cache. */
export function resetCodexDetectionCache() {
  cached = null;
}

// ------------------------------------------------------------------
// Transcript adapter
// ------------------------------------------------------------------

/**
 * Codex runs every shell command through a login shell
 * (`/bin/zsh -lc 'npm test'`). Unwrap it so the command can be classified
 * (read / write / verify) like any other.
 */
export function unwrapShellCommand(cmd) {
  const s = String(cmd || '').trim();
  const m = s.match(/^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+([\s\S]+)$/);
  if (!m) return s;
  const body = m[1].trim();
  const q = body[0];
  if ((q === "'" || q === '"') && body.endsWith(q) && body.length >= 2) {
    const inner = body.slice(1, -1);
    // '\'' is how a single quote survives inside single quotes.
    return q === "'" ? inner.replace(/'\\''/g, "'") : inner.replace(/\\(["\\$`])/g, '$1');
  }
  return body;
}

function itemEvents(item, phase) {
  if (!item || typeof item !== 'object') return [];
  const id = item.id || '';
  const busyTypes = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search']);
  if (phase === 'started') {
    return busyTypes.has(item.type) ? [{ kind: 'busy', id }] : [];
  }
  const events = busyTypes.has(item.type) ? [{ kind: 'settled', id }] : [];
  switch (item.type) {
    case 'agent_message':
      if (item.text) {
        events.push({ kind: 'output', chars: item.text.length });
        events.push({ kind: 'assistant', text: item.text });
      }
      break;
    case 'reasoning':
      if (item.text) {
        events.push({ kind: 'output', chars: item.text.length });
        events.push({ kind: 'reasoning', text: item.text });
      }
      break;
    case 'command_execution':
      events.push({ kind: 'tool', category: 'shell', name: 'shell', command: unwrapShellCommand(item.command) });
      if (item.aggregated_output) events.push({ kind: 'input', chars: String(item.aggregated_output).length });
      break;
    case 'file_change':
      for (const c of Array.isArray(item.changes) ? item.changes : []) {
        events.push({ kind: 'tool', category: 'write', name: 'apply_patch', path: c.path || '' });
      }
      break;
    case 'web_search':
      events.push({ kind: 'tool', category: 'read', name: 'web_search', query: item.query || '' });
      break;
    case 'mcp_tool_call':
      events.push({ kind: 'tool', category: 'other', name: [item.server, item.tool].filter(Boolean).join('.') || 'mcp' });
      break;
    default:
      break; // todo_list, error (config warnings), unknown future item types
  }
  return events;
}

/** One `codex exec --json` line → normalized events (see providers/index.mjs). */
export function parseCodexLine(obj) {
  if (!obj || typeof obj !== 'object') return [];
  switch (obj.type) {
    case 'thread.started':
      return obj.thread_id ? [{ kind: 'session', id: obj.thread_id }] : [];
    case 'item.started':
      return itemEvents(obj.item, 'started');
    case 'item.completed':
      return itemEvents(obj.item, 'completed');
    case 'turn.completed': {
      const u = obj.usage || {};
      return [{
        kind: 'usage',
        prompt: Number(u.input_tokens) || 0,
        completion: Number(u.output_tokens) || 0,
        cached: Number(u.cached_input_tokens) || 0,
      }];
    }
    case 'turn.failed':
      return [{ kind: 'error', message: obj.error?.message || 'turn failed' }];
    case 'error':
      return [{ kind: 'error', message: obj.message || 'error' }];
    default:
      return [];
  }
}

// ------------------------------------------------------------------
// doctor (no quota spent)
// ------------------------------------------------------------------

async function doctor() {
  const checks = {};
  const cli = await detectCodexCli({ fresh: true });
  checks.binary = {
    ok: cli.ok,
    bin: cli.bin,
    version: cli.version || null,
    generation: cli.generation,
    ...(cli.error ? { error: cli.error } : {}),
    ...(cli.generation === 'missing' ? { hint: 'Install: npm i -g @openai/codex, then codex login' } : {}),
    ...(cli.generation === 'unsupported' ? { hint: 'Upgrade: npm i -g @openai/codex@latest' } : {}),
  };

  const configFile = path.join(codexHome(), 'config.toml');
  let configPresent = false;
  try {
    await access(configFile);
    configPresent = true;
  } catch { /* defaults apply */ }
  checks.config = { ok: true, path: configFile, present: configPresent };

  if (cli.ok) {
    // `codex login status` reads the local credential store — no model call.
    const r = await run(cli.bin, ['login', 'status'], { timeout: 15000 });
    const detail = (r.stdout + r.stderr).trim().split('\n').pop() || '';
    checks.auth = { ok: r.code === 0, detail };
    if (r.code !== 0) checks.auth.hint = 'Run: codex login (or codex login --with-api-key)';

    const m = await run(cli.bin, ['mcp', 'list', '--json'], { timeout: 15000 });
    let names = [];
    try {
      names = JSON.parse(m.stdout).filter((s) => s && s.enabled !== false).map((s) => s.name);
    } catch { /* no MCP listing */ }
    checks.mcp = { ok: true, servers: names.length, names };
  } else {
    checks.auth = { ok: false, detail: 'codex binary unavailable' };
    checks.mcp = { ok: true, servers: 0, names: [] };
  }
  return checks;
}

// ------------------------------------------------------------------
// Provider
// ------------------------------------------------------------------

export const codexProvider = Object.freeze({
  name: 'codex',
  displayName: 'Codex',
  envPrefix: 'CODEX',
  bin: codexBin,
  detect: detectCodexCli,
  assertSupported: assertCodexSupported,
  effortLevels: EFFORT_LEVELS,
  normalizeEffort,
  // At `high`, Codex reviews tended to stop after a few files with a progress
  // summary instead of a finished review; xhigh, Codex's top level, finishes them.
  modeEffortDefaults: Object.freeze({ review: 'xhigh', challenge: 'xhigh' }),
  modelSelectable: true,
  promptTransport: 'stdin',
  buildInvocation: ({ prompt, model, effort, resumeSessionId, readOnly }) => ({
    args: buildCodexArgs({ model, effort, resumeSessionId, readOnly }),
    env: { ...process.env },
    stdin: prompt,
  }),
  // Codex retries transient upstream errors internally.
  transientExitCodes: new Set(),
  parseLine: parseCodexLine,
  costRates: () => ({
    input: Number(process.env.CODEX_COST_PER_1M_INPUT || 1.25),
    output: Number(process.env.CODEX_COST_PER_1M_OUTPUT || 10.0),
    cached: Number(process.env.CODEX_COST_PER_1M_CACHED || 0.125),
  }),
  handoff: (id) => ({ handoff: `${codexBin()} resume ${id}` }),
  doctor,
});
