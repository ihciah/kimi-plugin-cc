import { writeFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { gitOut, remoteGitOpts } from './exec.mjs';
import { getSessionDir } from './paths.mjs';
import { warn } from './warn.mjs';

export { findRepoRoot } from './workspace.mjs';

/** Degrade a git failure to '' for diff capture, but never silently. */
async function diffOrEmpty(promise, repoPath) {
  try {
    return await promise;
  } catch (e) {
    await warn('git', e, 'warning', repoPath);
    return '';
  }
}

/**
 * Capture pre/post diff for a session.
 */
export async function captureDiff(sessionId, phase, repoPath = process.cwd()) {
  const sessDir = getSessionDir(sessionId);
  await mkdir(sessDir, { recursive: true });

  const diff = await diffOrEmpty(gitOut(['diff', 'HEAD'], repoPath), repoPath);
  const status = await diffOrEmpty(gitOut(['status', '--short'], repoPath), repoPath);

  await writeFile(path.join(sessDir, `${phase}.diff`), diff);
  await writeFile(path.join(sessDir, `${phase}.status`), status);
}

/**
 * Get diff against a base ref. Throws on git failure (e.g. an invalid ref)
 * so callers can surface the error instead of emitting an empty diff.
 */
export async function getBranchDiff(baseRef, repoPath = process.cwd()) {
  return gitOut(['diff', `${baseRef}...HEAD`], repoPath);
}

/**
 * Get diff of uncommitted changes.
 */
export async function getWorkingDiff(repoPath = process.cwd()) {
  return diffOrEmpty(gitOut(['diff'], repoPath), repoPath);
}

/**
 * Current branch name, or null on a detached HEAD / outside a repo.
 */
export async function getCurrentBranch(repoPath = process.cwd()) {
  try {
    const name = (await gitOut(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)).trim();
    return name && name !== 'HEAD' ? name : null;
  } catch {
    return null;
  }
}

/**
 * Filesystem-safe cache key for a branch: `feature/x` must not become a
 * nested path (the write would fail and silently disable the check).
 */
export function branchCacheName(branch) {
  const safe = branch.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  const hash = crypto.createHash('sha1').update(branch).digest('hex').slice(0, 8);
  return `origin-${safe}-${hash}.json`;
}

/**
 * Fetch origin and report whether ORIGIN moved on any of touchesPaths since
 * the local branch forked from it — i.e. whether a crank on these paths would
 * build on stale code.
 *
 * Direction matters: `git diff local...origin` is origin's changes since the
 * merge base. Local-only (unpushed) commits are the user's own work and are
 * NOT divergence.
 *
 * @param {string[]} touchesPaths
 * @param {string} repoPath
 * @returns {Promise<{diverged: boolean, conflicting_paths: string[], origin_sha: string}>}
 */
export async function fetchAndCompare(touchesPaths, repoPath = process.cwd()) {
  const none = (originSha = '') => ({ diverged: false, conflicting_paths: [], origin_sha: originSha });

  const branch = await getCurrentBranch(repoPath);
  if (!branch) return none(); // detached HEAD — no upstream to compare against

  const stateDir = path.join(repoPath, '.kimi', 'state');
  const stateFile = path.join(stateDir, branchCacheName(branch));
  let cached = null;
  try {
    cached = JSON.parse(await readFile(stateFile, 'utf-8'));
  } catch { /* no cache yet */ }

  const stale = !cached || (Date.now() - new Date(cached.fetched_at).getTime() > 60000);

  let originSha = cached?.origin_sha || '';
  if (stale) {
    try {
      await gitOut(['fetch', '--quiet', 'origin', branch], repoPath, remoteGitOpts());
      originSha = (await gitOut(['rev-parse', '--verify', `origin/${branch}^{commit}`], repoPath)).trim();
    } catch (e) {
      await warn('git', e, 'warning', repoPath);
    }
    if (originSha) {
      // Cache write failure must not discard the sha we just resolved.
      try {
        await mkdir(stateDir, { recursive: true });
        await writeFile(stateFile, JSON.stringify({ branch, origin_sha: originSha, fetched_at: new Date().toISOString() }, null, 2));
      } catch (e) {
        await warn('git', e, 'info', repoPath);
      }
    }
  }

  if (!originSha) return none();

  let localSha = '';
  try {
    localSha = (await gitOut(['rev-parse', 'HEAD'], repoPath)).trim();
  } catch {
    return none(originSha);
  }
  if (localSha === originSha) return none(originSha);

  const conflicting = [];
  for (const tp of touchesPaths) {
    try {
      const diff = await gitOut(['diff', '--name-only', `${localSha}...${originSha}`, '--', tp], repoPath);
      if (diff.trim()) conflicting.push(tp);
    } catch (e) {
      await warn('git', e, 'info', repoPath);
    }
  }

  return {
    diverged: conflicting.length > 0,
    conflicting_paths: conflicting,
    origin_sha: originSha,
  };
}
