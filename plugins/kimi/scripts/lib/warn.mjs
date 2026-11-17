import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { findRepoRoot, ensureKimiExcluded } from './workspace.mjs';

// cwd → repo root, so warnings raised without an explicit repoPath from a
// subdirectory still land in <repo>/.kimi/state, not <subdir>/.kimi/state.
const rootCache = new Map();

async function defaultRepoPath() {
  const cwd = process.cwd();
  if (!rootCache.has(cwd)) rootCache.set(cwd, await findRepoRoot(cwd));
  return rootCache.get(cwd);
}

/**
 * Append a warning line to <repoPath>/.kimi/state/warnings.jsonl.
 *
 * Never throws: warn() is called from catch blocks, so a failure here
 * (read-only repo, missing dir) degrades to stderr instead of masking the
 * original error.
 *
 * @param {string} module
 * @param {Error|string} error
 * @param {string} [severity='warning']
 * @param {string} [repoPath] - repo whose .kimi/state receives the warning.
 *   Callers that know the session's repo (close handler, reconciliation)
 *   SHOULD pass it; otherwise the repo containing cwd is used.
 */
export async function warn(module, error, severity = 'warning', repoPath) {
  const message = error?.message || String(error);
  try {
    const root = repoPath || await defaultRepoPath();
    const warnDir = path.join(root, '.kimi', 'state');
    await mkdir(warnDir, { recursive: true });
    await ensureKimiExcluded(root);
    const line = JSON.stringify({ timestamp: new Date().toISOString(), module, error: message, severity }) + '\n';
    await appendFile(path.join(warnDir, 'warnings.jsonl'), line);
  } catch {
    try {
      process.stderr.write(`[${module}] ${severity}: ${message}\n`);
    } catch { /* nothing left to do */ }
  }
}

export async function readWarnings(repoPath, since) {
  const warnFile = path.join(repoPath, '.kimi', 'state', 'warnings.jsonl');
  let data;
  try {
    data = await readFile(warnFile, 'utf-8');
  } catch {
    return [];
  }

  const sinceDate = since ? new Date(since) : null;
  return data
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((w) => w && (!sinceDate || new Date(w.timestamp) >= sinceDate));
}
