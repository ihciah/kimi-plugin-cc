import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, stat, open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import crypto from 'node:crypto';
import { getProvider, providerOf } from './providers/index.mjs';
import { eventsOfLine, summarizeEvents, summarizeTranscript } from './transcript.mjs';
import { estimateTranscriptCostUsd, classifyShellCommand } from './telemetry.mjs';
import { signalGroup } from './kill.mjs';
import { getSessionDir } from './paths.mjs';
import { timeoutMs } from './timeouts.mjs';
import { touchedRecently, isRunning, reconcileDeadSession, TERMINAL_STATUSES } from './state.mjs';

/**
 * Provider-agnostic headless runner: spawns the provider's CLI with retry,
 * watchdogs (wall-clock, idle-output, max-cost) and JSONL transcript capture.
 * Used by BOTH foreground dispatch and the detached background supervisor,
 * so every crank behaves identically whatever the provider.
 */

export const TIMEOUT_EXIT_CODE = 124;

/** The crank's own pid (a process-group leader); `pid` is the supervisor's. */
export const AGENT_PID_FILE = 'agent.pid';
/** The crank's stderr. */
export const AGENT_LOG_FILE = 'agent.log';

/**
 * Prompts above this many bytes are not passed on the command line: Linux
 * caps a single argv string at 128KB (MAX_ARG_STRLEN) and the whole argv+env
 * at ARG_MAX, so a big composed prompt (context + docs + crawls + diff) would
 * fail to spawn with E2BIG. They are written to <session>/prompt.md instead
 * and the agent is told to read that file. (Only for argv-transport providers;
 * stdin-transport providers have no such limit.)
 */
export function promptArgMaxBytes() {
  return Number(process.env.KIMI_PROMPT_ARG_MAX_BYTES || 100_000);
}

/** @returns {Promise<{prompt: string, promptFile: string|null}>} */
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
 * Splits a byte stream into complete lines and hands each line's normalized
 * events to `onEvent`. Multi-byte UTF-8 split across chunks is handled.
 */
function lineTap(provider, onEvent) {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  return (chunk) => {
    const lines = (partial + decoder.write(chunk)).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      for (const e of eventsOfLine(line, provider)) onEvent(e);
    }
  };
}

/**
 * Run one headless crank with structured output capture.
 *
 * @param {object} opts
 * @param {object} [opts.provider] - defaults to the default provider
 * @param {string} opts.prompt - fully composed prompt (role prompt included)
 * @param {string} [opts.model]
 * @param {string} [opts.sessionId]
 * @param {string} [opts.cwd] - working directory for the agent. Defaults to process.cwd().
 * @param {string} [opts.outputFile] - where to write JSONL (defaults to session dir)
 * @param {string} [opts.resumeSessionId] - native agent session to continue
 * @param {string} [opts.effort]
 * @param {boolean} [opts.readOnly] - providers that can sandbox enforce it
 * @param {number} [opts.maxCostUsd]
 * @param {Function} [opts.spawnFn] - test injection point (defaults to child_process.spawn)
 * @param {Function} [opts.onSpawn] - called with the child pid after every spawn
 * @param {Function} [opts.onAgentSession] - called as soon as the native session id is known
 * @param {boolean} [opts.appendFirst] - append to (not truncate) the transcript on the first attempt
 * @returns {Promise<{sessionId: string, exitCode: number, retries: number, outputFile: string, finalMessage: string, timedOut: boolean, timeoutReason: string|null, agentSessionId: string, stderrTail: string, promptFile: string|null}>}
 */
export async function invokeAgent(opts) {
  const provider = opts.provider || getProvider();
  const sessionId = opts.sessionId || crypto.randomUUID();
  const sessDir = getSessionDir(sessionId);
  await mkdir(sessDir, { recursive: true });

  const cwd = opts.cwd || process.cwd();
  const outputFile = opts.outputFile || path.join(sessDir, 'output.jsonl');

  // Providers that reveal their session id only at the end of a run get an
  // inert marker in fresh prompts, so a running crank can be identified
  // (a cancelled or killed crank would otherwise never become resumable).
  const marker = `kimi-plugin-cc session ${sessionId}`;
  const discoverable = !!provider.discoverSession && !opts.resumeSessionId;
  const promptText = discoverable ? `${opts.prompt}\n\n<!-- ${marker} -->` : opts.prompt;
  const { prompt, promptFile } = provider.promptTransport === 'argv'
    ? await resolveArgvPrompt(promptText, sessDir)
    : { prompt: promptText, promptFile: null };
  const invocation = provider.buildInvocation({
    prompt, model: opts.model, effort: opts.effort, resumeSessionId: opts.resumeSessionId, readOnly: !!opts.readOnly,
  });

  let discovered = opts.resumeSessionId || '';
  const onSession = (id) => {
    if (!id || id === discovered) return;
    discovered = id;
    if (opts.onAgentSession) Promise.resolve(opts.onAgentSession(id)).catch(() => {});
  };
  const io = { provider, spawnFn: opts.spawnFn, onSpawn: opts.onSpawn, onSession };
  if (discoverable && !opts.spawnFn) io.discover = { cwd, marker };

  // Only the provider's transient exit codes are retried. A timeout (124) is
  // terminal — never retried, since a hung crank should fail fast, not 3x.
  let exitCode = 0;
  let retries = 0;
  let timeoutReason = null;
  let stderrTail = '';
  const maxRetries = 3;
  const limits = { totalMs: opts.totalTimeoutMs, idleMs: opts.idleTimeoutMs, maxCostUsd: opts.maxCostUsd };

  while (true) {
    // Attempt 1 truncates the transcript (unless appendFirst); retries
    // APPEND so a transient failure's partial output is not lost.
    const append = retries > 0 || !!opts.appendFirst;
    const r = await runOnce(invocation, outputFile, cwd, limits, { append, ...io });
    exitCode = r.code;
    timeoutReason = r.reason;
    stderrTail = r.stderrTail || '';
    if (!provider.transientExitCodes.has(exitCode) || retries >= maxRetries) break;
    retries++;
    // KIMI_RETRY_BACKOFF_MS overrides the backoff (tests must not wait real
    // seconds); unset → linear 5s/10s/15s.
    const backoffMs = Number(process.env.KIMI_RETRY_BACKOFF_MS || retries * 5000);
    await sleep(backoffMs);
  }

  const timedOut = exitCode === TIMEOUT_EXIT_CODE;
  const summary = await summarizeTranscript(outputFile, provider);
  const agentSessionId = summary.agentSessionId || discovered;
  return { sessionId, exitCode, retries, outputFile, finalMessage: summary.finalMessage, timedOut, timeoutReason, agentSessionId, stderrTail, promptFile };
}

function runOnce(invocation, outputFile, cwd, limits, { append = false, provider, spawnFn, onSpawn, onSession, discover } = {}) {
  const totalMs = limits.totalMs ?? timeoutMs('KIMI_DISPATCH_TIMEOUT_MS');
  const idleMs = limits.idleMs ?? timeoutMs('KIMI_IDLE_TIMEOUT_MS');
  const maxCostUsd = limits.maxCostUsd ?? Number(process.env.KIMI_MAX_COST_USD || 0);
  const rates = provider.costRates();

  return new Promise((resolve) => {
    const streamOpts = append ? { flags: 'a' } : undefined;
    const out = createWriteStream(outputFile, streamOpts);
    // stderr is piped to <sessDir>/agent.log, with a small tail kept in
    // memory so a non-zero exit can surface a real diagnostic in meta.error.
    const logFile = path.join(path.dirname(outputFile), AGENT_LOG_FILE);
    const errLog = createWriteStream(logFile, streamOpts);
    let stderrTail = '';

    // Declared before finish() so a SYNCHRONOUS spawn error (e.g. ENOENT —
    // binary missing) can't hit a temporal-dead-zone ReferenceError.
    let settled = false;
    let lastOutput = Date.now();
    let outBytes = 0;
    let killReason = null;
    let hardTimer = null;
    let idleTimer = null;
    let killTimer = null;
    let child = null;
    // Tool calls in flight: a quiet long-running command (test suite,
    // build) is work, not a hang — the wall-clock cap still bounds it.
    const busy = new Set();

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
      child = (spawnFn || spawn)(provider.bin(), invocation.args, {
        cwd: cwd || process.cwd(),
        detached: true,
        stdio: [invocation.stdin != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: invocation.env,
      });
    } catch (e) {
      stderrTail = String(e.message || e).slice(-500);
      finish(1);
      return;
    }
    if (invocation.stdin != null && child.stdin) {
      child.stdin.on?.('error', () => {}); // child exited before reading — its exit code tells the story
      child.stdin.end(invocation.stdin);
    }
    child.stdout?.pipe?.(out);
    child.stderr?.pipe?.(errLog);
    if (child.pid && onSpawn) {
      Promise.resolve(onSpawn(child.pid)).catch(() => {});
    }
    // Poll for the native session id while the crank runs (backoff 3s → 30s).
    if (discover && child.pid) {
      const sinceMs = Date.now();
      let delay = 3000;
      const poll = async () => {
        if (settled) return;
        const id = await provider.discoverSession({ cwd: discover.cwd, marker: discover.marker, sinceMs }).catch(() => '');
        if (id) {
          onSession(id);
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

    // Live view of the stream: session id as soon as it appears, in-flight tools.
    const tap = lineTap(provider, (e) => {
      if (e.kind === 'session') onSession?.(e.id);
      else if (e.kind === 'busy') busy.add(e.id);
      else if (e.kind === 'settled') busy.delete(e.id);
    });

    // Idle watchdog + --max-cost watchdog (rough live estimate from
    // transcript bytes at the output rate).
    child.stdout?.on?.('data', (d) => {
      lastOutput = Date.now();
      outBytes += d.length;
      tap(d);
      if (maxCostUsd > 0 && estimateTranscriptCostUsd(outBytes, rates) >= maxCostUsd) {
        kill('max-cost');
        finish(TIMEOUT_EXIT_CODE);
      }
    });
    idleTimer = setInterval(async () => {
      if (Date.now() - lastOutput <= idleMs) return;
      // A tool call in flight, or recent mtime on the transcript/log (the
      // CLI touches its files during a quiet Shell tool), is activity.
      if (busy.size > 0 || await touchedRecently([outputFile, logFile], idleMs)) {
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

/**
 * One short, sessionless, read-only headless call (review gate, plan/diff
 * review): no transcript file, no retries — just the final answer.
 *
 * @param {object} provider
 * @param {string} prompt
 * @param {object} opts
 * @param {number} opts.timeoutMs
 * @param {string} [opts.model]
 * @param {string} [opts.effort]
 * @param {string} [opts.cwd]
 * @returns {Promise<{ok: boolean, text: string, exitCode: number|null, timedOut: boolean, error: string}>}
 */
export function runOneShot(provider, prompt, opts) {
  const invocation = provider.buildInvocation({ prompt, model: opts.model, effort: opts.effort, readOnly: true });
  return new Promise((resolve) => {
    let child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    const settle = (exitCode, error = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const events = stdout.split('\n').flatMap((line) => eventsOfLine(line, provider));
      const { finalMessage, errors } = summarizeEvents(events);
      const err = error || (exitCode !== 0 ? (errors.at(-1) || stderr.trim().slice(-500) || `exit ${exitCode}`) : '');
      resolve({ ok: !timedOut && exitCode === 0 && !error, text: finalMessage, exitCode, timedOut, error: err });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child?.pid, 'SIGTERM');
      setTimeout(() => signalGroup(child?.pid, 'SIGKILL'), 2000).unref();
      settle(TIMEOUT_EXIT_CODE, `timed out after ${opts.timeoutMs}ms`);
    }, opts.timeoutMs);
    try {
      child = spawn(provider.bin(), invocation.args, {
        cwd: opts.cwd || process.cwd(),
        detached: true,
        stdio: [invocation.stdin != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: invocation.env,
      });
    } catch (e) {
      settle(null, e.message);
      return;
    }
    if (invocation.stdin != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(invocation.stdin);
    }
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (e) => settle(null, e.message));
    child.on('close', (code) => settle(code ?? 1));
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

async function readMetaFile(metaFile) {
  try {
    return JSON.parse(await readFile(metaFile, 'utf-8'));
  } catch {
    return null;
  }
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
  const provider = providerOf(await readMetaFile(metaFile));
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
          for (const line of lines) {
            for (const e of eventsOfLine(line, provider)) emitProgress(e, opts, emit);
          }
          return;
        }
        // No growth — has the session finished?
        let meta = await readMetaFile(metaFile);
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

function short(s, n = 80) {
  return s.length > n ? s.slice(0, n - 3) + '...' : s;
}

function emitProgress(e, opts, emit) {
  if (e.kind === 'tool') {
    if (e.category === 'read') {
      if (e.query === undefined) emit(`[exploring] reading ${path.basename(e.path || '') || e.path || ''}`);
      else emit(`[exploring] ${e.name.toLowerCase()} ${e.query || ''}`.trim());
    } else if (e.category === 'write') {
      emit(`[editing] ${path.basename(e.path || '') || e.path || ''}`);
    } else if (e.category === 'shell') {
      const kind = classifyShellCommand(e.command);
      if (kind === 'verify') emit(`[verifying] ${short(e.command)}`);
      else if (kind === 'read') emit(`[exploring] $ ${short(e.command)}`);
    }
  } else if (e.kind === 'reasoning' && opts.verbose) {
    const think = e.text.slice(0, 60).replace(/\n/g, ' ');
    emit(`[thinking] ${think}${e.text.length > 60 ? '...' : ''}`);
  }
}
