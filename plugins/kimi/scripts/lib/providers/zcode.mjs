import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compareSemver } from '../semver.mjs';

/**
 * ZCode CLI provider (Z.AI's `zcode`).
 *
 * Headless runs are `zcode --prompt=<text> --output-format stream-json`. The
 * transcript is ZCode's session event stream, one event per line, every line
 * carrying the native `sessionId` (so no discovery marker is needed):
 *
 *   {"type":"turn.started","sessionId":"sess_…","payload":{…}}
 *   {"type":"model.streaming","payload":{"kind":"text_delta"|"reasoning_delta"|…,"delta":"…"}}
 *   {"type":"tool.updated","payload":{"kind":"scheduled","toolCallId","toolName","input"}}
 *   {"type":"tool.updated","payload":{"kind":"started"|"result"|"error","toolCallId",…}}
 *   {"type":"turn.completed","payload":{"response":"…","usage":{inputTokens,outputTokens,cacheReadTokens,…}}}
 *   {"type":"turn.failed","payload":{…}}
 *   {"type":"result","sessionId":"sess_…","response":"…","usage":{…}}   ← last line
 *
 * Access is enforced by ZCode's own permission layer: read-only runs use
 * `--mode plan` (non-read-only tools — Write/Edit, mutating Bash — are denied),
 * cranks `--mode yolo`. Tools that need a human (AskUserQuestion, and
 * ExitPlanMode, which would otherwise swallow a plan-mode run's final answer)
 * are removed — the run is unattended.
 *
 * The headless surface has no per-run model or reasoning-effort switch: both
 * come from the user's ZCode default model selection (`/model` in ZCode).
 * The provider therefore declares no effort levels and `modelSelectable:
 * false`; the broker rejects `--model` / `--effort` before any state is
 * written, and never passes either here.
 */

/**
 * Lowest CLI version verified against this adapter (stream-json event shape,
 * `--disallowed-tools`, plan-mode permission enforcement). Older builds may
 * work; doctor surfaces an upgrade recommendation.
 */
export const MIN_ZCODE_VERSION = '0.18.0';

/** ZCODE_CLI_BIN pins a specific install; read at call time so tests can repoint it. */
export function zcodeBin() {
  return process.env.ZCODE_CLI_BIN || 'zcode';
}

/** ZCode's storage root (ZCODE_STORAGE_DIR, as ZCode itself resolves it). */
function zcodeHome() {
  return process.env.ZCODE_STORAGE_DIR?.trim() || path.join(os.homedir(), '.zcode');
}

/** Tools an unattended run must never reach for (they wait on a human). */
export const UNATTENDED_DISALLOWED_TOOLS = ['AskUserQuestion', 'ExitPlanMode'];

/**
 * argv for a headless ZCode run.
 * - `--prompt=<text>` (not `-p <text>`): ZCode parses argv with node's strict
 *   parseArgs, which rejects a separate value that starts with "-".
 * - the working directory is the spawn cwd.
 */
export function buildZcodeArgs({ prompt, resumeSessionId, readOnly = false } = {}) {
  const args = [
    `--prompt=${prompt}`,
    '--output-format', 'stream-json',
    '--mode', readOnly ? 'plan' : 'yolo',
    `--disallowed-tools=${UNATTENDED_DISALLOWED_TOOLS.join(',')}`,
  ];
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  return args;
}

// ------------------------------------------------------------------
// Detection
// ------------------------------------------------------------------

let cached = null;

/**
 * Detect the ZCode CLI and verify the headless surface the broker uses
 * (`--prompt`, `--resume`). `zcode --version` reports the bundle version;
 * the CLI version comes from `zcode version`.
 *
 * @returns {Promise<{ok: boolean, bin: string, generation: 'zcode'|'unsupported'|'missing'|'unknown', version: string, error?: string, belowFloor?: boolean}>}
 */
export async function detectZcodeCli(opts = {}) {
  if (cached && !opts.fresh) return cached;
  const bin = opts.bin || zcodeBin();
  const execFileImpl = opts.execFileImpl || execFile;
  const probe = (args) => new Promise((resolve) => {
    execFileImpl(bin, args, { timeout: 15000 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });

  const result = await (async () => {
    const v = await probe(['version']);
    if (v.err) {
      return { ok: false, bin, generation: 'missing', version: '', error: String(v.stderr || v.err.message || 'spawn failed').trim() };
    }
    const out = v.stdout.trim();
    const m = out.match(/\d+\.\d+\.\d+/);
    if (!m) return { ok: false, bin, generation: 'unknown', version: out, error: `unrecognized version output: ${out}` };
    const h = await probe(['--help']);
    if (!isZcodeHelp(`${h.stdout}\n${h.stderr}`)) {
      return {
        ok: false, bin, generation: 'unsupported', version: m[0],
        error: 'this ZCode CLI has no headless `--prompt` / `--resume` surface — upgrade it',
      };
    }
    return { ok: true, bin, generation: 'zcode', version: m[0], belowFloor: compareSemver(m[0], MIN_ZCODE_VERSION) < 0 };
  })();

  cached = result;
  return result;
}

/** True when `zcode --help` advertises headless prompts and native resume. */
export function isZcodeHelp(help) {
  const text = String(help || '');
  return /--prompt\b/.test(text) && /--resume\b/.test(text) && /--mode\b/.test(text);
}

export async function assertZcodeSupported(opts = {}) {
  const d = await detectZcodeCli(opts);
  if (d.ok) return d;
  if (d.generation === 'missing') {
    throw new Error(`zcode binary not usable at "${d.bin}" (${d.error}). Install the ZCode CLI and run "zcode login".`);
  }
  if (d.generation === 'unsupported') {
    throw new Error(`ZCode CLI ${d.version} at "${d.bin}" is too old: ${d.error}.`);
  }
  throw new Error(`Could not determine the ZCode CLI version from "${d.bin}": ${d.error}`);
}

/** Test-only: clear the per-process detection cache. */
export function resetZcodeDetectionCache() {
  cached = null;
}

// ------------------------------------------------------------------
// Effort (none per run — see the module comment)
// ------------------------------------------------------------------

export const EFFORT_LEVELS = [];

export function normalizeEffort(value) {
  throw new Error(
    `Invalid --effort "${value}": ZCode has no per-run reasoning-effort switch. ` +
    'Set the reasoning level of your default model inside ZCode (/model) instead.'
  );
}

// ------------------------------------------------------------------
// Transcript adapter
// ------------------------------------------------------------------

export const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'web_search']);
export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'ApplyPatch', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash']);

/** Subagent sessions stream into the same transcript; only the main session counts. */
function isMainSession(id) {
  return typeof id === 'string' && id !== '' && !id.startsWith('sess_subagent_');
}

function toolEvent(name, input) {
  const args = input && typeof input === 'object' ? input : {};
  const p = args.file_path || args.path || args.notebook_path || '';
  if (READ_TOOLS.has(name)) {
    return name === 'Read'
      ? { kind: 'tool', category: 'read', name, path: p }
      : { kind: 'tool', category: 'read', name, path: p, query: args.pattern || args.query || args.url || p };
  }
  if (WRITE_TOOLS.has(name)) return { kind: 'tool', category: 'write', name, path: p };
  if (SHELL_TOOLS.has(name)) return { kind: 'tool', category: 'shell', name, command: String(args.command || '') };
  return { kind: 'tool', category: 'other', name: name || 'tool' };
}

function toolUpdateEvents(payload) {
  const id = payload.toolCallId || '';
  switch (payload.kind) {
    case 'scheduled':
      return [toolEvent(payload.toolName, payload.input)];
    case 'started':
      return [{ kind: 'busy', id }];
    case 'result': {
      const content = payload.result?.content;
      const chars = typeof content === 'string' ? content.length : 0;
      return chars ? [{ kind: 'settled', id }, { kind: 'input', chars }] : [{ kind: 'settled', id }];
    }
    case 'error':
      return [{ kind: 'settled', id }];
    default:
      return []; // progress, batch
  }
}

function errorMessageOf(payload) {
  const e = payload?.error;
  return (typeof e === 'string' ? e : e?.message) || payload?.message || 'turn failed';
}

/** One `zcode --output-format stream-json` line → normalized events (see providers/index.mjs). */
export function parseZcodeLine(obj) {
  if (!obj || typeof obj !== 'object') return [];
  // The closing summary repeats the final turn's response and usage; only
  // the session id is taken from it (turn.completed carries the rest).
  if (obj.type === 'result') {
    return isMainSession(obj.sessionId) ? [{ kind: 'session', id: obj.sessionId }] : [];
  }
  if (!isMainSession(obj.sessionId)) return [];
  const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
  switch (obj.type) {
    case 'turn.started':
      return [{ kind: 'session', id: obj.sessionId }];
    case 'model.streaming':
      // Deltas only measure volume: the final answer comes whole in turn.completed.
      return (payload.kind === 'text_delta' || payload.kind === 'reasoning_delta') && payload.delta
        ? [{ kind: 'output', chars: String(payload.delta).length }]
        : [];
    case 'tool.updated':
      return toolUpdateEvents(payload);
    case 'turn.completed': {
      const events = [];
      if (payload.response) events.push({ kind: 'assistant', text: String(payload.response) });
      const u = payload.usage;
      if (u && typeof u === 'object') {
        events.push({
          kind: 'usage',
          prompt: Number(u.inputTokens) || 0,
          completion: Number(u.outputTokens) || 0,
          cached: Number(u.cacheReadTokens) || 0,
        });
      }
      return events;
    }
    case 'turn.failed':
      return [{ kind: 'error', message: errorMessageOf(payload) }];
    default:
      return [];
  }
}

// ------------------------------------------------------------------
// doctor (no quota spent; never reads secret values)
// ------------------------------------------------------------------

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf-8'));
  } catch {
    return null;
  }
}

async function doctor() {
  const checks = {};
  const cli = await detectZcodeCli({ fresh: true });
  checks.binary = {
    ok: cli.ok,
    bin: cli.bin,
    version: cli.version || null,
    generation: cli.generation,
    ...(cli.error ? { error: cli.error } : {}),
    ...(cli.generation === 'missing' ? { hint: 'Install the ZCode CLI, then: zcode login' } : {}),
    ...(cli.belowFloor ? { upgrade_recommended: `ZCode >= ${MIN_ZCODE_VERSION} recommended (detected ${cli.version})` } : {}),
  };

  // Provider/model configuration: only ids and names are read — never keys.
  const providerFile = path.join(zcodeHome(), 'v2', 'provider_config.json');
  const providerCfg = (await readJson(providerFile))?.config || null;
  const providers = (providerCfg?.providerConfigRules?.providerRules || [])
    .map((r) => r?.providerId)
    .filter((id) => typeof id === 'string' && id);
  const sel = providerCfg?.defaultModelSelection;
  checks.config = {
    ok: true,
    path: providerFile,
    present: providerCfg !== null,
    ...(sel?.modelId
      ? { default_model: `${sel.providerId ? `${sel.providerId}/` : ''}${sel.modelId}`, reasoning_level: sel.options?.reasoningLevel || null }
      : {}),
  };

  // Auth — a Z.AI / BigModel OAuth login, or a provider configured with its
  // own API key. Only the credential store's key NAMES are inspected.
  const credFile = path.join(zcodeHome(), 'v2', 'credentials.json');
  const creds = await readJson(credFile);
  const oauth = creds && typeof creds === 'object'
    ? Object.keys(creds).filter((k) => /^oauth:.+:access_token$/.test(k)).map((k) => k.split(':')[1])
    : [];
  checks.auth = {
    ok: oauth.length > 0 || providers.length > 0,
    via: oauth.length > 0 ? 'oauth' : providers.length > 0 ? 'provider' : null,
    path: credFile,
    oauth,
    providers,
  };
  if (!checks.auth.ok) checks.auth.hint = 'Run: zcode login (or configure a provider with an API key inside ZCode)';

  // MCP servers are managed inside ZCode (`/mcp`); there is no headless listing.
  checks.mcp = { ok: true, servers: null, names: [], note: 'managed inside ZCode (/mcp)' };
  return checks;
}

// ------------------------------------------------------------------
// Provider
// ------------------------------------------------------------------

export const zcodeProvider = Object.freeze({
  name: 'zcode',
  displayName: 'ZCode',
  envPrefix: 'ZCODE',
  bin: zcodeBin,
  detect: detectZcodeCli,
  assertSupported: assertZcodeSupported,
  effortLevels: EFFORT_LEVELS,
  normalizeEffort,
  modelSelectable: false,
  // `--prompt` takes the text itself; there is no stdin/file form.
  promptTransport: 'argv',
  buildInvocation: ({ prompt, model, effort, resumeSessionId, readOnly }) => {
    if (model || effort) {
      throw new Error('ZCode runs use the default model and reasoning level configured in ZCode; --model/--effort are not supported');
    }
    return { args: buildZcodeArgs({ prompt, resumeSessionId, readOnly }), env: { ...process.env }, stdin: null };
  },
  // ZCode retries transient upstream errors internally.
  transientExitCodes: new Set(),
  parseLine: parseZcodeLine,
  // Rough GLM-class rates for the live estimate only (exact usage is reported).
  costRates: () => ({
    input: Number(process.env.ZCODE_COST_PER_1M_INPUT || 0.6),
    output: Number(process.env.ZCODE_COST_PER_1M_OUTPUT || 2.2),
    cached: Number(process.env.ZCODE_COST_PER_1M_CACHED || 0.11),
  }),
  handoff: (id) => ({ handoff: `${zcodeBin()} --resume ${id}` }),
  doctor,
});
