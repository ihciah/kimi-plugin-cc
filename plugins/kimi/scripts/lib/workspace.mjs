import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { git } from './exec.mjs';
import { DEFAULT_PROVIDER, providerScopedName } from './providers/index.mjs';

/**
 * Repo root of `start`, or `start` itself when it is not inside a git repo.
 * The single implementation — git.mjs re-exports it.
 */
export async function findRepoRoot(start = process.cwd()) {
  const r = await git(['rev-parse', '--show-toplevel'], start);
  return r.code === 0 ? r.stdout.trim() : start;
}

/**
 * Each provider tracks its own latest session per repo, so `/codex:result`
 * never picks up a Kimi run (and vice versa): `.kimi/.session` for Kimi,
 * `.kimi/.session-<provider>` for the others.
 */
function repoSessionFile(repoPath, providerName) {
  return path.join(repoPath, '.kimi', providerScopedName('.session', providerName));
}

export async function readRepoSession(repoPath, providerName = DEFAULT_PROVIDER) {
  try {
    const data = await readFile(repoSessionFile(repoPath, providerName), 'utf-8');
    return data.trim() || null;
  } catch {
    return null;
  }
}

export async function writeRepoSession(repoPath, sessionId, providerName = DEFAULT_PROVIDER) {
  await mkdir(path.join(repoPath, '.kimi'), { recursive: true });
  await ensureKimiExcluded(repoPath);
  await writeFile(repoSessionFile(repoPath, providerName), sessionId);
}

const excluded = new Set();

/**
 * Keep the plugin's per-repo state (.kimi/ — session pointer, warnings,
 * checkpoints, monitor snapshots) out of the user's commits by listing it in
 * the repo-local, never-committed .git/info/exclude. Idempotent, cached per
 * process, and silently a no-op outside a git repo.
 */
export async function ensureKimiExcluded(repoPath) {
  if (!repoPath || excluded.has(repoPath)) return;
  excluded.add(repoPath);
  try {
    const r = await git(['rev-parse', '--git-path', 'info/exclude'], repoPath);
    if (r.code !== 0) return;
    const file = path.resolve(repoPath, r.stdout.trim());
    let current = '';
    try {
      current = await readFile(file, 'utf-8');
    } catch { /* no exclude file yet */ }
    if (current.split('\n').some((l) => ['/.kimi/', '.kimi/', '/.kimi', '.kimi'].includes(l.trim()))) return;
    await mkdir(path.dirname(file), { recursive: true });
    const sep = current && !current.endsWith('\n') ? '\n' : '';
    await writeFile(file, `${current}${sep}# kimi-plugin-cc session state\n/.kimi/\n`);
  } catch {
    // best-effort: commitWork also filters .kimi/ paths explicitly
  }
}
