import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { invokeAgent, AGENT_PID_FILE } from './agent.mjs';
import { getWorkingDiff, fetchAndCompare } from './git.mjs';
import { git } from './exec.mjs';
import { flag } from './flags.mjs';
import { getSessionDir, getSessionsDir } from './paths.mjs';
import { initSessionDir, writeMeta, readMeta, updateMeta, safeUpdateMeta } from './state.mjs';
import { spawnSupervisor } from './job-control.mjs';
import { listCheckpoints, restoreCheckpoint } from './checkpoint.mjs';
import { findRepoRoot, readRepoSession, writeRepoSession, ensureKimiExcluded } from './workspace.mjs';
import { preflight } from './preflight.mjs';
import { discoverContext } from './context.mjs';
import { attachTelemetry } from './telemetry.mjs';
import { updateTaskStatus } from './orchestrate.mjs';
import { codexReview, buildPlanReviewPrompt, buildDiffReviewPrompt } from './codex-bridge.mjs';
import { commitWork, snapshotDirtyPaths } from './commit.mjs';
import { warn } from './warn.mjs';
import { discoverLibraryDocs } from './docs.mjs';
import { extractResearchTopics, researchTopics, deepResearch, parseExternalDocs, crawlDocs } from './research.mjs';
import { extractApiReferences, validateApiReferences } from './validate-api.mjs';
import { searchPatterns } from './patterns.mjs';
import { captureBaseline, checkForChanges } from './monitor.mjs';
import { validateWithRetry } from './validate-review.mjs';
import { notifyCompletion } from './notify.mjs';
import { resolveEffort } from './effort.mjs';
import { getProvider, providerOf, agentSessionIdOf, assertModelSelectable } from './providers/index.mjs';
import { loadRolePrompt, composePrompt } from './roles.mjs';

/**
 * The dispatch pipeline, in two halves:
 *
 *   runDispatch  — gates + prompt assembly (resume, origin divergence,
 *                  preflight, plan review, context/docs/research enrichment,
 *                  role prompt). Runs in the broker process.
 *   runCrank     — the crank itself plus every post-run step (schema
 *                  validation + retry, timeout handling, API validation,
 *                  diff review, terminal status, auto-commit, task status,
 *                  external-doc monitoring, telemetry, notification).
 *
 * Foreground dispatch calls runCrank inline; background dispatch persists the
 * crank context in meta and the detached supervisor (`broker supervise`)
 * calls the SAME runCrank — so both modes behave identically.
 */

// Env var that controls each watchdog — surfaced in meta so status
// tells the operator which knob to turn, not just "timed out".
const TIMEOUT_TUNING = {
  idle: 'KIMI_IDLE_TIMEOUT_MS',
  'wall-clock': 'KIMI_DISPATCH_TIMEOUT_MS',
  'max-cost': 'KIMI_MAX_COST_USD',
};

const now = () => new Date().toISOString();

/**
 * Human-readable session title (commit subjects, reports): the task spec's
 * `title:` frontmatter, else the first meaningful line of the prompt.
 */
export async function sessionTitle(taskPath, prompt) {
  if (taskPath) {
    try {
      const spec = await readFile(taskPath, 'utf-8');
      const m = spec.match(/^title:\s*["']?(.+?)["']?\s*$/m);
      if (m) return m[1].trim();
    } catch { /* fall back to the prompt */ }
  }
  for (const raw of String(prompt || '').split('\n')) {
    const line = raw.replace(/^[#>*\-\s]+/, '').trim();
    if (line && line !== '---' && !/^(id|status|priority):/.test(line)) return line.slice(0, 120);
  }
  return '';
}

function resolveMaxCost(opts) {
  const raw = opts.max_cost !== undefined && opts.max_cost !== false && opts.max_cost !== true
    ? opts.max_cost
    : process.env.KIMI_MAX_COST_USD || 0;
  const v = Number(raw);
  if (Number.isNaN(v) || v < 0) {
    throw new Error(`Invalid --max-cost "${opts.max_cost}" — expected a positive USD number`);
  }
  return v;
}

function taskStatusSetter(taskPath, repoPath) {
  // Task-status auto-transition (T-17): the engine consumes status:
  // frontmatter (crank-next picks 'ready', deps wait on 'completed'), so the
  // broker writes it too. A status-write failure never breaks a dispatch.
  return async (status) => {
    if (!taskPath) return;
    try {
      await updateTaskStatus(taskPath, status);
    } catch (e) {
      await warn('task-status', e, 'info', repoPath);
    }
  };
}

/** Run an optional enrichment step; failures warn and contribute nothing. */
async function enrich(module, repoPath, fn) {
  try {
    return (await fn()) || '';
  } catch (e) {
    await warn(module, e, 'warning', repoPath);
    return '';
  }
}

/**
 * Library docs, web research, code patterns, deep research and crawled
 * external docs are independent network calls — run them concurrently, then
 * prepend in a fixed order (crawled docs first, project context last, right
 * above the task prompt).
 */
async function assemblePrompt({ prompt, repoPath, touchesPaths, taskSpec, o }) {
  const topics = taskSpec ? extractResearchTopics(taskSpec) : [];
  const snapshotDir = path.join(repoPath, '.kimi', 'state', 'monitors');
  const crawlCap = Number(process.env.KIMI_CTX_CAP_DOCS_BYTES || 8 * 1024);
  const externalDocs = [];

  const [context, docs, research, patterns, brief, crawled] = await Promise.all([
    !o.noContext && touchesPaths.length
      ? enrich('context', repoPath, () => discoverContext(touchesPaths, repoPath)) : '',
    !o.noDocs && touchesPaths.length
      ? enrich('docs', repoPath, () => discoverLibraryDocs(touchesPaths, repoPath, { provider: o.docsProvider })) : '',
    o.research && topics.length ? enrich('research', repoPath, () => researchTopics(topics)) : '',
    o.patterns && topics.length ? enrich('patterns', repoPath, () => searchPatterns(topics)) : '',
    o.deepResearch && topics.length ? enrich('research', repoPath, () => deepResearch(topics)) : '',
    // External docs: baseline every URL for change monitoring; lines with a
    // quoted instruction (https://site "find pages on X") are crawled and the
    // collected docs injected (capped).
    taskSpec ? enrich('monitor', repoPath, async () => {
      const blocks = [];
      for (const entry of parseExternalDocs(taskSpec)) {
        externalDocs.push(entry.url);
        await captureBaseline(entry.url, snapshotDir);
        if (!entry.instruction) continue;
        const c = await crawlDocs(entry.url, entry.instruction);
        if (!c || !c.content) continue;
        blocks.push(
          `=== CRAWLED DOCS: ${entry.url} — "${entry.instruction}" (read-only reference) ===\n\n` +
          `${c.content.slice(0, crawlCap)}${c.content.length > crawlCap ? '...' : ''}`,
        );
        for (const u of c.urls.slice(0, 5)) {
          externalDocs.push(u);
          await captureBaseline(u, snapshotDir);
        }
      }
      return blocks.reverse().join('\n');
    }) : '',
  ]);

  const finalPrompt = [crawled, brief, patterns, research, docs, context, prompt].filter(Boolean).join('\n');
  return { finalPrompt, externalDocs };
}

/**
 * Gates + prompt assembly, then the crank — inline (foreground) or handed to
 * a detached supervisor (background).
 *
 * @returns {Promise<object>} JSON-able result with an `exitCode` for the broker
 */
export async function runDispatch(opts) {
  const provider = getProvider(opts.provider);
  // Fail fast on an unsupported/missing CLI or an option it cannot honor
  // before any state is written.
  assertModelSelectable(provider, opts.model);
  await provider.assertSupported();
  await initSessionDir();
  const repoPath = await findRepoRoot();
  await ensureKimiExcluded(repoPath);

  const o = {
    role: opts.role || 'coder',
    maxCostUsd: resolveMaxCost(opts),
    background: flag(opts, 'background'),
    model: opts.model || '',
    sessionId: opts.session_id || crypto.randomUUID(),
    mode: opts.mode || 'crank',
    // Read-only roles never auto-commit unless asked to: if the model broke
    // the read-only contract, its writes must not land in history.
    autoCommitPolicy: opts.auto_commit || ((opts.role || 'coder') === 'explore' ? 'off' : 'on-clean'),
    forceDispatch: flag(opts, 'force_dispatch'),
    skipPreflight: flag(opts, 'skip_preflight'),
    noContext: flag(opts, 'no_context'),
    noDocs: flag(opts, 'no_docs'),
    docsProvider: opts.docs_provider,
    research: flag(opts, 'research'),
    deepResearch: flag(opts, 'deep_research'),
    patterns: flag(opts, 'patterns'),
    planReview: flag(opts, 'plan_review'),
    diffReview: flag(opts, 'diff_review'),
    forceCommit: flag(opts, 'force_commit'),
    resume: flag(opts, 'resume'),
    forceResume: flag(opts, 'force_resume'),
    tag: opts.tag || '',
  };
  // Per-mode effort defaults (T-20); explicit --effort always wins.
  const { effort, source: effortSource } = resolveEffort({
    explicit: opts.effort,
    mode: o.mode,
    off: opts.effort_default === 'off' || process.env.KIMI_EFFORT_DEFAULTS === 'off',
    provider,
  });
  const touchesPaths = typeof opts.touches_paths === 'string'
    ? opts.touches_paths.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const taskPath = opts.task_path ? path.resolve(opts.task_path) : null;
  const { sessionId } = o;
  const setTask = taskStatusSetter(taskPath, repoPath);

  // The user's own work in progress — never attributed to this session.
  let preDirty = await snapshotDirtyPaths(repoPath);
  const title = await sessionTitle(taskPath, opts.prompt);

  // Write the meta envelope BEFORE any awaitable that can throw, so the
  // catch handler always has a file to merge into.
  await writeMeta(sessionId, {
    session_id: sessionId,
    provider: provider.name,
    role: o.role,
    effort,
    effort_source: effortSource,
    task_path: taskPath || '',
    prompt: opts.prompt,
    model: o.model,
    started_at: now(),
    status: 'running',
    repo_path: repoPath,
    mode: o.mode,
    auto_commit_policy: o.autoCommitPolicy,
    tag: o.tag,
    touches_paths: touchesPaths,
    baseline_sha: '',
    pre_dirty_paths: preDirty,
    title,
  });

  /** Early stop before the crank: terminal meta + task status + result. */
  const stop = async (status, reason, exitCode, extra = {}, taskStatus = 'failed') => {
    await updateMeta(sessionId, { status, reason, finished_at: now(), ...(extra.meta || {}) });
    if (taskStatus) await setTask(taskStatus);
    const { meta: _m, ...rest } = extra;
    return { status, reason, session_id: sessionId, ...rest, exitCode };
  };

  try {
    // --resume: continue the latest session of this provider natively
    // (kimi --session / codex exec resume); the cancelled run's checkpoint
    // is re-applied first.
    let resumeSessionId = '';
    if (o.resume) {
      const latest = await readRepoSession(repoPath, provider.name);
      if (latest) {
        if (!o.forceResume) {
          const cp = (await listCheckpoints(repoPath)).find((c) => c.session_id === latest);
          if (cp) {
            const restored = await restoreCheckpoint(latest, repoPath);
            if (!restored.ok) {
              return stop('blocked', 'checkpoint-conflict', 5, { resume_target: latest, error: restored.error });
            }
            // The checkpointed paths are the resumed session's work, not
            // the user's — make them attributable to this session.
            const cpPaths = new Set(cp.paths || cp.touches_paths || []);
            preDirty = preDirty.filter((p) => !cpPaths.has(p));
            await updateMeta(sessionId, { pre_dirty_paths: preDirty, resumed_checkpoint: latest });
          }
        }
        let agentSessionId = '';
        try {
          agentSessionId = agentSessionIdOf(await readMeta(latest));
        } catch { /* meta unreadable — treated as missing */ }
        if (!agentSessionId) {
          const error = `Latest session ${latest} has no recorded ${provider.displayName} session id. Start a fresh crank instead of --resume.`;
          return stop('failed', 'resume-unavailable', 1, { error, meta: { error } }, null);
        }
        resumeSessionId = agentSessionId;
      }
    }

    // --continue-session <broker id>: continue THAT run's native session
    // (e.g. the previous review-loop round) so the agent keeps what it
    // already read. Same repo and provider only; otherwise it runs fresh.
    if (opts.continue_session && opts.continue_session !== true) {
      const prevId = String(opts.continue_session);
      let prev = null;
      try {
        prev = await readMeta(prevId);
      } catch { /* unknown session */ }
      const prevProvider = providerOf(prev).name;
      if (prev && prev.repo_path === repoPath && prevProvider === provider.name && agentSessionIdOf(prev)) {
        resumeSessionId = agentSessionIdOf(prev);
      } else {
        const why = !prev ? 'unknown session'
          : prev.repo_path !== repoPath ? 'belongs to another repo'
            : prevProvider !== provider.name ? `was run by ${prevProvider}`
              : `no ${provider.displayName} session id recorded`;
        await warn('broker', `--continue-session ${prevId}: ${why} — starting a fresh ${provider.displayName} session`, 'info', repoPath);
      }
      await updateMeta(sessionId, { continued_from: prevId, continued_agent_session: !!resumeSessionId });
    }

    const head = await git(['rev-parse', 'HEAD'], repoPath);
    await updateMeta(sessionId, { baseline_sha: head.code === 0 ? head.stdout.trim() : '' });

    // Origin-state awareness: did origin move on the paths we will touch?
    if (!o.forceDispatch && touchesPaths.length > 0) {
      const origin = await fetchAndCompare(touchesPaths, repoPath);
      if (origin.diverged) {
        return stop('blocked', 'origin-diverged', 2, { conflicting_paths: origin.conflicting_paths });
      }
    }

    // The task spec is read ONCE and shared by every consumer below.
    let taskSpec = '';
    if (taskPath) {
      try {
        taskSpec = await readFile(taskPath, 'utf-8');
      } catch (e) {
        await warn('broker', e, 'warning', repoPath);
      }
    }

    if (!o.skipPreflight && taskPath) {
      const pf = await preflight(taskPath, repoPath);
      if (pf.status === 'already-done') {
        return stop('skipped', 'already-done', 0, { findings: pf.findings }, 'completed');
      }
      if (pf.status === 'buggy-evals') {
        return stop('blocked', 'buggy-evals', 3, { findings: pf.findings });
      }
    }

    // Plan review via Codex (optional) — before enrichment, so a paused plan
    // does not pay for docs/research network calls.
    if (o.planReview && taskSpec) {
      try {
        const review = await codexReview(buildPlanReviewPrompt(taskSpec, ''), {
          outputDir: path.join(repoPath, '.kimi', 'state'),
          taskId: sessionId,
          cwd: repoPath,
        });
        if (review.verdict === 'CONCERN' || review.verdict === 'DIFFERENT_APPROACH') {
          return stop('paused', 'plan-review', 4, { verdict: review.verdict, detail: review.reason, meta: { verdict: review.verdict } });
        }
      } catch (e) {
        await warn('codex', e, 'warning', repoPath);
      }
    }

    const { finalPrompt: enriched, externalDocs } = await assemblePrompt({
      prompt: opts.prompt, repoPath, touchesPaths, taskSpec, o,
    });

    // Role system prompt goes at the head of the composed prompt.
    const rolePrompt = await loadRolePrompt(o.role, { workDir: repoPath });
    const finalPrompt = composePrompt(rolePrompt, enriched);

    // All gates passed — the task is genuinely underway now.
    await setTask('in-progress');

    const ctx = {
      provider: provider.name,
      sessionId,
      repoPath,
      role: o.role,
      prompt: finalPrompt,
      model: o.model,
      effort,
      mode: o.mode,
      maxCostUsd: o.maxCostUsd,
      resumeSessionId,
      taskPath: taskPath || '',
      forceCommit: o.forceCommit,
      diffReview: o.diffReview,
      externalDocs,
      background: o.background,
    };

    // Persist the full crank context: the supervisor re-reads it from meta.
    await updateMeta(sessionId, ctxToMeta(ctx));

    if (o.background) {
      const result = await spawnSupervisor({ sessionId, repoPath, provider: provider.name });
      return { ...result, session_id: sessionId, exitCode: 0 };
    }
    return await runCrank(ctx);
  } catch (err) {
    try {
      await safeUpdateMeta(sessionId, { status: 'failed', error: err.message, finished_at: now() });
    } catch (innerErr) {
      await warn('broker', innerErr, 'error', repoPath);
    }
    throw err;
  }
}

function ctxToMeta(ctx) {
  return {
    prompt: ctx.prompt,
    resume_session_id: ctx.resumeSessionId,
    max_cost_usd: ctx.maxCostUsd,
    force_commit: ctx.forceCommit,
    diff_review: ctx.diffReview,
    external_docs: ctx.externalDocs,
    background: ctx.background,
  };
}

export function ctxFromMeta(meta) {
  return {
    provider: providerOf(meta).name,
    sessionId: meta.session_id,
    repoPath: meta.repo_path,
    role: meta.role || '',
    prompt: meta.prompt,
    model: meta.model || '',
    effort: meta.effort || '',
    mode: meta.mode || 'crank',
    maxCostUsd: meta.max_cost_usd ?? Number(process.env.KIMI_MAX_COST_USD || 0),
    resumeSessionId: meta.resume_session_id || '',
    taskPath: meta.task_path || '',
    forceCommit: !!meta.force_commit,
    diffReview: !!meta.diff_review,
    externalDocs: meta.external_docs || [],
    background: true,
  };
}

async function isCancelled(sessionId) {
  try {
    return (await readMeta(sessionId)).status === 'cancelled';
  } catch {
    return false;
  }
}

/**
 * Whether a crank must not write: read-only roles and planning. Providers
 * with a sandbox (Codex) enforce it; for the others it is the role's prompt
 * contract.
 */
export function isReadOnlyRun({ role, mode }) {
  return role === 'explore' || mode === 'plan';
}

/**
 * Run the crank and every post-run step. Shared by foreground dispatch and
 * the background supervisor.
 *
 * @param {object} ctx - see runDispatch / ctxFromMeta
 * @param {object} [hooks]
 * @param {Function} [hooks.spawnFn] - test injection for the agent spawn
 * @param {Function} [hooks.onSpawn] - receives each agent pid (background writes agent.pid)
 * @param {boolean} [hooks.notify] - desktop notification on completion
 */
export async function runCrank(ctx, hooks = {}) {
  const { sessionId, repoPath, mode } = ctx;
  const provider = getProvider(ctx.provider);
  const setTask = taskStatusSetter(ctx.taskPath, repoPath);
  const invoke = (prompt, resumeSessionId, appendFirst = false) => invokeAgent({
    provider,
    prompt,
    model: ctx.model,
    sessionId,
    cwd: repoPath,
    resumeSessionId,
    effort: ctx.effort,
    readOnly: isReadOnlyRun(ctx),
    maxCostUsd: ctx.maxCostUsd,
    spawnFn: hooks.spawnFn,
    onSpawn: hooks.onSpawn,
    // Record the native session id as soon as it is known — a cancelled or
    // killed crank stays resumable with --resume.
    onAgentSession: (id) => updateMeta(sessionId, { agent_session_id: id }),
    appendFirst,
  });

  try {
    let result = await invoke(ctx.prompt, ctx.resumeSessionId);
    if (result.agentSessionId) await updateMeta(sessionId, { agent_session_id: result.agentSessionId });

    // Structured review/challenge output is schema-validated: one correction
    // retry (same cost cap, transcript appended), then a flagged pass-through.
    if (!result.timedOut && (mode === 'review' || mode === 'challenge') && result.exitCode === 0) {
      let retryResult = null;
      const outcome = await validateWithRetry({
        mode,
        result,
        invokeRetry: async (note, resumeId) => {
          retryResult = await invoke(resumeId ? note : `${ctx.prompt}\n\n${note}`, resumeId, true);
          return retryResult;
        },
      });
      if (retryResult?.timedOut) {
        result = { ...retryResult, retries: (result.retries || 0) + (retryResult.retries || 0) };
      } else if (outcome.retried) {
        if (outcome.validation.ok) {
          if (outcome.result.agentSessionId) {
            await updateMeta(sessionId, { agent_session_id: outcome.result.agentSessionId });
          }
          await updateMeta(sessionId, { validation_retried: true });
          result = outcome.result;
        } else {
          await updateMeta(sessionId, { validation_failed: true, validation_errors: outcome.validation.errors });
          await warn('validate', `Review output failed schema validation after retry: ${outcome.validation.errors.join('; ')}`, 'warning', repoPath);
        }
      }
    }

    // Timeout / idle-watchdog / max-cost kill is terminal — fail fast with
    // exit code 6, leave work uncommitted so the supervisor can inspect.
    if (result.timedOut) {
      const kind = result.timeoutReason || 'wall-clock';
      const reason = result.timeoutReason === 'max-cost' ? 'max-cost' : 'timeout';
      await updateMeta(sessionId, {
        status: 'failed', reason, timeout_kind: kind, timed_out: true,
        exit_code: result.exitCode, committed: false, finished_at: now(),
        hint: `${kind} limit hit — raise ${TIMEOUT_TUNING[kind] || 'KIMI_DISPATCH_TIMEOUT_MS'} to allow longer cranks`,
      });
      await setTask('failed');
      await writeRepoSession(repoPath, sessionId, provider.name);
      return { ...result, status: 'failed', reason, committed: false, exitCode: 6 };
    }

    // Cancelled while running (cancel killed the agent and wrote 'cancelled'):
    // never overwrite that outcome or commit the interrupted work.
    if (await isCancelled(sessionId)) {
      return { ...result, status: 'cancelled', committed: false, exitCode: 1 };
    }

    const finalStatus = result.exitCode === 0 ? 'completed' : 'failed';
    const terminal = {
      status: finalStatus,
      exit_code: result.exitCode,
      finished_at: now(),
      // A non-zero exit carries the stderr tail so status shows a real
      // diagnostic instead of a bare "failed".
      ...(result.exitCode !== 0 && result.stderrTail ? { error: result.stderrTail } : {}),
    };

    const postDiff = await getWorkingDiff(repoPath);

    // Post-write API validation (Tavily)
    if (postDiff.trim() && !ctx.forceCommit) {
      try {
        const refs = extractApiReferences(postDiff);
        if (refs.length > 0) {
          const validation = await validateApiReferences(refs);
          if (!validation.valid) {
            await updateMeta(sessionId, { ...terminal, api_validation_concerns: validation.concerns, committed: false });
            await setTask('failed');
            await writeRepoSession(repoPath, sessionId, provider.name);
            return { ...result, status: 'paused', reason: 'api-validation', api_validation: validation.concerns, committed: false, exitCode: 4 };
          }
        }
      } catch (e) {
        await warn('validate-api', e, 'warning', repoPath);
      }
    }

    // Diff review via Codex (optional)
    if (ctx.diffReview && postDiff.trim()) {
      try {
        const review = await codexReview(buildDiffReviewPrompt(postDiff, sessionId), {
          outputDir: path.join(repoPath, '.kimi', 'state'), taskId: sessionId, cwd: repoPath,
        });
        if (review.verdict === 'REVISE' || review.verdict === 'REJECT') {
          await updateMeta(sessionId, { ...terminal, diff_review_verdict: review.verdict, committed: false });
          await setTask('failed');
          await writeRepoSession(repoPath, sessionId, provider.name);
          return { ...result, status: 'paused', reason: 'diff-review', diff_review: review.verdict, committed: false, exitCode: 4 };
        }
      } catch (e) {
        await warn('codex', e, 'warning', repoPath);
      }
    }

    // External doc monitoring: warn when docs changed under the crank.
    for (const url of ctx.externalDocs || []) {
      try {
        const check = await checkForChanges(url, path.join(repoPath, '.kimi', 'state', 'monitors'));
        if (check && check.changed) {
          await warn('monitor', `External docs changed during session: ${url}`, 'warning', repoPath);
        }
      } catch (e) {
        await warn('monitor', e, 'info', repoPath);
      }
    }

    await updateMeta(sessionId, terminal);
    await setTask(finalStatus);

    // Durably commit the agent's work per auto_commit_policy. Reaching here means
    // no review/validation gate fired, so the diff is clean to commit.
    try {
      const m = await readMeta(sessionId);
      const c = await commitWork(repoPath, sessionId, m, { exitCode: result.exitCode, retries: result.retries ?? 0 });
      await updateMeta(sessionId, {
        committed: c.committed, commit_sha: c.commit_sha, commit_reason: c.reason,
        ...(c.skipped_paths ? { commit_skipped_paths: c.skipped_paths } : {}),
      });
    } catch (e) {
      await warn('commit', e, 'warning', repoPath);
    }

    await writeRepoSession(repoPath, sessionId, provider.name);
    return { ...result, agent_exit_code: result.exitCode, status: finalStatus, exitCode: 0 };
  } catch (err) {
    try {
      await safeUpdateMeta(sessionId, { status: 'failed', error: err.message, finished_at: now() });
    } catch (innerErr) {
      await warn('broker', innerErr, 'error', repoPath);
    }
    throw err;
  } finally {
    try {
      await attachTelemetry(sessionId, getSessionsDir());
    } catch (e) {
      await warn('telemetry', e, 'warning', repoPath);
    }
    if (hooks.notify) {
      try {
        const done = await readMeta(sessionId);
        await notifyCompletion(`${provider.name} ${done.mode || 'crank'} ${done.status}`, `${sessionId.slice(0, 8)} — ${done.repo_path || ''}`);
      } catch { /* notify must never fail the crank */ }
    }
  }
}

/** agent.pid records the crank's own pid; the session's `pid` file is the supervisor's. */
function agentPidWriter(sessionId) {
  return (pid) => writeFile(path.join(getSessionDir(sessionId), AGENT_PID_FILE), String(pid));
}

/**
 * Body of the detached supervisor (`broker supervise --session-id <id>`):
 * rebuild the crank context from meta and run the shared pipeline.
 */
export async function superviseSession(sessionId) {
  const meta = await readMeta(sessionId);
  if (meta.status !== 'running') return { status: meta.status, skipped: true }; // cancelled before we started
  return runCrank(ctxFromMeta(meta), { onSpawn: agentPidWriter(sessionId), notify: true });
}

/**
 * Start a crank in THIS process without awaiting it: writes the meta
 * envelope, launches the shared runCrank pipeline and resolves as soon as
 * the agent is spawned. Kept as the in-process entry point (and test seam) for
 * background cranks; the broker's detached supervisor is built on the same
 * runCrank.
 *
 * @returns {Promise<{sessionId: string, status: 'started', pid: number|null, done: Promise<object>}>}
 */
export async function startBackground(opts) {
  const sessionId = opts.sessionId || crypto.randomUUID();
  const repoPath = opts.repoPath || await findRepoRoot();
  const provider = getProvider(opts.provider);
  await safeUpdateMeta(sessionId, {
    session_id: sessionId,
    provider: provider.name,
    role: opts.role || '',
    prompt: opts.prompt,
    model: opts.model || '',
    effort: opts.effort || '',
    started_at: now(),
    status: 'running',
    repo_path: repoPath,
    mode: opts.mode || 'crank',
    auto_commit_policy: opts.autoCommitPolicy || 'on-clean',
    tag: opts.tag || '',
    task_path: opts.taskPath || '',
    touches_paths: opts.touchesPaths || [],
    baseline_sha: opts.baselineSha || '',
  });
  await writeRepoSession(repoPath, sessionId, provider.name);

  const ctx = {
    ...ctxFromMeta(await readMeta(sessionId)),
    resumeSessionId: opts.resumeSessionId || '',
    maxCostUsd: Number(opts.maxCostUsd ?? process.env.KIMI_MAX_COST_USD ?? 0),
  };
  let spawned;
  const spawnedP = new Promise((r) => { spawned = r; });
  const writePid = agentPidWriter(sessionId);
  const done = runCrank(ctx, {
    spawnFn: opts.spawnFn,
    notify: !!opts.notify,
    onSpawn: async (pid) => {
      await writePid(pid);
      spawned(pid);
    },
  }).catch(async (e) => {
    await warn('job-control', e, 'error', repoPath);
    return { status: 'failed', error: e.message };
  }).finally(() => spawned(null));
  const pid = await spawnedP;
  return { sessionId, status: 'started', pid, done };
}
