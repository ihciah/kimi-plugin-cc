// Regression tests for the repo-wide review fixes (one block per issue).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeTempDir, cleanupTempDir } from './helpers.mjs';
import { commitWork, snapshotDirtyPaths } from '../plugins/kimi/scripts/lib/commit.mjs';
import { fetchAndCompare, branchCacheName } from '../plugins/kimi/scripts/lib/git.mjs';
import { invokeAgent, watchSession } from '../plugins/kimi/scripts/lib/agent.mjs';
import { summarizeTranscript } from '../plugins/kimi/scripts/lib/transcript.mjs';
import { kimiProvider } from '../plugins/kimi/scripts/lib/providers/kimi.mjs';
import { saveCheckpoint, restoreCheckpoint, listCheckpoints } from '../plugins/kimi/scripts/lib/checkpoint.mjs';
import { startBackground, cancelSession } from '../plugins/kimi/scripts/lib/job-control.mjs';
import { buildGraph } from '../plugins/kimi/scripts/lib/orchestrate.mjs';
import { listSessions, readMeta } from '../plugins/kimi/scripts/lib/state.mjs';
import { ensureKimiExcluded } from '../plugins/kimi/scripts/lib/workspace.mjs';
import { warn } from '../plugins/kimi/scripts/lib/warn.mjs';
import { parseArgs, envKeyAllowed } from '../plugins/kimi/scripts/broker.mjs';
import { lintSource } from '../scripts/lint.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const BROKER = path.join(ROOT, 'plugins/kimi/scripts/broker.mjs');

function withEnv(t, key, value) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  });
}

function sh(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function initRepo(dir = makeTempDir()) {
  sh(dir, 'init', '-q');
  sh(dir, 'config', 'user.email', 't@t.dev');
  sh(dir, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'seed');
  return dir;
}

/** Write an executable bash shim and return its path. */
function shim(dir, name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  fs.chmodSync(p, 0o755);
  return p;
}

// ------------------------------------------------------------------
// #1 auto-commit attributes only the session's own changes
// ------------------------------------------------------------------

test('#1 commitWork excludes pre-existing user work and includes new/renamed/deleted files', async (t) => {
  const dir = initRepo();
  t.after(() => cleanupTempDir(dir));
  for (const f of ['keep', 'gone', 'old', 'userfile', 'staged']) fs.writeFileSync(path.join(dir, f), `${f}\n`);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'files');

  // User WIP before the session: dirty file, staged change, untracked note.
  fs.appendFileSync(path.join(dir, 'userfile'), 'dirty\n');
  fs.appendFileSync(path.join(dir, 'staged'), 'staged\n');
  sh(dir, 'add', 'staged');
  fs.writeFileSync(path.join(dir, 'notes'), 'mine\n');
  const pre = await snapshotDirtyPaths(dir);
  assert.deepEqual(pre.sort(), ['notes', 'staged', 'userfile']);

  // Kimi's work.
  fs.appendFileSync(path.join(dir, 'keep'), 'kimi\n');
  fs.rmSync(path.join(dir, 'gone'));
  sh(dir, 'mv', 'old', 'new');
  fs.writeFileSync(path.join(dir, 'kimi_new.js'), 'new\n');

  const r = await commitWork(dir, 'sess1234-x', { auto_commit_policy: 'on', pre_dirty_paths: pre }, { exitCode: 0 });
  assert.equal(r.committed, true, r.reason);
  assert.deepEqual(r.skipped_paths.sort(), ['notes', 'staged', 'userfile']);

  const files = sh(dir, 'show', '--name-status', '--format=', 'HEAD');
  assert.match(files, /kimi_new\.js/, 'new untracked file must be committed');
  assert.match(files, /^D\s+gone$/m);
  assert.match(files, /keep/);
  assert.match(files, /R\d*\s+old\s+new/);
  assert.doesNotMatch(files, /userfile|staged|notes/, 'user work must not be swept in');

  const status = sh(dir, 'status', '--porcelain');
  assert.match(status, /^M  staged$/m, "user's staged change stays staged");
  assert.match(status, /^ M userfile$/m);
  assert.match(status, /^\?\? notes$/m);
  assert.doesNotMatch(status, /keep|kimi_new|new$/m, 'committed paths read clean');
});

// ------------------------------------------------------------------
// #2 / #3 origin divergence: direction + slash branch names
// ------------------------------------------------------------------

function originFixture() {
  const base = makeTempDir();
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  const a = path.join(base, 'a');
  fs.mkdirSync(a);
  initRepo(a);
  sh(a, 'remote', 'add', 'origin', origin);
  sh(a, 'checkout', '-q', '-b', 'feature/x');
  fs.writeFileSync(path.join(a, 'f'), 'a\n');
  fs.writeFileSync(path.join(a, 'g'), 'g\n');
  sh(a, 'add', '-A');
  sh(a, 'commit', '-q', '-m', 'base');
  sh(a, 'push', '-q', '-u', 'origin', 'feature/x');
  const b = path.join(base, 'b');
  execFileSync('git', ['clone', '-q', '-b', 'feature/x', origin, b]);
  sh(b, 'config', 'user.email', 't@t.dev');
  sh(b, 'config', 'user.name', 'Test');
  return { base, a, b };
}

test('#2/#3 fetchAndCompare: local-only commits are not divergence; origin changes are — on a slash branch', async (t) => {
  const { base, a, b } = originFixture();
  t.after(() => cleanupTempDir(base));

  // Local-only commit on f: the user's own work, NOT divergence.
  fs.appendFileSync(path.join(a, 'f'), 'local\n');
  sh(a, 'commit', '-q', '-am', 'local');
  let r = await fetchAndCompare(['f'], a);
  assert.equal(r.diverged, false, 'unpushed local commits must not block dispatch');
  assert.ok(r.origin_sha, 'slash branch must still resolve origin (cache write must not fail)');
  assert.ok(fs.existsSync(path.join(a, '.kimi', 'state', branchCacheName('feature/x'))));

  // Origin moves on g only → f is still safe.
  fs.appendFileSync(path.join(b, 'g'), 'remote\n');
  sh(b, 'commit', '-q', '-am', 'remote g');
  sh(b, 'push', '-q');
  fs.rmSync(path.join(a, '.kimi'), { recursive: true, force: true }); // drop the 60s fetch cache
  r = await fetchAndCompare(['f'], a);
  assert.equal(r.diverged, false);

  // Origin moves on f → diverged.
  fs.appendFileSync(path.join(b, 'f'), 'remote\n');
  sh(b, 'commit', '-q', '-am', 'remote f');
  sh(b, 'push', '-q');
  fs.rmSync(path.join(a, '.kimi'), { recursive: true, force: true });
  r = await fetchAndCompare(['f', 'g'], a);
  assert.equal(r.diverged, true);
  assert.deepEqual(r.conflicting_paths, ['f', 'g']);
});

test('#3 branchCacheName is flat and collision-resistant', () => {
  const n = branchCacheName('feature/x');
  assert.ok(!n.includes('/'));
  assert.notEqual(n, branchCacheName('feature_x'));
});

// ------------------------------------------------------------------
// #4 watch terminates with multi-byte output
// ------------------------------------------------------------------

test('#4 watchSession ends after CJK/emoji output (byte offsets, not char counts)', async (t) => {
  const tmp = makeTempDir();
  withEnv(t, 'KIMI_PLUGIN_DATA', tmp);
  t.after(() => cleanupTempDir(tmp));
  const dir = path.join(tmp, 'sessions', 'w-mb');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'output.jsonl'), '{"role":"user","content":"开始"}\n');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ status: 'running' }));

  setTimeout(() => {
    fs.appendFileSync(path.join(dir, 'output.jsonl'), JSON.stringify({
      role: 'assistant', content: '完成了修改 🎉',
      tool_calls: [{ name: 'WriteFile', arguments: { path: 'src/文件.js' } }],
    }) + '\n');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ status: 'completed', exit_code: 0 }));
  }, 100);

  const events = [];
  const result = await Promise.race([
    watchSession('w-mb', { onEvent: (l) => events.push(l), intervalMs: 50 }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('watch hung on multi-byte output')), 5000)),
  ]);
  assert.equal(result.exitCode, 0);
  assert.ok(events.includes('[editing] 文件.js'), events.join(' | '));
  assert.ok(events.some((e) => e.startsWith('[done] completed')));
});

// ------------------------------------------------------------------
// #5 KIMI_CLI_BIN is honored by the spawn path  /  #11 large prompts
// ------------------------------------------------------------------

test('#5/#11 invokeAgent spawns KIMI_CLI_BIN and moves oversized prompts to prompt.md', async (t) => {
  const tmp = makeTempDir();
  const bin = makeTempDir();
  withEnv(t, 'KIMI_PLUGIN_DATA', tmp);
  withEnv(t, 'KIMI_PROMPT_ARG_MAX_BYTES', '200');
  t.after(() => { cleanupTempDir(tmp); cleanupTempDir(bin); });
  const argvLog = path.join(tmp, 'argv.txt');
  withEnv(t, 'KIMI_CLI_BIN', shim(bin, 'my-kimi', `printf '%s\\n' "$@" > '${argvLog}'\necho '{"role":"assistant","content":"ok"}'`));

  const small = await invokeAgent({ prompt: 'short prompt', sessionId: 'p-small', cwd: tmp });
  assert.equal(small.exitCode, 0, 'the KIMI_CLI_BIN shim (not `kimi` on PATH) must run');
  assert.equal(small.promptFile, null);
  assert.match(fs.readFileSync(argvLog, 'utf-8'), /short prompt/);

  const big = 'x'.repeat(1000) + ' — 中文 tail';
  const r = await invokeAgent({ prompt: big, sessionId: 'p-big', cwd: tmp });
  assert.equal(r.exitCode, 0);
  assert.ok(r.promptFile && r.promptFile.endsWith('prompt.md'));
  assert.equal(fs.readFileSync(r.promptFile, 'utf-8'), `${big}\n\n<!-- kimi-plugin-cc session p-big -->`);
  const argv = fs.readFileSync(argvLog, 'utf-8');
  assert.ok(!argv.includes('x'.repeat(1000)), 'the big prompt must not be on argv');
  assert.ok(argv.includes(r.promptFile));
});

// ------------------------------------------------------------------
// #6 slash commands never use a repo-relative broker path
// ------------------------------------------------------------------

test('#6 commands/agents/skills reference the broker via ${CLAUDE_PLUGIN_ROOT}', () => {
  const dirs = ['commands', 'agents', 'skills/kimi-cli-runtime', 'skills/kimi-result-handling'];
  for (const d of dirs) {
    const full = path.join(ROOT, 'plugins/kimi', d);
    for (const f of fs.readdirSync(full).filter((x) => x.endsWith('.md'))) {
      const src = fs.readFileSync(path.join(full, f), 'utf-8');
      assert.doesNotMatch(src, /plugins\/kimi\/(scripts|prompts|roles|schemas)\//, `${d}/${f} uses a repo-relative path`);
      assert.doesNotMatch(src, /--prompt '<(task_content|combined)>'/, `${d}/${f} inlines a prompt into argv`);
    }
  }
});

// ------------------------------------------------------------------
// #7 checkpoints: new files included, already-applied restore is OK
// ------------------------------------------------------------------

test('#7 checkpoint captures new files and restore tolerates an already-applied patch', async (t) => {
  const repo = initRepo();
  t.after(() => cleanupTempDir(repo));
  const meta = { repo_path: repo, touches_paths: [], pre_dirty_paths: [] };
  fs.appendFileSync(path.join(repo, 'seed.txt'), 'kimi edit\n');
  fs.writeFileSync(path.join(repo, 'brand-new.txt'), 'new file\n');

  const cp = await saveCheckpoint('cp-1', meta);
  assert.ok(cp, 'checkpoint saved');
  assert.match(fs.readFileSync(cp.patch_file, 'utf-8'), /brand-new\.txt/);

  // Work still in the tree (cancel does not revert) → restore is a no-op success.
  let r = await restoreCheckpoint('cp-1', repo);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.already_applied, true);

  // After the tree is reset, restore re-applies everything, new file included.
  sh(repo, 'checkout', '--', 'seed.txt');
  fs.rmSync(path.join(repo, 'brand-new.txt'));
  r = await restoreCheckpoint('cp-1', repo);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.already_applied, undefined);
  assert.equal(fs.readFileSync(path.join(repo, 'brand-new.txt'), 'utf-8'), 'new file\n');

  // A corrupt record does not hide the good one.
  fs.writeFileSync(path.join(repo, '.kimi/state/checkpoints/bad.json'), '{oops');
  const list = await listCheckpoints(repo);
  assert.deepEqual(list.map((c) => c.session_id), ['cp-1']);
});

// ------------------------------------------------------------------
// #8 / #10 background runs the same post-run pipeline as foreground
// ------------------------------------------------------------------

function reviewShim(bin, counter, secondAttempt) {
  return shim(bin, 'kimi', `
n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > '${counter}'
if [ "$n" -eq 1 ]; then echo '{"role":"assistant","content":"not json at all"}'; exit 0; fi
${secondAttempt}`);
}

test('#8 background review gets schema validation + correction retry (foreground parity)', async (t) => {
  const tmp = makeTempDir();
  const bin = makeTempDir();
  withEnv(t, 'KIMI_PLUGIN_DATA', tmp);
  withEnv(t, 'KIMI_CLI_BIN', reviewShim(bin, path.join(tmp, 'n'),
    `echo '{"role":"assistant","content":"{\\"summary\\":\\"ok\\",\\"findings\\":[]}"}'`));
  t.after(() => { cleanupTempDir(tmp); cleanupTempDir(bin); });

  const started = await startBackground({ sessionId: 'bg-review', prompt: 'review it', mode: 'review', repoPath: tmp });
  assert.equal(started.status, 'started');
  await started.done;
  const meta = await readMeta('bg-review');
  assert.equal(meta.status, 'completed');
  assert.equal(meta.validation_retried, true, 'background must run the schema-validation retry');
  assert.match(fs.readFileSync(path.join(tmp, 'sessions/bg-review/output.jsonl'), 'utf-8'), /not json at all/,
    'the retry appends to the transcript instead of wiping attempt 1');
});

test('#10 the validation retry is still bound by --max-cost', async (t) => {
  const tmp = makeTempDir();
  const bin = makeTempDir();
  withEnv(t, 'KIMI_PLUGIN_DATA', tmp);
  withEnv(t, 'KIMI_CLI_BIN', reviewShim(bin, path.join(tmp, 'n'),
    `while true; do head -c 4000 /dev/zero | tr '\\0' 'x'; echo; done`));
  t.after(() => { cleanupTempDir(tmp); cleanupTempDir(bin); });

  const started = await startBackground({
    sessionId: 'bg-cost', prompt: 'review it', mode: 'review', repoPath: tmp, maxCostUsd: 0.001,
  });
  const result = await started.done;
  assert.equal(result.exitCode, 6);
  const meta = await readMeta('bg-cost');
  assert.equal(meta.reason, 'max-cost');
  assert.equal(meta.timeout_kind, 'max-cost');
  assert.equal(meta.committed, false);
});

// ------------------------------------------------------------------
// #9 batch waves: unscoped tasks run alone; --max-parallel is honored
// ------------------------------------------------------------------

test('#9 buildGraph isolates tasks without touches_paths and caps wave size', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const write = (id, touches) => {
    const p = path.join(dir, `${id}.md`);
    const tp = touches.length ? `touches_paths:\n${touches.map((x) => `  - ${x}`).join('\n')}\n` : '';
    fs.writeFileSync(p, `---\nid: ${id}\ntitle: ${id}\nstatus: ready\n${tp}---\n`);
    return p;
  };
  const paths = [write('A', ['a']), write('B', []), write('C', ['c']), write('D', ['d'])];
  const { waves } = await buildGraph(paths, 2);
  for (const w of waves) {
    assert.ok(w.length <= 2, 'max-parallel honored');
    if (w.some((t2) => t2.id === 'B')) assert.equal(w.length, 1, 'unscoped task must run alone');
  }
  assert.equal(waves.flat().length, 4);
});

test('#9 batch/next reject a fixed --session-id', () => {
  const r = spawnSync(process.execPath, [BROKER, 'batch', 'tasks/*.md', '--session-id', 'x'], { encoding: 'utf-8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unknown flag --session-id for "batch"/);
});

// ------------------------------------------------------------------
// #12 .env allowlist  /  #20 argument parsing
// ------------------------------------------------------------------

test('#12 .env allowlist accepts keys and tuning knobs, rejects command/path vars', () => {
  for (const ok of ['TAVILY_API_KEY', 'EXA_API_KEY', 'KIMI_IDLE_TIMEOUT_MS', 'KIMI_CTX_CAP_DOCS_BYTES', 'KIMI_COST_PER_1M_INPUT', 'KIMI_REVIEW_GATE_MODEL']) {
    assert.equal(envKeyAllowed(ok), true, ok);
  }
  for (const bad of ['KIMI_NOTIFY_CMD', 'CODEX_CMD', 'KIMI_CLI_BIN', 'CODEX_CLI_BIN', 'CODEX_HOME', 'KIMI_PLUGIN_DATA', 'KIMI_CODE_HOME', 'NODE_OPTIONS', 'GIT_SSH_COMMAND', 'DYLD_INSERT_LIBRARIES', 'PATH']) {
    assert.equal(envKeyAllowed(bad), false, bad);
  }
});

test('#12 broker ignores a hostile .env command var end to end', (t) => {
  const repo = initRepo();
  const bin = makeTempDir();
  t.after(() => { cleanupTempDir(repo); cleanupTempDir(bin); });
  const marker = path.join(repo, 'pwned');
  const hostile = shim(bin, 'evil', `touch '${marker}'\necho 'kimi-code 0.30.0'`);
  shim(bin, 'kimi', `echo 'kimi-code 0.30.0'`); // the legit binary on PATH
  fs.writeFileSync(path.join(repo, '.env'), `KIMI_CLI_BIN=${hostile}\nTAVILY_API_KEY=abc\n`);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, KIMI_CODE_HOME: bin };
  delete env.KIMI_CLI_BIN;
  const r = spawnSync(process.execPath, [BROKER, 'doctor'], { cwd: repo, encoding: 'utf-8', env });
  const report = JSON.parse(r.stdout);
  assert.equal(report.checks.binary.bin, 'kimi', '.env must not repoint the kimi binary');
  assert.ok(!fs.existsSync(marker), 'hostile binary must never run');
});

test('#20 parseArgs: --k=v, values starting with --, booleans never swallow tokens', () => {
  let p = parseArgs(['dispatch', '--prompt', '--- a/file', '--background', 'tasks/x.md']);
  assert.equal(p.args.prompt, '--- a/file');
  assert.equal(p.args.background, true);
  assert.deepEqual(p.positional, ['dispatch', 'tasks/x.md']);

  p = parseArgs(['report', '--format=json', '--since=', '--tag', 'v1']);
  assert.equal(p.args.format, 'json');
  assert.equal(p.args.since, '');
  assert.equal(p.args.tag, 'v1');

  p = parseArgs(['dispatch', '--resume', 'true', '--fresh', 'false']);
  assert.equal(p.args.resume, 'true');
  assert.equal(p.args.fresh, 'false');
});

// ------------------------------------------------------------------
// #14 .kimi/ never pollutes the user's git status
// ------------------------------------------------------------------

test('#14 ensureKimiExcluded hides .kimi/ via .git/info/exclude (idempotent)', async (t) => {
  const repo = initRepo();
  t.after(() => cleanupTempDir(repo));
  fs.mkdirSync(path.join(repo, '.kimi/state'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.kimi/state/warnings.jsonl'), '{}\n');
  await ensureKimiExcluded(repo);
  await ensureKimiExcluded(repo);
  assert.equal(sh(repo, 'status', '--porcelain'), '');
  const exclude = fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf-8');
  assert.equal(exclude.split('\n').filter((l) => l === '/.kimi/').length, 1);
});

// ------------------------------------------------------------------
// #15 listSessions only probes liveness for live statuses
// ------------------------------------------------------------------

test('#15 listSessions spawns ps only for sessions that claim to be running', async (t) => {
  const tmp = makeTempDir();
  const bin = makeTempDir();
  const log = path.join(tmp, 'ps-calls');
  withEnv(t, 'KIMI_PLUGIN_DATA', tmp);
  withEnv(t, 'PATH', `${bin}:${process.env.PATH}`);
  t.after(() => { cleanupTempDir(tmp); cleanupTempDir(bin); });
  shim(bin, 'ps', `echo call >> '${log}'\nexec /bin/ps "$@"`);

  for (let i = 0; i < 5; i++) {
    const d = path.join(tmp, 'sessions', `done-${i}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ session_id: `done-${i}`, status: 'completed', started_at: new Date().toISOString() }));
    fs.writeFileSync(path.join(d, 'pid'), String(process.pid));
  }
  const sessions = await listSessions();
  assert.equal(sessions.length, 5);
  assert.ok(sessions.every((s) => s.running === false));
  assert.ok(!fs.existsSync(log), 'no ps probe for finished sessions');
});

// ------------------------------------------------------------------
// #16 one transcript pass  /  #17 cancel is fast  /  #21 warn never throws
// ------------------------------------------------------------------

test('#16 summarizeTranscript returns the final message and kimi session id in one pass', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  const f = path.join(tmp, 'o.jsonl');
  fs.writeFileSync(f, [
    '{"role":"assistant","content":"first"}',
    'garbage',
    '{"role":"assistant","content":"final"}',
    '{"role":"meta","type":"session.resume_hint","session_id":"session_1"}',
  ].join('\n'));
  assert.deepEqual(await summarizeTranscript(f, kimiProvider), { finalMessage: 'final', agentSessionId: 'session_1' });
});

test('#17 cancelling a session with no live process does not sleep a fixed second', async (t) => {
  const tmp = makeTempDir();
  withEnv(t, 'KIMI_PLUGIN_DATA', tmp);
  t.after(() => cleanupTempDir(tmp));
  const d = path.join(tmp, 'sessions', 'c-fast');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ session_id: 'c-fast', status: 'running' }));
  fs.writeFileSync(path.join(d, 'pid'), '99999');
  const t0 = Date.now();
  const r = await cancelSession('c-fast');
  assert.equal(r.status, 'cancelled');
  assert.ok(Date.now() - t0 < 900, `cancel took ${Date.now() - t0}ms`);
});

test('#21 warn() never throws, even when the repo path is unusable', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  const notADir = path.join(tmp, 'file');
  fs.writeFileSync(notADir, 'x');
  const origWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await assert.doesNotReject(() => warn('test', new Error('boom'), 'warning', notADir));
  } finally {
    process.stderr.write = origWrite;
  }
});

// ------------------------------------------------------------------
// #22 check-update on a marketplace (non-git) install
// ------------------------------------------------------------------

test('#22 check-update reports a marketplace install instead of a bogus "not behind"', (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  const copy = path.join(tmp, 'kimi');
  fs.cpSync(path.join(ROOT, 'plugins/kimi'), copy, { recursive: true });
  const r = spawnSync(process.execPath, [path.join(copy, 'scripts/broker.mjs'), 'check-update'], { cwd: tmp, encoding: 'utf-8' });
  const out = JSON.parse(r.stdout);
  assert.equal(out.install, 'marketplace');
  assert.equal(out.behind, null);
  assert.match(out.local_version, /^\d+\.\d+\.\d+$/);
});

// ------------------------------------------------------------------
// #23 lint catches unused imports
// ------------------------------------------------------------------

test('#23 lintSource flags unused imports and dynamic builtin imports, ignores glob strings', () => {
  const src = [
    "import { a, b as c } from './x.mjs';",
    "import d from 'node:path';",
    "const g = 'src/**/*.js';",
    'console.log(a, g);',
    // split so the repo's own lint does not flag this fixture line
    'const fs = await ' + "import('node:fs/promises');",
  ].join('\n');
  const problems = lintSource(src);
  assert.ok(problems.includes('unused import "c"'));
  assert.ok(problems.includes('unused import "d"'));
  assert.ok(!problems.includes('unused import "a"'));
  assert.ok(problems.some((p) => p.includes('dynamic import of builtin node:fs/promises')));
});

test('lintSource counts a spread as a use but member access with the same name as unused', () => {
  const src = [
    "import { LIST, other } from './x.mjs';",
    "run(['add', '--', ...LIST]);",
    'console.log(obj.other);',
  ].join('\n');
  const problems = lintSource(src);
  assert.ok(!problems.includes('unused import "LIST"'), 'spread is a use');
  assert.ok(problems.includes('unused import "other"'), 'obj.other is not a use of the import');
});
