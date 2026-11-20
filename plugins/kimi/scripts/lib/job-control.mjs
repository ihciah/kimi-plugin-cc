import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeRepoSession } from './workspace.mjs';
import { warn } from './warn.mjs';
import { updateMeta, readMeta, TERMINAL_STATUSES } from './state.mjs';
import { signalGroup } from './kill.mjs';
import { getSessionsDir, getSessionDir } from './paths.mjs';
import { saveCheckpoint } from './checkpoint.mjs';
import { AGENT_PID_FILE } from './agent.mjs';

export { getSessionsDir } from './paths.mjs';
export { listCheckpoints, restoreCheckpoint } from './checkpoint.mjs';
export { startBackground } from './dispatch.mjs';

/**
 * Spawn the detached supervisor for a background session and return
 * IMMEDIATELY. The supervisor is a re-exec of this same broker
 * (`broker.mjs supervise --session-id <id>`); it runs the shared crank
 * pipeline (dispatch.mjs runCrank) for the whole crank — identical to a
 * foreground dispatch: retries, watchdogs, review gates, auto-commit,
 * telemetry.
 *
 * stdio goes to a FILE (supervisor.log) — never pipes back to this process
 * (the caller would become an accidental supervisor, and its death would
 * orphan the session) and never into output.jsonl (which belongs to the agent:
 * stray supervisor output would corrupt the transcript).
 *
 * The pid file records "<supervisorPid> <epoch_ms>" — reconciliation
 * (state.mjs) treats a dead supervisor pid as proof the session died.
 *
 * @param {object} opts
 * @param {string} opts.sessionId
 * @param {string} opts.repoPath
 * @param {string} [opts.provider] - whose latest-session pointer to update
 * @returns {Promise<{sessionId: string, status: 'started', pid: number}>}
 */
export async function spawnSupervisor({ sessionId, repoPath, provider }) {
  const sessDir = getSessionDir(sessionId);
  await mkdir(sessDir, { recursive: true });

  const logFd = openSync(path.join(sessDir, 'supervisor.log'), 'a');
  let child;
  try {
    const brokerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'broker.mjs');
    child = spawn(process.execPath, [brokerPath, 'supervise', '--session-id', sessionId], {
      cwd: repoPath || process.cwd(),
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    });
    child.unref();
  } finally {
    // Parent must not hold the fd open — only the supervisor owns it now.
    closeSync(logFd);
  }

  await writeFile(path.join(sessDir, 'pid'), `${child.pid} ${Date.now()}`);
  if (repoPath) await writeRepoSession(repoPath, sessionId, provider);
  return { sessionId, status: 'started', pid: child.pid };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

async function readPid(file) {
  try {
    const raw = (await readFile(file, 'utf-8')).trim();
    const pid = parseInt(raw.split(/\s+/)[0], 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export async function cancelSession(sessionId, { graceMs = 2000 } = {}) {
  const sessDir = path.join(getSessionsDir(), sessionId);
  // A session that already reached a terminal status must not be
  // "cancelled" — there is nothing to kill and downgrading its recorded
  // outcome (e.g. completed → cancelled) would falsify reports.
  let meta = null;
  try {
    meta = await readMeta(sessionId);
    if (TERMINAL_STATUSES.has(meta.status)) {
      return { sessionId, status: meta.status, already_terminal: true };
    }
  } catch {
    // meta missing/unreadable — fall through and best-effort cancel
  }

  // Mark cancelled FIRST: the supervisor's pipeline checks this before it
  // finalizes, so a crank that exits during the kill is never committed.
  // (No meta → nothing to mark; any pid files are still signalled below.)
  if (meta) {
    try {
      await updateMeta(sessionId, { status: 'cancelled', cancelled_at: new Date().toISOString() });
    } catch (e) {
      await warn('job-control', e, 'error', meta.repo_path);
    }
  }

  // The crank's pid (agent.pid; kimi.pid in older sessions — a process-group
  // leader) and pid (the detached supervisor; legacy sessions hold the crank
  // here). Kill every group — group-first so tool subprocesses die with
  // their leader.
  const pids = [];
  for (const f of [AGENT_PID_FILE, 'kimi.pid', 'pid']) {
    const pid = await readPid(path.join(sessDir, f));
    if (pid) pids.push(pid);
  }
  for (const pid of pids) signalGroup(pid, 'SIGTERM');
  // Escalate only for processes still alive after a grace period, polling
  // instead of sleeping a fixed second on every cancel.
  const deadline = Date.now() + graceMs;
  while (pids.some(alive) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  for (const pid of pids) if (alive(pid)) signalGroup(pid, 'SIGKILL');

  // Checkpoint the session's uncommitted work (left in place, patch saved).
  if (meta) await saveCheckpoint(sessionId, meta);

  return { sessionId, status: 'cancelled' };
}
