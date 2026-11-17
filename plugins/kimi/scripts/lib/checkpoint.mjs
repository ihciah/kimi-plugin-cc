import { writeFile, mkdir, readFile, readdir, access } from 'node:fs/promises';
import path from 'node:path';
import { git } from './exec.mjs';
import { sessionChanges } from './commit.mjs';
import { warn } from './warn.mjs';

function checkpointDir(repoPath) {
  return path.join(repoPath, '.kimi', 'state', 'checkpoints');
}

/**
 * Save a cancelled session's uncommitted work as a binary-safe patch
 * (<repo>/.kimi/state/checkpoints/<id>.patch + .json).
 *
 * The working tree is NOT reverted — the work stays in place for
 * inspection. The patch covers the session's own changes (touches_paths
 * scope, user's pre-existing changes excluded) including NEW files, which
 * a plain `git diff` would miss.
 *
 * @returns {Promise<object|null>} the checkpoint record, or null when there was nothing to save
 */
export async function saveCheckpoint(sessionId, meta) {
  const repoPath = meta?.repo_path;
  if (!repoPath) return null;
  try {
    const changes = await sessionChanges(repoPath, meta);
    if (!changes.ok || changes.paths.length === 0) return null;

    const untracked = new Set(changes.untracked);
    const tracked = changes.paths.filter((p) => !untracked.has(p));
    let patch = '';
    if (tracked.length) {
      const hasHead = (await git(['rev-parse', '--verify', '-q', 'HEAD'], repoPath)).code === 0;
      const r = await git(['--literal-pathspecs', 'diff', '--binary', ...(hasHead ? ['HEAD'] : []), '--', ...tracked], repoPath);
      patch += r.stdout;
    }
    for (const p of untracked) {
      // --no-index exits 1 when the files differ — that is the success case.
      const r = await git(['diff', '--binary', '--no-index', '--', '/dev/null', p], repoPath);
      patch += r.stdout;
    }
    if (!patch.trim()) return null;

    const dir = checkpointDir(repoPath);
    await mkdir(dir, { recursive: true });
    const patchFile = path.join(dir, `${sessionId}.patch`);
    await writeFile(patchFile, patch);
    const record = {
      session_id: sessionId,
      created_at: new Date().toISOString(),
      touches_paths: meta.touches_paths || [],
      paths: changes.paths,
      patch_file: patchFile,
    };
    await writeFile(path.join(dir, `${sessionId}.json`), JSON.stringify(record, null, 2));
    return record;
  } catch (e) {
    await warn('checkpoint', e, 'warning', repoPath);
    return null;
  }
}

export async function listCheckpoints(repoPath) {
  const dir = checkpointDir(repoPath);
  let files;
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const checkpoints = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      checkpoints.push(JSON.parse(await readFile(path.join(dir, f), 'utf-8')));
    } catch (e) {
      // One corrupt record must not hide every other checkpoint.
      await warn('checkpoint', `unreadable checkpoint ${f}: ${e.message}`, 'warning', repoPath);
    }
  }
  return checkpoints.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

/**
 * Re-apply a checkpoint patch. Because cancellation leaves the work in the
 * tree, the common case is that the patch is ALREADY applied — detected via
 * a reverse check and reported as success (already_applied: true) instead of
 * a spurious conflict.
 *
 * @returns {Promise<{ok: boolean, sessionId: string, already_applied?: boolean, error?: string}>}
 */
export async function restoreCheckpoint(sessionId, repoPath) {
  const patchFile = path.join(checkpointDir(repoPath), `${sessionId}.patch`);
  try {
    await access(patchFile);
  } catch {
    return { ok: false, sessionId, error: `no checkpoint patch for ${sessionId}` };
  }
  const forward = await git(['apply', '--check', patchFile], repoPath);
  if (forward.code === 0) {
    const r = await git(['apply', patchFile], repoPath);
    if (r.code === 0) return { ok: true, sessionId };
    return { ok: false, sessionId, error: r.stderr.trim() || 'git apply failed' };
  }
  const reverse = await git(['apply', '--reverse', '--check', patchFile], repoPath);
  if (reverse.code === 0) return { ok: true, sessionId, already_applied: true };
  return { ok: false, sessionId, error: forward.stderr.trim() || 'checkpoint patch does not apply' };
}
