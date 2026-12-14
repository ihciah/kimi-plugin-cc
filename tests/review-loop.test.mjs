// Adversarial review contract, --continue-session, and the review-loop command.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeTempDir, cleanupTempDir } from './helpers.mjs';
import { validateReviewOutput } from '../plugins/kimi/scripts/lib/validate-review.mjs';
import { loadRolePrompt } from '../plugins/kimi/scripts/lib/roles.mjs';
import { resolveEffort as resolveEffortFor } from '../plugins/kimi/scripts/lib/effort.mjs';
import { kimiProvider } from '../plugins/kimi/scripts/lib/providers/kimi.mjs';

const resolveEffort = (o) => resolveEffortFor({ ...o, provider: kimiProvider });

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const BROKER = path.join(ROOT, 'plugins/kimi/scripts/broker.mjs');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

const finding = (extra = {}) => ({ severity: 'warning', file: 'a.js', line: 3, message: 'm', ...extra });

// ------------------------------------------------------------------
// Review contract
// ------------------------------------------------------------------

test('critical/warning review findings must carry a scenario; info need not', () => {
  let v = validateReviewOutput(JSON.stringify({ summary: 's', findings: [finding()] }));
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('scenario is required for warning')));

  v = validateReviewOutput(JSON.stringify({ summary: 's', findings: [finding({ severity: 'critical', scenario: '  ' })] }));
  assert.equal(v.ok, false);

  v = validateReviewOutput(JSON.stringify({ summary: 's', findings: [finding({ severity: 'info' })] }));
  assert.equal(v.ok, true, v.errors.join('; '));

  v = validateReviewOutput(JSON.stringify({ summary: 'clean', findings: [] }));
  assert.equal(v.ok, true, 'an empty findings list is a valid review');
});

test('verification entries are validated (follow-up rounds)', () => {
  const ok = validateReviewOutput(JSON.stringify({
    summary: 's', findings: [],
    verification: [
      { id: 'R1-N1', status: 'fixed', note: 'guard added' },
      { id: 'R1-N2', status: 'rebuttal_rejected', note: 'new evidence' },
    ],
  }));
  assert.equal(ok.ok, true, ok.errors.join('; '));

  const bad = validateReviewOutput(JSON.stringify({
    summary: 's', findings: [], verification: [{ status: 'maybe' }],
  }));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('verification[0].id')));
  assert.ok(bad.errors.some((e) => e.includes('verification[0].status')));

  assert.equal(validateReviewOutput(JSON.stringify({ summary: 's', findings: [], verification: {} })).ok, false);
});

test('the challenge contract is unaffected by the review scenario rule', () => {
  const v = validateReviewOutput(JSON.stringify({
    summary: 's', findings: [{ severity: 'critical', topic: 'retries', message: 'm', alternative: 'a' }],
  }), 'challenge');
  assert.equal(v.ok, true, v.errors.join('; '));
});

test('the review prompt is an adversarial, scenario-backed bug hunt', () => {
  const p = read('plugins/kimi/prompts/review.md');
  assert.match(p, /adversarial/i);
  assert.match(p, /Assume the change under review contains defects/);
  assert.match(p, /scenario/);
  assert.match(p, /Do NOT report/);
  assert.match(p, /empty `findings` array is a correct/);
  assert.match(p, /rebuttal_rejected/);
});

test('the explore role defers the output format to the task (no file/line vs topic conflict)', async () => {
  const role = await loadRolePrompt('explore', { workDir: '/r' });
  assert.match(role, /[Rr]ead-only/);
  assert.match(role, /Output format comes from the task/);
  assert.doesNotMatch(role, /objects with `severity` \(info\/warning\/critical\), `file`, `line`/);
});

test('review and challenge think hard by default (K3 has no xhigh)', () => {
  assert.equal(resolveEffort({ mode: 'review' }).effort, 'high');
  assert.equal(resolveEffort({ mode: 'challenge' }).effort, 'high');
  assert.equal(resolveEffort({ mode: 'explore' }).effort, 'low');
});

// ------------------------------------------------------------------
// dispatch --continue-session
// ------------------------------------------------------------------

function fakeKimi(dir, argvLog) {
  const p = path.join(dir, 'kimi');
  fs.writeFileSync(p, `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "kimi-code 0.30.0"; exit 0; fi
printf '%s\\n' "$@" > '${argvLog}'
echo '{"role":"assistant","content":"{\\"summary\\":\\"clean\\",\\"findings\\":[]}"}'
echo '{"role":"meta","type":"session.resume_hint","session_id":"session_round1"}'
`);
  fs.chmodSync(p, 0o755);
  return p;
}

function broker(args, { cwd, env, input }) {
  const r = spawnSync(process.execPath, [BROKER, ...args], { cwd, env, input, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout, err: r.stderr, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() };
}

test('dispatch --continue-session resumes the previous round\'s Kimi session', (t) => {
  const repo = makeTempDir();
  const other = makeTempDir();
  const data = makeTempDir();
  const bin = makeTempDir();
  t.after(() => [repo, other, data, bin].forEach(cleanupTempDir));
  for (const d of [repo, other]) {
    execFileSync('git', ['init', '-q'], { cwd: d });
  }
  const argvLog = path.join(bin, 'argv.txt');
  const env = { ...process.env, KIMI_PLUGIN_DATA: data, KIMI_CLI_BIN: fakeKimi(bin, argvLog), KIMI_NOTIFY_CMD: 'true' };
  const review = ['dispatch', '--prompt-file', '-', '--role', 'explore', '--mode', 'review'];

  const r1 = broker(review, { cwd: repo, env, input: 'round 1' });
  assert.equal(r1.code, 0, r1.out + r1.err);
  assert.ok(!fs.readFileSync(argvLog, 'utf-8').includes('--session'), 'round 1 starts fresh');

  const r2 = broker([...review, '--continue-session', r1.json.sessionId], { cwd: repo, env, input: 'round 2' });
  assert.equal(r2.code, 0, r2.out + r2.err);
  const argv2 = fs.readFileSync(argvLog, 'utf-8').split('\n');
  assert.equal(argv2[argv2.indexOf('--session') + 1], 'session_round1');
  const meta2 = JSON.parse(fs.readFileSync(path.join(data, 'sessions', r2.json.sessionId, 'meta.json'), 'utf-8'));
  assert.equal(meta2.continued_from, r1.json.sessionId);
  assert.equal(meta2.continued_agent_session, true);
  assert.equal(meta2.auto_commit_policy, 'off', 'the read-only role never auto-commits by default');

  // A session from another repo is never continued.
  const r3 = broker([...review, '--continue-session', r1.json.sessionId], { cwd: other, env, input: 'x' });
  assert.equal(r3.code, 0, r3.out + r3.err);
  assert.ok(!fs.readFileSync(argvLog, 'utf-8').includes('--session'), 'cross-repo continue must start fresh');
});

test('--continue-session is rejected with --resume/--fresh and for batch', (t) => {
  const data = makeTempDir();
  t.after(() => cleanupTempDir(data));
  const env = { ...process.env, KIMI_PLUGIN_DATA: data };
  let r = broker(['dispatch', '--prompt', 'x', '--continue-session', 'abc', '--resume'], { env });
  assert.equal(r.code, 1);
  assert.match(r.out, /cannot be combined/);
  r = broker(['dispatch', '--prompt', 'x', '--continue-session'], { env });
  assert.equal(r.code, 1);
  assert.match(r.out, /needs a session id/);
  r = broker(['batch', 'tasks/*.md', '--continue-session', 'abc'], { env });
  assert.equal(r.code, 1);
  assert.match(r.err, /Unknown flag --continue-session/);
});

// ------------------------------------------------------------------
// /kimi:review-loop command
// ------------------------------------------------------------------

test('/kimi:review-loop drives review → fix → verify with a ledger and hard stops', () => {
  const doc = read('plugins/kimi/commands/review-loop.md');
  assert.match(doc, /^name: kimi:review-loop$/m);
  assert.match(doc, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/broker\.mjs/);
  assert.match(doc, /--prompt-file -/);
  assert.match(doc, /--role explore --mode review/);
  assert.match(doc, /--continue-session/);
  assert.match(doc, /ledger\.md/);
  assert.match(doc, /git ls-files --others --exclude-standard/, 'untracked files must be part of the review');
  for (const s of ['fixed', 'not_fixed', 'rebuttal_accepted', 'rebuttal_rejected', 'disputed']) assert.match(doc, new RegExp(s));
  assert.match(doc, /--max-rounds 3/);
  assert.match(doc, /fixed, unverified/);
  assert.match(doc, /Never rebut the same item a third time/);
  assert.doesNotMatch(doc, /--background\]/, 'the loop runs in the foreground');
});
