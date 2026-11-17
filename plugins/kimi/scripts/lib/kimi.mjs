import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, stat, open, realpath } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildKimiArgs, kimiSpawnEnv, kimiBin } from './kimi-cli.mjs';
import { estimateTranscriptCostUsd, READ_TOOLS, WRITE_TOOLS, SHELL_TOOLS, classifyShellCommand, shellCommandOf } from './telemetry.mjs';
import { signalGroup } from './kill.mjs';
import { getSessionDir } from './paths.mjs';
import { timeoutMs } from './timeouts.mjs';
import { run } from './exec.mjs';
import { touchedRecently, isRunning, reconcileDeadSession, TERMINAL_STATUSES } from './state.mjs';

/**
 * Wrap the local Kimi Code 0.x `kimi` CLI with retry logic and JSONL capture.
 */

export const TIMEOUT_EXIT_CODE = 124;

/**
 * Prompts above this many bytes are not passed on the command line: Linux
 * caps a single argv string at 128KB (MAX_ARG_STRLEN) and the whole argv+env
 * at ARG_MAX, so a big composed prompt (context + docs + crawls + diff) would
 * fail to spawn with E2BIG. They are written to <session>/prompt.md instead
 * and Kimi is told to read that file.
 */
export function promptArgMaxBytes() {
  return Number(process.env.KIMI_PROMPT_ARG_MAX_BYTES || 100_000);
}

/**
 * Resolve the prompt that actually goes on argv for a run.
 *
 * @returns {Promise<{prompt: string, promptFile: string|null}>}
 */
export async function resolveArgvPrompt(prompt, sessDir) {
  const bytes = Buffer.byteLength(prompt || '');
  if (bytes <= promptArgMaxBytes()) return { prompt, promptFile: null };
  const promptFile = path.join(sessDir, 'prompt.md');
  await writeFile(promptFile, prompt);
  return {
    prompt:
      `Your complete instructions are in the file ${promptFile} (UTF-8 Markdown, ${bytes} bytes). ` +
      'Read the ENTIRE file first — use several reads if it is long — and then follow it exactly ' +
      'as if its contents had been given to you directly here. Do not modify that file.',
    promptFile,
  };
}

/**
 * Invoke `kimi -p` (headless, stream-json) with structured output capture.
 *
 * Used by BOTH foreground dispatch and the detached background supervisor,
 * so retries, watchdogs and transcript handling are identical in both modes.
 *
 * @param {object} opts
 * @param {string} opts.prompt - fully composed prompt (role system prompt included)
 * @param {string} [opts.model]
 * @param {string} [opts.sessionId]
 * @param {string} [opts.cwd] - working directory for the kimi process. Defaults to process.cwd().
 * @param {string} [opts.outputFile] - where to write JSONL (defaults to session dir)
 * @param {string} [opts.resumeSessionId] - native Kimi session to continue
 * @param {string} [opts.effort]
 * @param {number} [opts.maxCostUsd]
 * @param {Function} [opts.spawnFn] - test injection point (defaults to child_process.spawn)
 * @param {Function} [opts.onSpawn] - called with the child pid after every spawn
 * @param {boolean} [opts.appendFirst] - append to (not truncate) the transcript on the first attempt
 * @returns {Promise<{sessionId: string, exitCode: number, retries: number, outputFile: string, finalMessage: string, timedOut: boolean, timeoutReason: string|null, kimiSessionId: string, stderrTail: string, promptFile: string|null}>}
 */
export async function invokeKimi(opts) {
  const sessionId = opts.sessionId || crypto.randomUUID();
  const sessDir = getSessionDir(sessionId);
  await mkdir(sessDir, { recursive: true });

  const cwd = opts.cwd || process.cwd();
  const outputFile = opts.outputFile || path.join(sessDir, 'output.jsonl');

  // Fresh runs carry an inert marker so the Kimi session can be identified
  // WHILE it runs (Kimi Code only prints its id at the end of a run — a
  // cancelled or killed crank would otherwise never become resumable).
  const marker = `kimi-plugin-cc session ${sessionId}`;
  const promptText = opts.resumeSessionId ? opts.prompt : `${opts.prompt}\n\n<!-- ${marker} -->`;
  const { prompt, promptFile } = await resolveArgvPrompt(promptText, sessDir);
  const args = buildKimiArgs({ prompt, model: opts.model, resumeSessionId: opts.resumeSessionId });

  // Retry on exit 75 (EX_TEMPFAIL): the CLI uses it for transient upstream
  // failures (rate limit / overload / gateway hiccup). A timeout (124) is
  // terminal — never retried, since a hung crank should fail fast, not 3x.
  let exitCode = 0;
  let retries = 0;
  let timeoutReason = null;
  let stderrTail = '';
  const maxRetries = 3;
  const limits = { totalMs: opts.totalTimeoutMs, idleMs: opts.idleTimeoutMs, maxCostUsd: opts.maxCostUsd };
  let discovered = opts.resumeSessionId || '';
  const io = { spawnFn: opts.spawnFn, onSpawn: opts.onSpawn };
  if (!opts.resumeSessionId && !opts.spawnFn) {
    io.discover = { cwd, marker, onFound: (id) => {
      discovered = id;
      if (opts.onKimiSession) Promise.resolve(opts.onKimiSession(id)).catch(() => {});
    } };
  }

  while (true) {
    // Attempt 1 truncates the transcript (unless appendFirst); retries
    // APPEND so a transient failure's partial output is not lost.
    const append = retries > 0 || !!opts.appendFirst;
    const r = await runOnce(args, outputFile, cwd, limits, opts.effort, { append, ...io });
    exitCode = r.code;
    timeoutReason = r.reason;
    stderrTail = r.stderrTail || '';
    if (exitCode !== 75 || retries >= maxRetries) break;
    retries++;
    // KIMI_RETRY_BACKOFF_MS overrides the backoff (tests must not wait real
    // seconds); unset → linear 5s/10s/15s.
    const backoffMs = Number(process.env.KIMI_RETRY_BACKOFF_MS || retries * 5000);
    await sleep(backoffMs);
  }

  const timedOut = exitCode === TIMEOUT_EXIT_CODE;
  const summary = await summarizeTranscript(outputFile);
  const kimiSessionId = summary.kimiSessionId || discovered;
  return { sessionId, exitCode, retries, outputFile, finalMessage: summary.finalMessage, timedOut, timeoutReason, kimiSessionId, stderrTail, promptFile };
}

/**
 * One pass over a stream-json transcript: the last assistant message and the
 * real Kimi Code session id (0.x ends each run with a
 * {"role":"meta","type":"session.resume_hint","session_id":"session_..."} line).
 *
 * @returns {Promise<{finalMessage: string, kimiSessionId: string}>}
 */
export async function summarizeTranscript(outputFile) {
  let finalMessage = '';
  let kimiSessionId = '';
  let data;
  try {
    data = await readFile(outputFile, 'utf-8');
  } catch {
    return { finalMessage, kimiSessionId };
  }
  const lines = data.split('\n');
  for (let i = lines.length - 1; i >= 0 && !(finalMessage && kimiSessionId); i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // one malformed line must not abort the scan
    }
    if (!finalMessage && obj.role === 'assistant' && obj.content) finalMessage = obj.content;
    if (!kimiSessionId && obj.role === 'meta' && obj.type === 'session.resume_hint' && obj.session_id) {
      kimiSessionId = obj.session_id;
    }
  }
  return { finalMessage, kimiSessionId };
}

/**
 * Extract the real Kimi Code session id from a stream-json transcript.
 *
 * @param {string} outputFile - path to the JSONL transcript
 * @returns {Promise<string>} the kimi session id, or '' when not found
 */
export async function extractKimiSessionId(outputFile) {
  return (await summarizeTranscript(outputFile)).kimiSessionId;
}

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

function runOnce(args, outputFile, cwd, limits = {}, effort, { append = false, spawnFn, onSpawn, discover } = {}) {
  const totalMs = limits.totalMs ?? timeoutMs('KIMI_DISPATCH_TIMEOUT_MS');
  const idleMs = limits.idleMs ?? timeoutMs('KIMI_IDLE_TIMEOUT_MS');
  const maxCostUsd = limits.maxCostUsd ?? Number(process.env.KIMI_MAX_COST_USD || 0);

  return new Promise((resolve) => {
    const streamOpts = append ? { flags: 'a' } : undefined;
    const out = createWriteStream(outputFile, streamOpts);
    // stderr is piped to <sessDir>/kimi.log, with a small tail kept in
    // memory so a non-zero exit can surface a real diagnostic in meta.error.
    const logFile = path.join(path.dirname(outputFile), 'kimi.log');
    const errLog = createWriteStream(logFile, streamOpts);
    let stderrTail = '';

    // Timer handles declared before finish() so a SYNCHRONOUS spawn error
    // (e.g. ENOENT — kimi binary missing) can't hit a temporal-dead-zone
    // ReferenceError when finish() clears them.
    let settled = false;
    let lastOutput = Date.now();
    let outBytes = 0;
    let killReason = null;
    let hardTimer = null;
    let idleTimer = null;
    let killTimer = null;
    let child = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      if (idleTimer) clearInterval(idleTimer);
      if (killTimer) clearTimeout(killTimer);
      // Unpipe before ending: a kill fired inside a 'data' handler would
      // otherwise crash with ERR_STREAM_WRITE_AFTER_END on the next chunk.
      try { child?.stdout?.unpipe?.(out); } catch { /* never piped */ }
      try { child?.stderr?.unpipe?.(errLog); } catch { /* never piped */ }
      out.end();
      errLog.end();
      resolve({ code, reason: killReason, stderrTail });
    };

    try {
      // detached: the child becomes a process-group leader, so a watchdog
      // kill can signal the whole group (tool subprocesses included).
      child = (spawnFn || spawn)(kimiBin(), args, {
        cwd: cwd || process.cwd(),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: kimiSpawnEnv({ effort }),
      });
    } catch (e) {
      stderrTail = String(e.message || e).slice(-500);
      finish(1);
      return;
    }
    child.stdout?.pipe?.(out);
    child.stderr?.pipe?.(errLog);
    if (child.pid && onSpawn) {
      Promise.resolve(onSpawn(child.pid)).catch(() => {});
    }
    // Poll for the Kimi session id while the crank runs (backoff 3s → 30s).
    if (discover && child.pid) {
      const sinceMs = Date.now();
      let delay = 3000;
      const poll = async () => {
        if (settled) return;
        const id = await discoverKimiSessionId({ cwd: discover.cwd, marker: discover.marker, sinceMs }).catch(() => '');
        if (id) {
          discover.onFound(id);
          return;
        }
        if (settled) return;
        delay = Math.min(delay * 2, 30000);
        setTimeout(poll, delay).unref?.();
      };
      setTimeout(poll, delay).unref?.();
    }

    // SIGTERM to the process GROUP, then SIGKILL after 2s.
    const kill = (reason) => {
      if (killReason) return; // first cause wins
      killReason = reason;
      if (child.pid) signalGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => { if (child.pid) signalGroup(child.pid, 'SIGKILL'); }, 2000);
      killTimer.unref?.();
    };

    // Watchdog timers are unref'd: a real child's pipes keep the event loop
    // alive on their own; the timers must not keep a process alive past it.
    hardTimer = setTimeout(() => { kill('wall-clock'); finish(TIMEOUT_EXIT_CODE); }, totalMs);
    hardTimer.unref?.();

    // Idle watchdog + --max-cost watchdog (rough live estimate from
    // transcript bytes at the output rate).
    child.stdout?.on?.('data', (d) => {
      lastOutput = Date.now();
      outBytes += d.length;
      if (maxCostUsd > 0 && estimateTranscriptCostUsd(outBytes) >= maxCostUsd) {
        kill('max-cost');
        finish(TIMEOUT_EXIT_CODE);
      }
    });
    idleTimer = setInterval(async () => {
      if (Date.now() - lastOutput <= idleMs) return;
      // mtime liveness: a quiet long-running Shell tool (test suite, build)
      // emits no transcript bytes, but the CLI still touches its files.
      if (await touchedRecently([outputFile, logFile], idleMs)) {
        lastOutput = Date.now();
        return;
      }
      kill('idle');
      finish(TIMEOUT_EXIT_CODE);
    }, Math.min(idleMs, 30000));
    idleTimer.unref?.();

    child.stderr?.on?.('data', (d) => {
      stderrTail += d;
      // Keep only the tail — a long crank can spew MBs of stderr.
      if (stderrTail.length > 500) stderrTail = stderrTail.slice(-500);
      lastOutput = Date.now();
    });

    child.on('close', (code) => {
      finish(code ?? 1);
    });

    child.on('error', (e) => {
      if (e?.message) stderrTail = (stderrTail + e.message).slice(-500);
      finish(1);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Incremental reader for a growing file. Tracks a BYTE offset and decodes
 * with a StringDecoder, so multi-byte UTF-8 (CJK, emoji) split across reads
 * is handled and byte/char lengths are never mixed.
 */
function tailReader(file) {
  let offset = 0;
  let partial = '';
  let decoder = new StringDecoder('utf8');
  return {
    async init() {
      try {
        offset = (await stat(file)).size;
      } catch {
        offset = 0;
      }
    },
    /** @returns {Promise<string[]|null>} complete new lines, or null when the file did not grow */
    async read() {
      let fh;
      try {
        fh = await open(file, 'r');
      } catch {
        return null;
      }
      try {
        const { size } = await fh.stat();
        if (size < offset) {
          // Truncated (a fresh attempt rewrote the transcript) — start over.
          offset = 0;
          partial = '';
          decoder = new StringDecoder('utf8');
        }
        if (size === offset) return null;
        const buf = Buffer.alloc(size - offset);
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        offset += bytesRead;
        const text = partial + decoder.write(buf.subarray(0, bytesRead));
        const lines = text.split('\n');
        partial = lines.pop();
        return lines.filter(Boolean);
      } finally {
        await fh.close();
      }
    },
  };
}

/**
 * Watch a session's output.jsonl and emit progress events.
 *
 * @param {string} sessionId
 * @param {object} [opts]
 * @param {boolean} [opts.verbose=false]
 * @param {function} [opts.onEvent] - called with each progress line
 * @param {number} [opts.intervalMs=1000]
 * @returns {Promise<{exitCode: number}>}
 */
export async function watchSession(sessionId, opts = {}) {
  const sessDir = getSessionDir(sessionId);
  const metaFile = path.join(sessDir, 'meta.json');
  const reader = tailReader(path.join(sessDir, 'output.jsonl'));
  await reader.init();

  const emit = opts.onEvent || ((line) => console.log(line));

  return new Promise((resolve) => {
    let busy = false; // ticks are async — never let two overlap
    const interval = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const lines = await reader.read();
        if (lines) {
          for (const line of lines) emitProgress(line, opts, emit);
          return;
        }
        // No growth — has the session finished?
        let meta;
        try {
          meta = JSON.parse(await readFile(metaFile, 'utf-8'));
        } catch {
          meta = null;
        }
        // Janitor: meta still says running but the supervisor pid is dead
        // → the session will never close on its own. Reconcile it.
        if (meta && ['running', 'pending'].includes(meta.status) && !(await isRunning(sessionId))) {
          meta = await reconcileDeadSession(sessionId, meta);
        }
        if (meta && TERMINAL_STATUSES.has(meta.status)) {
          clearInterval(interval);
          emit(`[done] ${meta.status}${meta.commit_sha ? ' ' + meta.commit_sha : ''}`);
          resolve({ exitCode: meta.exit_code ?? 0 });
        }
      } catch {
        // transient read error — next tick retries
      } finally {
        busy = false;
      }
    }, opts.intervalMs || 1000);
  });
}

function emitProgress(line, opts, emit) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }

  if (Array.isArray(obj.tool_calls)) {
    for (const tc of obj.tool_calls) {
      const name = tc.name || tc.function?.name || '';
      let args = tc.arguments ?? tc.args ?? tc.function?.arguments ?? {};
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = {}; }
      }
      const p = args.path || args.file_path || '';
      if (name === 'ReadFile' || name === 'Read') {
        emit(`[exploring] reading ${path.basename(p) || p}`);
      } else if (READ_TOOLS.has(name)) {
        emit(`[exploring] ${name.toLowerCase()} ${args.pattern || p}`.trim());
      } else if (WRITE_TOOLS.has(name)) {
        emit(`[editing] ${path.basename(p) || p}`);
      } else if (SHELL_TOOLS.has(name)) {
        const cmd = shellCommandOf(tc);
        if (classifyShellCommand(cmd) === 'verify') {
          emit(`[verifying] ${cmd.length > 80 ? cmd.slice(0, 77) + '...' : cmd}`);
        }
      }
    }
  }

  if (opts.verbose && obj.role === 'assistant' && obj.think) {
    const think = obj.think.slice(0, 60).replace(/\n/g, ' ');
    emit(`[thinking] ${think}${obj.think.length > 60 ? '...' : ''}`);
  }
}
