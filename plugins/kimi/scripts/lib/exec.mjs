import { execFile, spawn } from 'node:child_process';
import { timeoutMs } from './timeouts.mjs';
import { signalGroup } from './kill.mjs';

/**
 * Promise wrapper around execFile that never rejects.
 *
 * @returns {Promise<{code: number|string, stdout: string, stderr: string, error: Error|null}>}
 *   code is 0 on success, the exit code on failure, or an errno string
 *   (e.g. 'ENOENT') when the binary could not be spawned.
 */
export function run(cmd, args, opts = {}) {
  const { killGroup, timeout, ...rest } = opts;
  if (killGroup && timeout) return runGroup(cmd, args, timeout, rest);
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout, ...rest }, (err, stdout, stderr) => {
      resolve({
        code: err ? (err.code ?? 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        error: err || null,
      });
    });
  });
}

/**
 * Like run(), but the command leads its own process group and a timeout
 * kills the WHOLE group (SIGTERM, SIGKILL after 2s) — e.g. `git fetch` plus
 * the ssh / upload-pack helpers it spawned, which a plain timeout orphans.
 */
function runGroup(cmd, args, timeout, opts) {
  // spawn, not execFile: execFile ignores `detached`, so the child would not
  // lead its own process group and the group kill would miss its helpers.
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, error });
    };
    let child;
    try {
      child = spawn(cmd, args, { ...opts, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: e.code ?? 1, stdout: '', stderr: e.message, error: e });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child.pid, 'SIGTERM');
      setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 2000).unref();
    }, timeout);
    child.stdout.setEncoding('utf-8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf-8').on('data', (d) => { stderr += d; });
    child.on('error', (e) => done(e.code ?? 1, e));
    child.on('close', (code, signal) => {
      if (timedOut) {
        const e = Object.assign(new Error(`${cmd} timed out after ${timeout}ms`), { killed: true, signal });
        stderr = `${stderr}\n${e.message}`.trim();
        done('ETIMEDOUT', e);
      } else if (code === 0) {
        done(0, null);
      } else {
        done(code ?? 1, Object.assign(new Error(stderr.trim() || `${cmd} exited ${code ?? signal}`), { code, signal }));
      }
    });
  });
}

/** Run git in `cwd`; never rejects. Large diffs are normal, hence the 64MB buffer. */
export function git(args, cwd, opts = {}) {
  return run('git', args, { cwd, ...opts });
}

/** Run git in `cwd` and return stdout; rejects with git's stderr on failure. */
export async function gitOut(args, cwd, opts = {}) {
  const r = await git(args, cwd, opts);
  if (r.code !== 0) throw new Error(r.stderr.trim() || r.error?.message || `git ${args[0]} failed`);
  return r.stdout;
}

/**
 * Options for git commands that talk to a remote (fetch, ls-remote): bounded
 * by KIMI_GIT_FETCH_TIMEOUT_MS and never interactive — with
 * GIT_TERMINAL_PROMPT=0 a credential prompt fails fast instead of waiting
 * forever on a terminal nobody is watching.
 */
export function remoteGitOpts() {
  return {
    timeout: timeoutMs('KIMI_GIT_FETCH_TIMEOUT_MS'),
    killGroup: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  };
}
