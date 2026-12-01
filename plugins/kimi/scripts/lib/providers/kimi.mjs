import { execFile } from 'node:child_process';
import { readFile, readdir, open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from '../exec.mjs';
import { compareSemver } from '../semver.mjs';
import { effortNormalizer } from '../effort.mjs';

/**
 * Kimi Code provider (0.x and 2.x; the legacy Python kimi-cli 1.x is
 * rejected — its flags --print, --work-dir, --agent-file do not exist on
 * Kimi Code).
 *
 * Headless runs are `kimi --output-format stream-json -p <prompt>`. The
 * transcript is one `{role, content, tool_calls|tool_call_id}` object per
 * line; the native session id only appears at the very end (a
 * `session.resume_hint` meta line), so a running crank is identified by an
 * inert prompt marker matched via `kimi session list --json`.
 */

/**
 * Minimum Kimi Code version for full feature support (native resume via the
 * `session.resume_hint` stream-json meta line, wire.jsonl usage records).
 * Below this the CLI works but those features silently degrade — doctor
 * surfaces an upgrade warning instead.
 */
export const MIN_KIMI_CODE_VERSION = '0.28.0';

/** KIMI_CLI_BIN pins a specific install; read at call time so tests can repoint it. */
export function kimiBin() {
  return process.env.KIMI_CLI_BIN || 'kimi';
}

function kimiHome() {
  return process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}

/**
 * argv for a headless Kimi Code run.
 * - prompt mode (`-p`) runs under auto permission — `--yolo` is REJECTED in
 *   combination with `-p`, so it must never appear here.
 * - there is no `--work-dir`; the working directory is set via spawn cwd.
 * - there is no `--agent-file`; role prompts are composed into the prompt.
 */
export function buildKimiArgs({ prompt, model, resumeSessionId } = {}) {
  const args = ['--output-format', 'stream-json'];
  if (model) args.push('--model', model);
  if (resumeSessionId) args.push('--session', resumeSessionId);
  args.push('-p', prompt);
  return args;
}

// ------------------------------------------------------------------
// Detection
// ------------------------------------------------------------------

let cached = null;

/**
 * Detect which CLI generation the `kimi` binary is.
 *
 * @param {object} [opts]
 * @param {string} [opts.bin] - defaults to kimiBin()
 * @param {Function} [opts.execFileImpl] - test injection point
 * @param {boolean} [opts.fresh] - bypass the per-process cache
 * @returns {Promise<{ok: boolean, bin: string, generation: 'kimi-code'|'legacy'|'missing'|'unknown', version: string, error?: string, belowFloor?: boolean}>}
 */
export async function detectKimiCli(opts = {}) {
  if (cached && !opts.fresh) return cached;
  const bin = opts.bin || kimiBin();
  const execFileImpl = opts.execFileImpl || execFile;
  const probe = (args) => new Promise((resolve) => {
    execFileImpl(bin, args, { timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });

  const result = await (async () => {
    const v = await probe(['--version']);
    if (v.err) {
      return {
        ok: false, bin, generation: 'missing', version: '',
        error: String(v.stderr || v.err.message || 'spawn failed').trim(),
      };
    }
    const out = v.stdout.trim();
    const m = out.match(/(\d+)\.(\d+)\.(\d+)/);
    if (!m) {
      return { ok: false, bin, generation: 'unknown', version: out, error: `unrecognized version output: ${out}` };
    }
    const version = m[0];
    // Kimi Code started at 0.x and has since moved on (2.x); the legacy
    // Python kimi-cli is 1.x. Off the 0.x fast path the version alone is not
    // decisive — classify by the CLI surface the broker uses.
    let generation = 'kimi-code';
    if (Number(m[1]) !== 0) {
      const h = await probe(['--help']);
      generation = isKimiCodeHelp(`${h.stdout}\n${h.stderr}`) ? 'kimi-code' : 'legacy';
    }
    const ok = generation === 'kimi-code';
    return { ok, bin, generation, version, belowFloor: ok && compareSemver(version, MIN_KIMI_CODE_VERSION) < 0 };
  })();

  cached = result;
  return result;
}

/**
 * True when `kimi --help` advertises the Kimi Code headless surface the
 * broker depends on (stream-json prompt mode + native session resume) and
 * none of the legacy-only flags.
 */
export function isKimiCodeHelp(help) {
  const text = String(help || '');
  const hasSurface = /--output-format/.test(text) && /stream-json/.test(text) && /--session\b/.test(text);
  const legacyOnly = /--work-dir\b/.test(text) || /--print\b/.test(text);
  return hasSurface && !legacyOnly;
}

/** detectKimiCli, but throws an actionable error unless the binary is supported Kimi Code. */
export async function assertKimiSupported(opts = {}) {
  const d = await detectKimiCli(opts);
  if (d.ok) return d;
  if (d.generation === 'legacy') {
    throw new Error(
      `Unsupported legacy kimi-cli ${d.version} at "${d.bin}". This plugin requires Kimi Code — ` +
      `install it (npm i -g @moonshot-ai/kimi-code or the native installer from https://www.kimi.com/code), ` +
      `or run "/upgrade" inside the legacy CLI to migrate.`
    );
  }
  if (d.generation === 'missing') {
    throw new Error(
      `kimi binary not usable at "${d.bin}" (${d.error}). ` +
      `Install Kimi Code (npm i -g @moonshot-ai/kimi-code) and run "kimi login".`
    );
  }
  throw new Error(`Could not determine kimi CLI generation from "${d.bin}": ${d.error}`);
}

/** Test-only: clear the per-process detection cache. */
export function resetCliDetectionCache() {
  cached = null;
}

// ------------------------------------------------------------------
// Effort
// ------------------------------------------------------------------

/**
 * Thinking-effort levels accepted by Kimi Code (wire field `thinking.effort`).
 * K3 supports low/high/max; the wider set is accepted for other models.
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const normalizeEffort = effortNormalizer(EFFORT_LEVELS);

/**
 * Spawn environment for a kimi child. An effort level is forced on the wire
 * via KIMI_MODEL_THINKING_EFFORT (documented Kimi Code env channel — applies
 * to the kimi provider while Thinking is on); the user's config is never edited.
 */
export function kimiSpawnEnv(opts = {}) {
  const env = { ...process.env };
  if (opts.effort) env.KIMI_MODEL_THINKING_EFFORT = normalizeEffort(opts.effort);
  return env;
}

// ------------------------------------------------------------------
// Transcript adapter
// ------------------------------------------------------------------

// Tool names across Kimi Code generations (0.x used ReadFile/WriteFile/
// StrReplaceFile/Shell; 2.x uses Read/Write/Edit/Bash).
export const READ_TOOLS = new Set(['ReadFile', 'Read', 'Grep', 'Glob', 'LS', 'ListFiles']);
export const WRITE_TOOLS = new Set(['WriteFile', 'Write', 'Edit', 'MultiEdit', 'StrReplaceFile', 'CreateFile', 'ApplyPatch', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Shell', 'Bash']);
const FILE_READ_TOOLS = new Set(['ReadFile', 'Read']);

function toolArgs(tc) {
  let args = tc?.function?.arguments ?? tc?.arguments ?? tc?.args ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return { raw: args };
    }
  }
  return args && typeof args === 'object' ? args : {};
}

/** The command string of a Shell/Bash tool call (arguments may be a JSON string). */
export function shellCommandOf(tc) {
  const args = toolArgs(tc);
  return args.command || args.cmd || args.raw || '';
}

function textLen(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    return content.reduce((n, part) => {
      if (typeof part === 'string') return n + part.length;
      if (part && typeof part.text === 'string') return n + part.text.length;
      if (part && typeof part.think === 'string') return n + part.think.length;
      return n;
    }, 0);
  }
  return 0;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
    .join('');
}

/** One stream-json line → normalized events (see providers/index.mjs). */
export function parseKimiLine(obj) {
  if (!obj || typeof obj !== 'object') return [];
  if (obj.role === 'meta') {
    return obj.type === 'session.resume_hint' && obj.session_id ? [{ kind: 'session', id: obj.session_id }] : [];
  }
  const events = [];
  const chars = textLen(obj.content);
  if (obj.role === 'assistant') {
    if (chars) events.push({ kind: 'output', chars });
    const text = textOf(obj.content);
    if (text) events.push({ kind: 'assistant', text });
    if (obj.think) events.push({ kind: 'reasoning', text: obj.think });
  } else if (chars) {
    events.push({ kind: 'input', chars });
  }
  for (const tc of Array.isArray(obj.tool_calls) ? obj.tool_calls : []) {
    const name = tc.function?.name || tc.name || '';
    const args = toolArgs(tc);
    const p = args.path || args.file_path || '';
    if (READ_TOOLS.has(name)) {
      events.push(FILE_READ_TOOLS.has(name)
        ? { kind: 'tool', category: 'read', name, path: p }
        : { kind: 'tool', category: 'read', name, path: p, query: args.pattern || p });
    } else if (WRITE_TOOLS.has(name)) {
      events.push({ kind: 'tool', category: 'write', name, path: p });
    } else if (SHELL_TOOLS.has(name)) {
      events.push({ kind: 'tool', category: 'shell', name, command: shellCommandOf(tc) });
    } else if (name) {
      events.push({ kind: 'tool', category: 'other', name });
    }
  }
  return events;
}

// ------------------------------------------------------------------
// Session discovery + real usage
// ------------------------------------------------------------------

/**
 * Find the Kimi Code session a running crank created: sessions of `cwd`
 * created after `sinceMs` whose wire log contains `marker` (several cranks
 * may share one working directory, e.g. batch waves).
 *
 * @returns {Promise<string>} the Kimi session id, or ''
 */
export async function discoverKimiSessionId({ cwd, marker, sinceMs }) {
  let dir = cwd;
  try {
    dir = await realpath(cwd);
  } catch { /* use as given */ }
  const r = await run(kimiBin(), ['session', 'list', '--json', '--cwd', dir, '--limit', '20'], { timeout: 15000 });
  if (r.code !== 0) return '';
  let list;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    return '';
  }
  if (!Array.isArray(list)) return '';
  const candidates = list
    .filter((s) => s && s.id && (s.createdAt || 0) >= sinceMs - 5000)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  for (const s of candidates) {
    if (!s.sessionDir) continue;
    let fh;
    try {
      fh = await open(path.join(s.sessionDir, 'agents', 'main', 'wire.jsonl'), 'r');
      const buf = Buffer.alloc(4 * 1024 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      if (buf.subarray(0, bytesRead).includes(marker)) return s.id;
    } catch {
      // not readable (yet) — try the next candidate / next poll
    } finally {
      await fh?.close();
    }
  }
  return '';
}

/**
 * REAL token usage from a Kimi Code session's wire.jsonl files — the
 * stream-json transcript carries none.
 *
 * Sessions live under `<KIMI_CODE_HOME>/sessions/<workDirKey>/<sessionId>/agents/<agent>/wire.jsonl`
 * with `{"type":"usage.record","usage":{inputOther,output,inputCacheRead,inputCacheCreation}}`
 * events. The workDirKey encoding is internal, so the session is located by
 * scanning for the session-id directory.
 *
 * @returns {Promise<null|{prompt_tokens:number, completion_tokens:number, cached_tokens:number, records:number}>}
 */
export async function parseWireUsage(kimiSessionId, opts = {}) {
  if (!kimiSessionId) return null;
  const home = opts.kimiCodeHome || kimiHome();

  const wireFiles = [];
  let workDirs;
  try {
    workDirs = await readdir(path.join(home, 'sessions'));
  } catch {
    return null;
  }
  for (const wd of workDirs) {
    let agents;
    try {
      agents = await readdir(path.join(home, 'sessions', wd, kimiSessionId, 'agents'));
    } catch {
      continue; // session not under this workdir
    }
    for (const agent of agents) {
      wireFiles.push(path.join(home, 'sessions', wd, kimiSessionId, 'agents', agent, 'wire.jsonl'));
    }
  }
  if (wireFiles.length === 0) return null;

  let input = 0;
  let output = 0;
  let cachedTokens = 0;
  let records = 0;
  for (const file of wireFiles) {
    let data;
    try {
      data = await readFile(file, 'utf-8');
    } catch {
      continue;
    }
    for (const line of data.split('\n')) {
      if (!line.includes('"usage.record"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type !== 'usage.record' || !obj.usage) continue;
      const u = obj.usage;
      input += (u.inputOther || 0) + (u.inputCacheRead || 0) + (u.inputCacheCreation || 0);
      output += u.output || 0;
      cachedTokens += u.inputCacheRead || 0;
      records++;
    }
  }
  if (records === 0) return null;
  return { prompt_tokens: input, completion_tokens: output, cached_tokens: cachedTokens, records };
}

// ------------------------------------------------------------------
// doctor — verify the install end to end (no quota spent)
// ------------------------------------------------------------------

async function doctor() {
  const checks = {};
  const cli = await detectKimiCli({ fresh: true });
  checks.binary = {
    ok: cli.ok,
    bin: cli.bin,
    version: cli.version || null,
    generation: cli.generation,
    ...(cli.error ? { error: cli.error } : {}),
    ...(cli.generation === 'legacy'
      ? { hint: 'Migrate: npm i -g @moonshot-ai/kimi-code, or run "/upgrade" inside the legacy CLI' }
      : {}),
    ...(cli.generation === 'missing'
      ? { hint: 'Install: npm i -g @moonshot-ai/kimi-code (or https://www.kimi.com/code), then kimi login' }
      : {}),
    ...(cli.belowFloor
      ? { upgrade_recommended: `Kimi Code >= ${MIN_KIMI_CODE_VERSION} recommended for native resume and real telemetry (detected ${cli.version})` }
      : {}),
  };

  if (cli.ok) {
    const r = await run(cli.bin, ['doctor'], { timeout: 30000 });
    checks.config = { ok: r.code === 0, output: (r.stdout + r.stderr).trim() };
  }

  // Auth — an OAuth login (credentials dir) or a provider configured with
  // its own API key. Never the JSON provider dump (it contains API keys):
  // only the plain listing (names, types, model counts) is read.
  const credDir = path.join(kimiHome(), 'credentials');
  let credentials = [];
  try {
    credentials = await readdir(credDir);
  } catch { /* no OAuth login */ }
  const providers = [];
  let defaultModel = null;
  if (cli.ok) {
    const r = await run(cli.bin, ['provider', 'list'], { timeout: 15000 });
    if (r.code === 0) {
      for (const line of r.stdout.split('\n')) {
        const p = line.match(/^\s*(\S+)\s+type=(\S+)\s+models=(\d+)/);
        if (p) providers.push({ name: p[1], type: p[2], models: Number(p[3]) });
        const d = line.match(/^\s*Default model:\s*(\S+)/i);
        if (d) defaultModel = d[1];
      }
    }
  }
  const viaProvider = providers.some((p) => p.models > 0);
  checks.auth = {
    ok: credentials.length > 0 || viaProvider,
    via: credentials.length > 0 ? 'oauth' : viaProvider ? 'provider' : null,
    path: credDir,
    credentials,
    providers: providers.map((p) => p.name),
    ...(defaultModel ? { default_model: defaultModel } : {}),
  };
  if (!checks.auth.ok) checks.auth.hint = 'Run: kimi login (or configure a provider with an API key: kimi provider)';

  try {
    const mcp = JSON.parse(await readFile(path.join(kimiHome(), 'mcp.json'), 'utf-8'));
    const names = Object.keys(mcp.mcpServers || {});
    checks.mcp = { ok: true, servers: names.length, names };
  } catch {
    checks.mcp = { ok: true, servers: 0, names: [] };
  }
  return checks;
}

// ------------------------------------------------------------------
// Provider
// ------------------------------------------------------------------

export const kimiProvider = Object.freeze({
  name: 'kimi',
  displayName: 'Kimi Code',
  envPrefix: 'KIMI',
  bin: kimiBin,
  detect: detectKimiCli,
  assertSupported: assertKimiSupported,
  effortLevels: EFFORT_LEVELS,
  normalizeEffort,
  modelSelectable: true,
  promptTransport: 'argv',
  // Kimi Code cannot restrict tools headlessly: read-only is a prompt
  // contract (roles/explore.md), so `readOnly` does not change the argv.
  buildInvocation: ({ prompt, model, effort, resumeSessionId }) => ({
    args: buildKimiArgs({ prompt, model, resumeSessionId }),
    env: kimiSpawnEnv({ effort }),
    stdin: null,
  }),
  // 75 (EX_TEMPFAIL): transient upstream failure (rate limit / overload).
  transientExitCodes: new Set([75]),
  parseLine: parseKimiLine,
  discoverSession: discoverKimiSessionId,
  realUsage: (id) => parseWireUsage(id),
  costRates: () => ({
    input: Number(process.env.KIMI_COST_PER_1M_INPUT || 0.5),
    output: Number(process.env.KIMI_COST_PER_1M_OUTPUT || 2.0),
    cached: Number(process.env.KIMI_COST_PER_1M_CACHED || 0.1),
  }),
  handoff: (id) => ({ handoff: `${kimiBin()} --session ${id}`, visualize: `${kimiBin()} vis ${id}` }),
  exportSession: async (id, out) => {
    const r = await run(kimiBin(), ['export', id, '-o', out, '-y'], { timeout: 120000 });
    return r.code === 0 ? { ok: true, bundle: path.resolve(out), via: 'kimi export' } : { ok: false };
  },
  doctor,
});
