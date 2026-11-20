import { mkdir, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { git } from './exec.mjs';
import { providerOf, agentSessionIdOf } from './providers/index.mjs';

/**
 * Resolve whether a session's work should be committed, per its auto_commit_policy.
 *
 * @param {string} policy - 'on' | 'off' | 'on-clean'
 * @param {object} ctx
 * @param {number} ctx.exitCode - the Kimi exit code (0 = success)
 * @param {number} ctx.retries - number of retries the crank needed
 * @returns {boolean}
 */
export function shouldCommit(policy, ctx = {}) {
  if (policy === 'off') return false;
  if (policy === 'on') return true;
  return (ctx.exitCode === 0) && ((ctx.retries ?? 0) === 0);
}

/** The plugin's own per-repo state — never part of a session's work. */
export function isKimiStatePath(p) {
  return p === '.kimi' || p.startsWith('.kimi/');
}

/**
 * Parse `git status --porcelain=v1 -z` output.
 * Renames/copies carry a second NUL-separated field (the original path).
 *
 * @returns {Array<{path: string, xy: string, orig?: string}>}
 */
export function parsePorcelainZ(out) {
  const fields = out.split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f || f.length < 4) continue;
    const xy = f.slice(0, 2);
    const entry = { path: f.slice(3), xy };
    if (xy[0] === 'R' || xy[0] === 'C') entry.orig = fields[++i];
    entries.push(entry);
  }
  return entries;
}

/**
 * Every changed path in the working tree (tracked edits, deletions, renames
 * and untracked files, individually listed), optionally limited to pathspecs.
 *
 * @returns {Promise<{ok: boolean, entries: Array<{path: string, xy: string, orig?: string}>, error?: string}>}
 */
export async function listChangedEntries(repoPath, pathspecs = []) {
  const args = ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '-uall'];
  if (pathspecs.length) args.push('--', ...pathspecs);
  const r = await git(args, repoPath);
  if (r.code !== 0) return { ok: false, entries: [], error: r.stderr.trim() || String(r.code) };
  return { ok: true, entries: parsePorcelainZ(r.stdout) };
}

function entryPaths(entries) {
  const out = [];
  for (const e of entries) {
    out.push(e.path);
    if (e.xy[0] === 'R' && e.orig) out.push(e.orig);
  }
  return out;
}

/**
 * Paths that were already dirty (modified, staged or untracked) before a
 * session started — the user's own work in progress. Recorded in meta as
 * pre_dirty_paths so commit and checkpoint never attribute it to Kimi.
 *
 * @returns {Promise<string[]>} [] when the repo is clean or git is unavailable
 */
export async function snapshotDirtyPaths(repoPath) {
  const r = await listChangedEntries(repoPath);
  if (!r.ok) return [];
  return entryPaths(r.entries).filter((p) => !isKimiStatePath(p));
}

/**
 * The working-tree changes attributable to a session.
 *
 * - Scoped to meta.touches_paths when set.
 * - Excludes .kimi/ state and every path that was dirty before the session
 *   started (meta.pre_dirty_paths). A pre-dirty file Kimi also edited cannot
 *   be split, so it is left uncommitted and reported in `skipped`.
 * - Legacy sessions (no pre_dirty_paths recorded) keep the old rules: with
 *   a baseline_sha and no touches_paths only tracked changes are taken.
 *
 * @returns {Promise<{ok: boolean, paths: string[], untracked: string[], skipped: string[], legacy: boolean, error?: string}>}
 */
export async function sessionChanges(repoPath, meta = {}) {
  const touches = Array.isArray(meta.touches_paths) ? meta.touches_paths.filter(Boolean) : [];
  const r = await listChangedEntries(repoPath, touches);
  if (!r.ok) return { ok: false, paths: [], untracked: [], skipped: [], legacy: false, error: r.error };

  const legacy = !Array.isArray(meta.pre_dirty_paths);
  // Legacy sessions with a baseline but no scope used to stage only tracked
  // changes since that baseline — keep that conservative rule for them.
  const legacyTrackedOnly = legacy && touches.length === 0 && !!meta.baseline_sha;
  const preDirty = new Set(meta.pre_dirty_paths || []);
  const paths = [];
  const untracked = [];
  const skipped = [];
  for (const e of r.entries) {
    const isUntracked = e.xy === '??';
    for (const p of entryPaths([e])) {
      if (isKimiStatePath(p)) continue;
      if (preDirty.has(p)) {
        skipped.push(p);
        continue;
      }
      if (legacyTrackedOnly && isUntracked) continue;
      paths.push(p);
      if (isUntracked) untracked.push(p);
    }
  }
  return { ok: true, paths: [...new Set(paths)], untracked, skipped: [...new Set(skipped)], legacy };
}

/**
 * Serialize git index mutations across concurrent cranks in the same repo
 * (batch waves): an atomic mkdir lock under .kimi/state. A lock older than
 * staleMs is assumed abandoned (crashed holder) and broken.
 */
export async function withRepoLock(repoPath, fn, { timeoutMs = 120000, staleMs = 300000 } = {}) {
  const lockDir = path.join(repoPath, '.kimi', 'state', 'git.lock');
  await mkdir(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let delay = 50;
  for (;;) {
    try {
      await mkdir(lockDir);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const s = await stat(lockDir);
        if (Date.now() - s.mtimeMs > staleMs) {
          await rmdir(lockDir).catch(() => {});
          continue;
        }
      } catch { /* released between mkdir and stat — retry */ }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockDir}`);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 1000);
    }
  }
  try {
    return await fn();
  } finally {
    await rmdir(lockDir).catch(() => {});
  }
}

/**
 * Commit message for a session: a readable subject (tag / task title /
 * first line of the task), with the ids that trace it back in the body.
 */
export function commitMessage(sessionId, meta = {}) {
  const id8 = sessionId.slice(0, 8);
  const title = String(meta.title || '').replace(/\s+/g, ' ').trim();
  const head = title ? (title.length > 64 ? `${title.slice(0, 61)}...` : title) : `session ${id8}`;
  const provider = providerOf(meta);
  const subject = meta.tag ? `${meta.tag}: ${head}` : `${provider.name}: ${head}`;
  const body = [`kimi-plugin-cc session: ${sessionId}`];
  const agentSessionId = agentSessionIdOf(meta);
  if (agentSessionId) body.push(`${provider.displayName} session: ${agentSessionId}`);
  if (meta.task_path) body.push(`Task: ${meta.task_path}`);
  return `${subject}\n\n${body.join('\n')}`;
}

/**
 * Durably commit the working-tree changes an agent session produced.
 *
 * Honors meta.auto_commit_policy. Only the session's own changes are
 * committed (see sessionChanges); the user's pre-existing work — including
 * anything they had already staged — stays out of the commit because the
 * commit is built in a temporary index seeded from HEAD.
 *
 * Returns the commit result without throwing — git failures leave
 * committed:false so the supervisor can still see (and recover) the diff.
 *
 * @param {string} repoPath - absolute path to the repo/worktree root
 * @param {string} sessionId
 * @param {object} meta - session meta (auto_commit_policy, tag, touches_paths, pre_dirty_paths, timed_out)
 * @param {object} ctx - { exitCode, retries, timedOut }
 * @returns {Promise<{committed: boolean, commit_sha: string|null, reason: string, skipped_paths?: string[]}>}
 */
export async function commitWork(repoPath, sessionId, meta, ctx = {}) {
  const policy = meta.auto_commit_policy || 'on-clean';

  // A timeout is terminal: the work is left for inspection under every policy.
  if (ctx.timedOut || meta.timed_out) {
    return { committed: false, commit_sha: null, reason: 'timed out — work left uncommitted for inspection' };
  }
  if (!shouldCommit(policy, ctx)) {
    return { committed: false, commit_sha: null, reason: `policy=${policy} not satisfied` };
  }

  try {
    return await withRepoLock(repoPath, () => commitLocked(repoPath, sessionId, meta, policy));
  } catch (e) {
    return { committed: false, commit_sha: null, reason: `commit failed: ${e.message}` };
  }
}

async function commitLocked(repoPath, sessionId, meta, policy) {
  const changes = await sessionChanges(repoPath, meta);
  if (!changes.ok) {
    return { committed: false, commit_sha: null, reason: `git status failed: ${changes.error}` };
  }
  const skippedInfo = changes.skipped.length ? { skipped_paths: changes.skipped } : {};
  if (changes.paths.length === 0) {
    let reason = 'no changes to commit';
    if (changes.skipped.length) reason = 'only pre-existing user changes present — left uncommitted';
    else if (changes.legacy && meta.baseline_sha) reason = 'no tracked changes since baseline';
    return { committed: false, commit_sha: null, reason, ...skippedInfo };
  }

  const id8 = sessionId.slice(0, 8);
  const message = commitMessage(sessionId, meta);

  // Build the commit in a TEMPORARY index seeded from HEAD: only the
  // session's paths are staged into it, so whatever the user had staged in
  // the real index never leaks into Kimi's commit (and renames/deletions
  // stage cleanly because HEAD's entries are present).
  const gitDirR = await git(['rev-parse', '--absolute-git-dir'], repoPath);
  if (gitDirR.code !== 0) {
    return { committed: false, commit_sha: null, reason: `not a git repo: ${gitDirR.stderr.trim()}`, ...skippedInfo };
  }
  const tmpIndex = path.join(gitDirR.stdout.trim(), `kimi-index-${id8}-${process.pid}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    const hasHead = (await git(['rev-parse', '--verify', '-q', 'HEAD'], repoPath)).code === 0;
    const seed = await git(hasHead ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], repoPath, { env });
    if (seed.code !== 0) {
      return { committed: false, commit_sha: null, reason: `git read-tree failed: ${seed.stderr.trim()}`, ...skippedInfo };
    }
    const add = await git(['--literal-pathspecs', 'add', '-A', '--', ...changes.paths], repoPath, { env });
    if (add.code !== 0) {
      // One odd path (e.g. added-then-deleted, in neither HEAD nor the tree)
      // must not sink the whole commit — stage path by path instead.
      for (const p of changes.paths) {
        await git(['--literal-pathspecs', 'add', '-A', '--', p], repoPath, { env });
      }
    }
    const staged = await git(['diff', '--cached', '--name-only', ...(hasHead ? ['HEAD'] : [])], repoPath, { env });
    if (!staged.stdout.trim()) {
      return { committed: false, commit_sha: null, reason: 'nothing to stage for this session', ...skippedInfo };
    }
    const commit = await git(['commit', '--no-verify', '-q', '-m', message], repoPath, { env });
    if (commit.code !== 0) {
      return {
        committed: false, commit_sha: null,
        reason: `git commit failed: ${commit.stderr.trim() || commit.stdout.trim()}`,
        ...skippedInfo,
      };
    }
  } finally {
    await rm(tmpIndex, { force: true }).catch(() => {});
    await rm(`${tmpIndex}.lock`, { force: true }).catch(() => {});
  }

  // Sync the REAL index for the committed paths only, so they read clean in
  // `git status`; the user's other staged entries are untouched.
  await git(['--literal-pathspecs', 'reset', '-q', '--', ...changes.paths], repoPath);

  const head = await git(['rev-parse', 'HEAD'], repoPath);
  const sha = head.code === 0 ? head.stdout.trim() : null;
  return { committed: true, commit_sha: sha, reason: `committed via policy=${policy}`, ...skippedInfo };
}
