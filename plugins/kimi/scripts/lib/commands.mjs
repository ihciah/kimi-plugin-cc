import { watchSession } from './agent.mjs';
import { summarizeTranscript } from './transcript.mjs';
import { getProvider, providerOf, agentSessionIdOf } from './providers/index.mjs';
import { captureDiff, getBranchDiff, getWorkingDiff } from './git.mjs';
import { initSessionDir, readMeta, listSessions, isRunning, getLatestSessionForRepo, parseAge, pruneSessions, metaExists, reconcileDeadSession, TERMINAL_STATUSES, LIVE_STATUSES } from './state.mjs';
import { cancelSession, listCheckpoints, restoreCheckpoint } from './job-control.mjs';
import { runDispatch, superviseSession } from './dispatch.mjs';
import { findRepoRoot, readRepoSession } from './workspace.mjs';
import { renderReport } from './render.mjs';
import { parseTelemetry } from './telemetry.mjs';
import { buildGraph, rollupBatch, parseTask } from './orchestrate.mjs';
import { warn, readWarnings } from './warn.mjs';
import { parseExternalDocs } from './research.mjs';
import { captureBaseline, checkForChanges } from './monitor.mjs';
import { enableReviewGate, disableReviewGate, reviewGateStatus, gateStateFile } from './review-gate.mjs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchGlob } from './glob.mjs';
import { compareSemver } from './semver.mjs';
import { loadRolePrompt, listRoles } from './roles.mjs';
import { run, git, remoteGitOpts } from './exec.mjs';
import { flag } from './flags.mjs';
import { timeoutMs } from './timeouts.mjs';
import { getSessionsDir, getSessionDir } from './paths.mjs';

export { runDispatch } from './dispatch.mjs';

// ------------------------------------------------------------------
// Registry
// ------------------------------------------------------------------

const registry = new Map();

export function register(name, handler) {
  registry.set(name, handler);
}

export function getHandler(name) {
  return registry.get(name);
}

export function listCommands() {
  return Array.from(registry.keys());
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/** Print a JSON error and exit non-zero. */
function fail(obj, code = 1) {
  console.log(JSON.stringify(typeof obj === 'string' ? { error: obj } : obj));
  process.exit(code);
}

/** This repo's latest session for the selected provider. */
async function latestSessionId(opts) {
  const providerName = getProvider(opts.provider).name;
  const repoPath = await findRepoRoot();
  return (await readRepoSession(repoPath, providerName))
    || (await getLatestSessionForRepo(repoPath, providerName))?.session_id
    || null;
}

/** Explicit --session-id, else the first positional, else this repo's latest session. */
async function resolveSessionId(opts, positional, { fallbackToLatest = true } = {}) {
  const explicit = opts.session_id || positional?.[1];
  if (explicit || !fallbackToLatest) return explicit || null;
  return latestSessionId(opts);
}

/** List views are scoped to the selected provider (sessions predating providers are Kimi's). */
async function providerSessions(opts) {
  const providerName = getProvider(opts.provider).name;
  return (await listSessions()).filter((s) => providerOf(s).name === providerName);
}

/** meta for a session, or null when missing/unreadable. */
async function readMetaOrNull(sessionId) {
  try {
    return await readMeta(sessionId);
  } catch {
    return null;
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

/**
 * Default batch-wave wait budget: the per-crank hard cap
 * (KIMI_DISPATCH_TIMEOUT_MS, default 40m) plus a 60s margin so a healthy
 * crank is never cancelled at the old flat 10-minute deadline. Read at call
 * time so env overrides apply.
 */
export function batchWaitDefaultMs() {
  return timeoutMs('KIMI_DISPATCH_TIMEOUT_MS') + 60000;
}

async function waitForSessions(sessionIds, timeoutMs = batchWaitDefaultMs()) {
  const start = Date.now();
  const pending = new Set(sessionIds);
  while (pending.size > 0) {
    if (Date.now() - start > timeoutMs) break;
    for (const id of Array.from(pending)) {
      const running = await isRunning(id);
      if (!running) {
        try {
          let meta = await readMeta(id);
          // Supervisor died before finalizing → reconcile (interrupted +
          // salvage commit) instead of waiting for the deadline and
          // force-cancelling a session that is already gone.
          if (LIVE_STATUSES.has(meta.status)) {
            meta = await reconcileDeadSession(id, meta);
          }
          if (TERMINAL_STATUSES.has(meta.status)) {
            pending.delete(id);
          }
        } catch {
          pending.delete(id);
        }
      }
    }
    if (pending.size > 0) await new Promise((r) => setTimeout(r, 2000));
  }
  // Anything still pending at the deadline is stuck — actively cancel it
  // (kills the process + marks meta cancelled) rather than leaking a hung
  // child and an indeterminate working tree.
  const stuck = Array.from(pending);
  for (const id of stuck) {
    try {
      await cancelSession(id);
    } catch (e) {
      await warn('batch', e, 'warning');
    }
  }
  return stuck;
}

function priorityValue(p) {
  if (p === 'P0') return 0;
  if (p === 'P1') return 1;
  return 2;
}

function taskPrompt(task) {
  return `Execute the following task:\n\nTask ID: ${task.id}\nTitle: ${task.title}\n\n${task.path}`;
}

// ------------------------------------------------------------------
// Command handlers
// ------------------------------------------------------------------

async function cmdDispatch(opts) {
  if (opts.prompt_file !== undefined) {
    if (opts.prompt) fail('--prompt and --prompt-file are mutually exclusive — pick one');
    const src = opts.prompt_file;
    if (src === true) fail('--prompt-file needs a path (or - for stdin)');
    try {
      opts.prompt = src === '-' ? await readStdin() : await readFile(path.resolve(src), 'utf-8');
    } catch (e) {
      fail(`Cannot read --prompt-file ${src}: ${e.message}`);
    }
    delete opts.prompt_file;
  }
  if (!opts.prompt || opts.prompt === true || !String(opts.prompt).trim()) {
    fail('Missing required --prompt <text> (or --prompt-file <path|->)');
  }
  if (flag(opts, 'fresh') && flag(opts, 'resume')) {
    fail('--fresh and --resume are contradictory — pick one');
  }
  if (opts.continue_session !== undefined) {
    if (opts.continue_session === true) fail('--continue-session needs a session id');
    if (flag(opts, 'resume') || flag(opts, 'fresh')) fail('--continue-session cannot be combined with --resume or --fresh');
  }
  const result = await runDispatch(opts);
  console.log(JSON.stringify(result));
  if (result.exitCode) process.exit(result.exitCode);
}

async function cmdStatus(opts, positional) {
  await initSessionDir();
  // Explicit --session-id wins; otherwise the first positional is the id
  // (README: /kimi:status task-abc123).
  const sessionId = await resolveSessionId(opts, positional, { fallbackToLatest: false });
  if (!sessionId) {
    console.log(JSON.stringify({ sessions: await providerSessions(opts) }));
    return;
  }
  try {
    let meta = await readMeta(sessionId);
    meta.running = LIVE_STATUSES.has(meta.status) ? await isRunning(sessionId) : false;
    // A dead supervisor must not leave the session reporting 'running'
    // forever — reconcile to 'interrupted' (and salvage per policy).
    if (!meta.running && LIVE_STATUSES.has(meta.status)) {
      meta = await reconcileDeadSession(sessionId, meta);
      meta.running = false;
    }
    const agentSessionId = agentSessionIdOf(meta);
    if (agentSessionId) Object.assign(meta, providerOf(meta).handoff(agentSessionId));
    console.log(JSON.stringify(meta));
  } catch (e) {
    // A present-but-unparseable meta.json is NOT "not found" — say so.
    const corrupted = e && e.code !== 'ENOENT' && (await metaExists(sessionId));
    fail(corrupted
      ? { error: 'Session meta corrupted', session_id: sessionId, detail: e.message }
      : { error: 'Session not found' });
  }
}

async function cmdResult(opts, positional) {
  const sessionId = await resolveSessionId(opts, positional);
  if (!sessionId) fail('No session found');

  const outputFile = path.join(getSessionDir(sessionId), 'output.jsonl');
  let data;
  try {
    data = await readFile(outputFile, 'utf-8');
  } catch {
    fail('No output captured yet');
  }
  if (flag(opts, 'raw')) {
    console.log(data);
    return;
  }

  const meta = await readMetaOrNull(sessionId);
  const provider = providerOf(meta);
  const { finalMessage } = await summarizeTranscript(outputFile, provider);
  if (!finalMessage) {
    console.log('(no assistant message found)');
    return;
  }
  console.log(finalMessage);
  // Surface the native resume handoff (stderr keeps stdout pipe-clean).
  const agentSessionId = agentSessionIdOf(meta);
  if (agentSessionId) {
    console.error(`[handoff] reopen this run in ${provider.displayName}: ${provider.handoff(agentSessionId).handoff}`);
  }
}

async function cmdCancel(opts, positional) {
  const sessionId = await resolveSessionId(opts, positional);
  if (!sessionId) fail('No session found');
  console.log(JSON.stringify(await cancelSession(sessionId)));
}

async function cmdDiffCapture(opts) {
  if (!opts.session_id || !opts.phase) fail('Usage: diff-capture --session-id <id> --phase <pre|post>');
  await captureDiff(opts.session_id, opts.phase, await findRepoRoot());
}

async function cmdBranchDiff(opts) {
  const base = opts.base || 'main';
  try {
    console.log(await getBranchDiff(base, await findRepoRoot()));
  } catch (e) {
    // An invalid ref (e.g. --base mian) must be loud, not an empty diff.
    fail(`branch-diff failed for base "${base}": ${e.message}`);
  }
}

async function cmdWorkingDiff() {
  console.log(await getWorkingDiff(await findRepoRoot()));
}

async function cmdLatestSession(opts) {
  console.log(JSON.stringify({ session_id: await latestSessionId(opts) }));
}

async function cmdWatch(opts) {
  if (!opts.session_id) fail('Missing --session-id');
  await watchSession(opts.session_id, { verbose: flag(opts, 'verbose') });
}

// ------------------------------------------------------------------
// supervise — INTERNAL. Runs the background crank for a session dispatched
// with --background, through the SAME pipeline as a foreground dispatch.
// Spawned detached by spawnSupervisor (job-control.mjs) as a re-exec of this
// broker; never invoked by users, not in the README. Its stdio goes to
// <session>/supervisor.log.
// ------------------------------------------------------------------

async function cmdSupervise(opts) {
  const sessionId = opts.session_id;
  if (!sessionId) {
    process.stderr.write('supervise: missing --session-id\n');
    process.exit(1);
  }
  try {
    const r = await superviseSession(sessionId);
    process.stderr.write(`supervise: ${sessionId} finished: ${r.status}\n`);
  } catch (e) {
    process.stderr.write(`supervise: ${e.stack || e.message}\n`);
    process.exitCode = 1;
  }
}

async function cmdReport(opts) {
  const since = opts.since;
  const tag = opts.tag;
  const format = opts.format || 'md';
  let filtered = await providerSessions(opts);

  if (since) {
    const sinceDate = new Date(since);
    if (Number.isNaN(sinceDate.getTime())) fail(`Invalid --since "${since}" — expected an ISO date`);
    filtered = filtered.filter((s) => new Date(s.started_at) >= sinceDate);
  } else if (!tag) {
    // The 24h default window applies only when NEITHER --since nor --tag was
    // given — a tag lookup must search all history, not just today.
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    filtered = filtered.filter((s) => new Date(s.started_at) >= dayAgo);
  }

  if (tag) filtered = filtered.filter((s) => s.tag === tag);
  filtered.sort((a, b) => new Date(a.started_at) - new Date(b.started_at));

  if (format === 'json') {
    console.log(JSON.stringify(rollupBatch(filtered)));
  } else if (format === 'table') {
    for (const s of filtered) {
      const dur = s.started_at && s.finished_at
        ? Math.round((new Date(s.finished_at) - new Date(s.started_at)) / 1000) + 's' : '-';
      const tok = s.telemetry ? ((s.telemetry.prompt_tokens || 0) + (s.telemetry.completion_tokens || 0)) : '-';
      console.log(`${s.session_id?.slice(0, 8)}\t${s.status}\t${dur}\t${s.committed ? 'yes' : 'no'}\t${s.commit_sha?.slice(0, 7) || '-'}\t${tok}`);
    }
  } else {
    console.log(renderReport(filtered));
  }
}

async function cmdTelemetry(opts) {
  if (!opts.session_id) fail('Missing --session-id');
  const provider = providerOf(await readMetaOrNull(opts.session_id));
  const telem = await parseTelemetry(path.join(getSessionDir(opts.session_id), 'output.jsonl'), provider);
  if (!telem) fail('No telemetry found');
  console.log(JSON.stringify(telem));
}

async function cmdCheckpoint(opts) {
  const sessionId = opts.session_id;
  const repoPath = await findRepoRoot();

  if (flag(opts, 'list')) {
    console.log(JSON.stringify(await listCheckpoints(repoPath)));
    return;
  }
  if (flag(opts, 'restore') && sessionId) {
    const r = await restoreCheckpoint(sessionId, repoPath);
    console.log(JSON.stringify(r));
    if (!r.ok) process.exit(1);
    return;
  }
  if (sessionId) {
    const cp = (await listCheckpoints(repoPath)).find((c) => c.session_id === sessionId);
    if (!cp) fail('Checkpoint not found');
    console.log(JSON.stringify(cp));
    return;
  }
  fail('Usage: checkpoint --session-id <id> [--restore] | checkpoint --list');
}

async function cmdMonitor(opts) {
  const repoPath = await findRepoRoot();
  const taskPath = opts.task_path;
  if (!taskPath) fail('Missing --task-path');

  let content;
  try {
    content = await readFile(path.resolve(taskPath), 'utf-8');
  } catch {
    fail('Cannot read task file');
  }

  const urls = parseExternalDocs(content).map((e) => e.url);
  const snapshotDir = path.join(repoPath, '.kimi', 'state', 'monitors');

  if (flag(opts, 'check')) {
    const results = [];
    for (const url of urls) {
      const check = await checkForChanges(url, snapshotDir);
      results.push({ url, changed: check?.changed || false, diff: check?.diff || '' });
    }
    console.log(JSON.stringify(results));
    return;
  }

  // Capture baselines
  const results = [];
  for (const url of urls) {
    const captured = await captureBaseline(url, snapshotDir);
    results.push({ url, captured: !!captured });
  }
  console.log(JSON.stringify(results));
}

async function cmdWarnings(opts) {
  console.log(JSON.stringify(await readWarnings(await findRepoRoot(), opts.since)));
}

// The plugin root (the directory holding .claude-plugin/plugin.json),
// resolved from THIS script — never from the caller's cwd.
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function cmdCheckUpdate() {
  // plugin.json ships with every install (dev checkout and marketplace cache
  // alike); package.json only exists in a dev checkout.
  const manifest = JSON.parse(await readFile(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf-8'));
  const localVersion = manifest.version;

  const top = await git(['rev-parse', '--show-toplevel'], PLUGIN_ROOT);
  if (top.code !== 0) {
    // Marketplace install: a cached copy with no git metadata — the version
    // can't be compared from here; Claude Code's plugin manager owns updates.
    console.log(JSON.stringify({
      local_version: localVersion,
      latest_tag: null,
      behind: null,
      install: 'marketplace',
      update_command: 'Run /plugin marketplace update ihciah-kimi, then /plugin to update kimi@ihciah-kimi, then /reload-plugins',
    }));
    return;
  }
  const repoPath = top.stdout.trim();

  let latest = null;
  const r = await git(['ls-remote', '--tags', 'origin'], repoPath, remoteGitOpts());
  if (r.code === 0) {
    for (const line of r.stdout.split('\n')) {
      const m = line.match(/refs\/tags\/v(\d+\.\d+\.\d+)$/);
      if (m && (!latest || compareSemver(m[1], latest) > 0)) latest = m[1];
    }
  }
  const cmp = latest ? compareSemver(latest, localVersion) : 0;

  console.log(JSON.stringify({
    local_version: localVersion,
    latest_tag: latest || localVersion,
    behind: cmp > 0,
    ahead: cmp < 0,
    install: 'git',
    ...(r.code !== 0 ? { offline: true } : {}),
    update_command: `cd ${JSON.stringify(repoPath)} && git pull && /reload-plugins`,
  }));
}

/** Common dispatch options for batch/next: never inherit a fixed --session-id. */
function taskDispatchOpts(opts, task, extra = {}) {
  const { session_id: _ignored, ...rest } = opts;
  return {
    ...rest,
    prompt: taskPrompt(task),
    role: 'coder',
    task_path: task.path,
    touches_paths: task.touches_paths.join(','),
    ...extra,
  };
}

async function cmdBatch(opts, positional) {
  const repoPath = await findRepoRoot();
  const pattern = positional[1];
  if (!pattern) fail('Missing glob pattern');

  const maxParallel = parseInt(opts.max_parallel || '4', 10);
  if (!Number.isInteger(maxParallel) || maxParallel < 1) fail(`Invalid --max-parallel "${opts.max_parallel}"`);

  const taskPaths = [];
  const baseDir = path.resolve(repoPath, path.dirname(pattern));
  const baseName = path.basename(pattern);
  try {
    for (const e of await readdir(baseDir)) {
      if (matchGlob(e, baseName)) taskPaths.push(path.join(baseDir, e));
    }
  } catch (e) {
    await warn('batch', e, 'error', repoPath);
    fail('Cannot read task directory');
  }
  if (taskPaths.length === 0) fail({ error: 'No tasks matched', pattern });

  // Waves hold tasks with disjoint touches_paths (tasks without scope run
  // alone), at most maxParallel per wave; git index writes are serialized by
  // commitWork's repo lock.
  const { waves } = await buildGraph(taskPaths, maxParallel);
  const sessionIds = [];
  const errors = [];

  for (let w = 0; w < waves.length; w++) {
    const wave = waves[w];
    console.log(JSON.stringify({ wave: w + 1, total: waves.length, tasks: wave.map((t) => t.id) }));

    // allSettled: one task failing to dispatch must not abandon the
    // supervisors its siblings already started.
    const settled = await Promise.allSettled(
      wave.map((task) => runDispatch(taskDispatchOpts(opts, task, { background: true }))),
    );
    const started = [];
    settled.forEach((r, i) => {
      if (r.status === 'rejected') {
        errors.push({ task: wave[i].id, error: r.reason?.message || String(r.reason) });
        return;
      }
      const id = r.value.session_id || r.value.sessionId;
      if (id) sessionIds.push(id);
      if (id && r.value.status === 'started') started.push(id);
    });

    const stuck = await waitForSessions(started);
    if (stuck.length > 0) {
      console.log(JSON.stringify({ warning: 'Some sessions did not complete', stuck }));
    }
  }

  const wanted = new Set(sessionIds);
  const relevant = (await listSessions()).filter((s) => wanted.has(s.session_id));
  console.log(JSON.stringify({ ...rollupBatch(relevant), ...(errors.length ? { dispatch_errors: errors } : {}) }));
  if (errors.length) process.exitCode = 1;
}

async function cmdNext(opts) {
  const repoPath = await findRepoRoot();
  const tasksDir = path.resolve(opts.tasks_dir || path.join(repoPath, 'tasks'));

  let files;
  try {
    files = await readdir(tasksDir);
  } catch {
    console.log(JSON.stringify({ status: 'no-ready-tasks', tasks_dir: tasksDir }));
    return;
  }

  // Parse every task file once.
  const parsed = (await Promise.all(
    files.filter((f) => f.endsWith('.md')).map((f) => parseTask(path.join(tasksDir, f))),
  )).filter(Boolean);
  const byId = new Map(parsed.map((t) => [t.id, t]));
  const ready = parsed
    .filter((t) => t.status === 'ready')
    .sort((a, b) => priorityValue(a.priority) - priorityValue(b.priority));

  for (const task of ready) {
    const depsSatisfied = task.depends_on.every((depId) => byId.get(depId)?.status === 'completed');
    if (depsSatisfied) {
      const result = await runDispatch(taskDispatchOpts(opts, task));
      console.log(JSON.stringify(result));
      if (result.exitCode) process.exit(result.exitCode);
      return;
    }
  }

  console.log(JSON.stringify({ status: 'no-ready-tasks' }));
}

// ------------------------------------------------------------------
// doctor — verify the provider's install end to end (no quota spent)
// ------------------------------------------------------------------

async function cmdDoctor(opts) {
  const provider = getProvider(opts.provider);
  const report = { provider: provider.name, checks: await provider.doctor() };

  // The plugin's role prompts load
  const roles = {};
  for (const role of listRoles()) {
    try {
      await loadRolePrompt(role);
      roles[role] = true;
    } catch {
      roles[role] = false;
    }
  }
  report.checks.roles = { ok: Object.values(roles).every(Boolean), roles };

  report.ok = report.checks.binary.ok && report.checks.auth.ok && report.checks.roles.ok;
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

// ------------------------------------------------------------------
// review-gate — enable/disable the Stop-hook review gate
// ------------------------------------------------------------------

async function cmdReviewGate(opts) {
  const stateFile = gateStateFile(getProvider(opts.provider).name);
  if (flag(opts, 'enable')) {
    console.log(JSON.stringify(await enableReviewGate(stateFile)));
    return;
  }
  if (flag(opts, 'disable')) {
    console.log(JSON.stringify(await disableReviewGate(stateFile)));
    return;
  }
  console.log(JSON.stringify(await reviewGateStatus(stateFile)));
}

// ------------------------------------------------------------------
// export-debug — one-command debug bundle for a session
// ------------------------------------------------------------------

async function cmdExportDebug(opts) {
  const sessionId = await resolveSessionId(opts, null);
  if (!sessionId) fail({ ok: false, error: 'No session found' });

  // Missing meta — the degraded path still bundles the session dir.
  const meta = await readMetaOrNull(sessionId);
  const provider = providerOf(meta);
  const agentSessionId = agentSessionIdOf(meta);

  const out = opts.output || `${provider.name}-debug-${sessionId.slice(0, 8)}-${Date.now()}.zip`;

  // Preferred: the provider's native export of the real session (full wire data).
  if (agentSessionId && provider.exportSession) {
    const r = await provider.exportSession(agentSessionId, out);
    if (r.ok) {
      console.log(JSON.stringify({ ...r, agent_session_id: agentSessionId }));
      return;
    }
  }

  // Degraded: tar the broker session dir (meta, output.jsonl, logs, diffs).
  const tarOut = out.replace(/\.zip$/, '') + '.tar.gz';
  const r = await run('tar', ['-czf', tarOut, '-C', getSessionsDir(), sessionId], { timeout: 60000 });
  if (r.code !== 0) fail({ ok: false, error: 'export failed (no native export and tar fallback failed)' });
  console.log(JSON.stringify({ ok: true, bundle: path.resolve(tarOut), via: 'broker-bundle' }));
}

// ------------------------------------------------------------------
// prune — reclaim old session directories (dry-run unless --yes)
// ------------------------------------------------------------------

async function cmdPrune(opts) {
  let olderThanMs;
  try {
    olderThanMs = parseAge(opts.older_than || '30d');
  } catch (e) {
    fail(e.message);
  }
  const report = await pruneSessions({ olderThanMs, execute: flag(opts, 'yes') });
  if (report.dry_run && report.candidates.length > 0) {
    report.hint = 'dry-run only — re-run with --yes to delete';
  }
  console.log(JSON.stringify(report, null, 2));
}

// ------------------------------------------------------------------
// Register all commands
// ------------------------------------------------------------------

register('dispatch', cmdDispatch);
register('supervise', cmdSupervise);
register('doctor', cmdDoctor);
register('prune', cmdPrune);
register('review-gate', cmdReviewGate);
register('export-debug', cmdExportDebug);
register('status', cmdStatus);
register('result', cmdResult);
register('cancel', cmdCancel);
register('diff-capture', cmdDiffCapture);
register('branch-diff', cmdBranchDiff);
register('working-diff', cmdWorkingDiff);
register('latest-session', cmdLatestSession);
register('watch', cmdWatch);
register('report', cmdReport);
register('telemetry', cmdTelemetry);
register('checkpoint', cmdCheckpoint);
register('warnings', cmdWarnings);
register('batch', cmdBatch);
register('next', cmdNext);
register('monitor', cmdMonitor);
register('check-update', cmdCheckUpdate);
