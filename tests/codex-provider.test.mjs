// Codex provider: CLI surface, transcript adapter, and the full broker
// pipeline end to end against a scripted `codex` (tests/fixtures/fake-codex.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeTempDir, cleanupTempDir } from './helpers.mjs';
import {
  buildCodexArgs,
  detectCodexCli,
  normalizeEffort,
  parseCodexLine,
  unwrapShellCommand,
  codexProvider,
} from '../plugins/kimi/scripts/lib/providers/codex.mjs';
import { getProvider, providerOf, agentSessionIdOf, providerNames } from '../plugins/kimi/scripts/lib/providers/index.mjs';
import { resolveEffort } from '../plugins/kimi/scripts/lib/effort.mjs';
import { summarizeEvents } from '../plugins/kimi/scripts/lib/transcript.mjs';
import { invokeAgent } from '../plugins/kimi/scripts/lib/agent.mjs';
import { parseTelemetry } from '../plugins/kimi/scripts/lib/telemetry.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const BROKER = path.join(ROOT, 'plugins/kimi/scripts/broker.mjs');
const FAKE_CODEX = path.join(here, 'fixtures', 'fake-codex.mjs');

// ------------------------------------------------------------------
// CLI surface
// ------------------------------------------------------------------

test('buildCodexArgs: fresh runs read the prompt from stdin under the right sandbox', () => {
  const ro = buildCodexArgs({ readOnly: true });
  assert.deepEqual(ro.slice(0, 1), ['exec']);
  assert.equal(ro.at(-1), '-', 'prompt comes from stdin');
  assert.ok(ro.includes('--json'));
  assert.ok(ro.includes('sandbox_mode="read-only"'));
  assert.ok(ro.includes('approval_policy="never"'));
  assert.ok(!ro.includes('-m'), 'no model unless asked');

  const rw = buildCodexArgs({ model: 'gpt-5-codex', effort: 'high' });
  assert.ok(rw.includes('sandbox_mode="workspace-write"'));
  assert.deepEqual(rw.slice(rw.indexOf('-m'), rw.indexOf('-m') + 2), ['-m', 'gpt-5-codex']);
  assert.ok(rw.includes('model_reasoning_effort="high"'));
  assert.ok(!rw.some((a) => /dangerously|full-auto|yolo/.test(a)), 'never bypasses the sandbox');
});

test('buildCodexArgs: resume is native `exec resume <thread> -`', () => {
  const args = buildCodexArgs({ resumeSessionId: 'thread-9', readOnly: true });
  assert.deepEqual(args.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(args.slice(-2), ['thread-9', '-']);
  assert.ok(args.includes('sandbox_mode="read-only"'), 'config overrides apply on resume too');
});

test('codex effort levels are validated against Codex, not Kimi', () => {
  assert.equal(normalizeEffort('XHIGH'), 'xhigh');
  assert.equal(normalizeEffort('minimal'), 'minimal');
  assert.throws(() => normalizeEffort('max'), /Valid levels: none, minimal, low, medium, high, xhigh/);
});

test('codex reviews and challenges default to xhigh; an explicit --effort still wins', () => {
  for (const mode of ['review', 'challenge']) {
    assert.deepEqual(resolveEffort({ mode, provider: codexProvider }), { effort: 'xhigh', source: 'mode-default' }, mode);
    assert.deepEqual(resolveEffort({ mode, provider: getProvider('kimi') }), { effort: 'high', source: 'mode-default' }, `kimi ${mode} keeps high`);
    assert.deepEqual(resolveEffort({ mode, off: true, provider: codexProvider }), { effort: '', source: 'none' }, 'the off switch covers overrides');
  }
  assert.deepEqual(resolveEffort({ mode: 'crank', provider: codexProvider }), { effort: 'high', source: 'mode-default' });
  assert.deepEqual(resolveEffort({ mode: 'explore', provider: codexProvider }), { effort: 'low', source: 'mode-default' });
  assert.deepEqual(resolveEffort({ explicit: 'high', mode: 'review', provider: codexProvider }), { effort: 'high', source: 'explicit' });
});

function fakeExec(map) {
  return (bin, args, opts, cb) => {
    const r = map[args.join(' ')];
    if (!r) return cb(new Error('ENOENT'), '', '');
    return cb(r.err || null, r.stdout || '', r.stderr || '');
  };
}

test('detectCodexCli requires the exec --json / resume surface', async () => {
  const ok = await detectCodexCli({
    fresh: true,
    execFileImpl: fakeExec({ '--version': { stdout: 'codex-cli 0.171.0\n' }, 'exec --help': { stdout: '--json\nresume' } }),
  });
  assert.deepEqual([ok.ok, ok.generation, ok.version], [true, 'codex', '0.171.0']);

  const old = await detectCodexCli({
    fresh: true,
    execFileImpl: fakeExec({ '--version': { stdout: 'codex-cli 0.1.0\n' }, 'exec --help': { stdout: 'no such flags' } }),
  });
  assert.deepEqual([old.ok, old.generation], [false, 'unsupported']);

  const missing = await detectCodexCli({ fresh: true, execFileImpl: fakeExec({}) });
  assert.deepEqual([missing.ok, missing.generation], [false, 'missing']);
  await detectCodexCli({ fresh: true, execFileImpl: fakeExec({}) }); // leave the cache in a known state
});

test('the provider registry resolves names, legacy metas and scoped ids', () => {
  assert.ok(providerNames().includes('codex'));
  assert.equal(getProvider().name, 'kimi', 'kimi stays the default');
  assert.equal(getProvider('codex'), codexProvider);
  assert.throws(() => getProvider('gemini'), /Unknown provider "gemini"/);
  assert.equal(providerOf({}).name, 'kimi', 'sessions predating providers are Kimi');
  assert.equal(agentSessionIdOf({ kimi_session_id: 'session_old' }), 'session_old');
  assert.equal(agentSessionIdOf({ agent_session_id: 'thread-1', kimi_session_id: 'x' }), 'thread-1');
});

// ------------------------------------------------------------------
// Transcript adapter (real `codex exec --json` 0.171 output)
// ------------------------------------------------------------------

const REAL_EVENTS = [
  { type: 'thread.started', thread_id: '01a1f8d8-bf8b-7860-88f4-a7f75d2cb120' },
  { type: 'item.completed', item: { id: 'item_0', type: 'error', message: '`[features].multi_agent` is deprecated.' } },
  { type: 'turn.started' },
  { type: 'item.started', item: { id: 'item_2', type: 'command_execution', command: "/bin/zsh -lc 'cat a.txt'", aggregated_output: '', exit_code: null, status: 'in_progress' } },
  { type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: "/bin/zsh -lc 'cat a.txt'", aggregated_output: 'hi\n', exit_code: 0, status: 'completed' } },
  { type: 'item.completed', item: { id: 'item_3', type: 'file_change', changes: [{ path: '/r/b.txt', kind: 'add' }], status: 'completed' } },
  { type: 'item.completed', item: { id: 'item_4', type: 'agent_message', text: 'hi' } },
  { type: 'turn.completed', usage: { input_tokens: 40834, cached_input_tokens: 20224, output_tokens: 40, reasoning_output_tokens: 0 } },
];

test('parseCodexLine normalizes the real event stream', () => {
  const events = REAL_EVENTS.flatMap(parseCodexLine);
  const s = summarizeEvents(events);
  assert.equal(s.finalMessage, 'hi');
  assert.equal(s.agentSessionId, '01a1f8d8-bf8b-7860-88f4-a7f75d2cb120');
  assert.deepEqual(s.usage, { prompt_tokens: 40834, completion_tokens: 40, cached_tokens: 20224, records: 1 });
  assert.deepEqual(
    events.filter((e) => e.kind === 'tool'),
    [
      { kind: 'tool', category: 'shell', name: 'shell', command: 'cat a.txt' },
      { kind: 'tool', category: 'write', name: 'apply_patch', path: '/r/b.txt' },
    ],
  );
  assert.deepEqual(events.filter((e) => e.kind === 'busy' || e.kind === 'settled').map((e) => e.kind), ['busy', 'settled', 'settled']);
  assert.deepEqual(parseCodexLine({ type: 'turn.failed', error: { message: 'boom' } }), [{ kind: 'error', message: 'boom' }]);
  assert.deepEqual(parseCodexLine({ type: 'some.future.event' }), []);
});

test('unwrapShellCommand strips the login-shell wrapper Codex adds', () => {
  assert.equal(unwrapShellCommand("/bin/zsh -lc 'npm test'"), 'npm test');
  assert.equal(unwrapShellCommand('bash -lc "rg foo src"'), 'rg foo src');
  assert.equal(unwrapShellCommand("/bin/bash -c 'echo '\\''hi'\\'''"), "echo 'hi'");
  assert.equal(unwrapShellCommand('git status'), 'git status');
});

test('codex telemetry uses the exact usage Codex reports', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  const f = path.join(tmp, 'output.jsonl');
  fs.writeFileSync(f, REAL_EVENTS.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const telem = await parseTelemetry(f, codexProvider);
  assert.equal(telem.estimated, false);
  assert.equal(telem.prompt_tokens, 40834);
  assert.equal(telem.cached_tokens, 20224);
  assert.deepEqual(telem.tool_calls, { read: 1, write: 1, verify: 0 }, '`cat` is a read, the patch a write');
});

// ------------------------------------------------------------------
// Runner
// ------------------------------------------------------------------

function withEnv(t, vars) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('invokeAgent: the idle watchdog never fires while a Codex tool call is in flight', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  withEnv(t, { KIMI_PLUGIN_DATA: tmp, CODEX_CLI_BIN: FAKE_CODEX, FAKE_CODEX_LOG: path.join(tmp, 'log.jsonl') });
  const seen = [];
  const r = await invokeAgent({
    provider: codexProvider,
    prompt: 'SLEEP_BUSY 2500',
    sessionId: 'busy-1',
    cwd: tmp,
    idleTimeoutMs: 700,
    onAgentSession: (id) => seen.push(id),
  });
  assert.equal(r.timedOut, false, `quiet in-flight command must not be killed (${r.timeoutReason})`);
  assert.equal(r.exitCode, 0);
  assert.equal(r.finalMessage, 'done');
  assert.equal(r.agentSessionId, 'thread-fresh-1');
  assert.deepEqual(seen, ['thread-fresh-1'], 'the thread id is reported live, from the first event');
  const run = JSON.parse(fs.readFileSync(path.join(tmp, 'log.jsonl'), 'utf-8').trim());
  assert.equal(run.stdin, 'SLEEP_BUSY 2500', 'prompt on stdin, no session marker for Codex');
});

test('invokeAgent: a failed Codex turn is a plain failure (no retries)', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  withEnv(t, { KIMI_PLUGIN_DATA: tmp, CODEX_CLI_BIN: FAKE_CODEX });
  const r = await invokeAgent({ provider: codexProvider, prompt: 'FAIL_TURN', sessionId: 'fail-1', cwd: tmp });
  assert.equal(r.exitCode, 1);
  assert.equal(r.retries, 0);
  assert.match(r.stderrTail, /turn failed/);
});

// ------------------------------------------------------------------
// Broker end to end (`--provider codex`)
// ------------------------------------------------------------------

function broker(args, { cwd, env, input }) {
  const r = spawnSync(process.execPath, [BROKER, ...args], { cwd, env, input, encoding: 'utf-8' });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch { /* not JSON */ }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}

function setup(t) {
  const repo = makeTempDir();
  const data = makeTempDir();
  t.after(() => [repo, data].forEach(cleanupTempDir));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  const log = path.join(data, 'codex-runs.jsonl');
  const env = {
    ...process.env,
    KIMI_PLUGIN_DATA: data,
    CODEX_CLI_BIN: FAKE_CODEX,
    FAKE_CODEX_LOG: log,
    KIMI_NOTIFY_CMD: 'true',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  const runs = () => fs.readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
  return { repo, data, env, runs };
}

test('codex review: read-only sandbox, validated JSON, provider-scoped session', (t) => {
  const { repo, data, env, runs } = setup(t);
  const review = JSON.stringify({ summary: 'clean', findings: [] });
  const r = broker(['--provider', 'codex', 'dispatch', '--prompt-file', '-', '--role', 'explore', '--mode', 'review'],
    { cwd: repo, env: { ...env, FAKE_CODEX_ANSWER: review }, input: 'review this diff' });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.finalMessage, review);
  assert.equal(r.json.agentSessionId, 'thread-fresh-1');

  const [run] = runs();
  assert.ok(run.argv.includes('sandbox_mode="read-only"'), 'reviews are sandbox-enforced read-only');
  assert.ok(run.argv.includes('model_reasoning_effort="xhigh"'), 'review mode defaults to xhigh effort');
  assert.match(run.stdin, /# Explore Agent/, 'role prompt composed at the head');
  assert.match(run.stdin, /review this diff/);
  assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(repo));

  const meta = JSON.parse(fs.readFileSync(path.join(data, 'sessions', r.json.sessionId, 'meta.json'), 'utf-8'));
  assert.equal(meta.provider, 'codex');
  assert.equal(meta.agent_session_id, 'thread-fresh-1');
  assert.equal(meta.effort, 'xhigh');
  assert.equal(meta.effort_source, 'mode-default');
  assert.equal(meta.status, 'completed');
  assert.equal(meta.telemetry.estimated, false, 'codex reports exact usage');

  // Latest-session pointers are per provider.
  assert.equal(broker(['--provider', 'codex', 'latest-session'], { cwd: repo, env }).json.session_id, r.json.sessionId);
  assert.equal(broker(['latest-session'], { cwd: repo, env }).json.session_id, null, 'kimi has no session here');

  const res = broker(['--provider', 'codex', 'result'], { cwd: repo, env });
  assert.equal(res.out.trim(), review);
  assert.match(res.err, /reopen this run in Codex: .* resume thread-fresh-1/);

  const st = broker(['status', '--session-id', r.json.sessionId], { cwd: repo, env });
  assert.match(st.json.handoff, /resume thread-fresh-1$/);
  assert.equal(broker(['status'], { cwd: repo, env }).json.sessions.length, 0, 'kimi list view excludes codex sessions');
  assert.equal(broker(['--provider', 'codex', 'status'], { cwd: repo, env }).json.sessions.length, 1);
});

test('codex review-loop rounds continue the same Codex thread', (t) => {
  const { repo, env, runs } = setup(t);
  const review = JSON.stringify({ summary: 'clean', findings: [] });
  const e = { ...env, FAKE_CODEX_ANSWER: review };
  const base = ['--provider', 'codex', 'dispatch', '--prompt-file', '-', '--role', 'explore', '--mode', 'review'];
  const r1 = broker(base, { cwd: repo, env: e, input: 'round 1' });
  assert.equal(r1.code, 0, r1.out + r1.err);
  const r2 = broker([...base, '--continue-session', r1.json.sessionId], { cwd: repo, env: e, input: 'round 2' });
  assert.equal(r2.code, 0, r2.out + r2.err);
  const second = runs()[1].argv;
  assert.deepEqual(second.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(second.slice(-2), ['thread-fresh-1', '-']);

  // A Kimi session is never continued by Codex (and vice versa).
  const kimiMetaDir = path.join(env.KIMI_PLUGIN_DATA, 'sessions', 'kimi-prev');
  fs.mkdirSync(kimiMetaDir, { recursive: true });
  fs.writeFileSync(path.join(kimiMetaDir, 'meta.json'), JSON.stringify({ session_id: 'kimi-prev', repo_path: fs.realpathSync(repo), agent_session_id: 'session_k', started_at: new Date().toISOString() }));
  const r3 = broker([...base, '--continue-session', 'kimi-prev'], { cwd: repo, env: e, input: 'round 3' });
  assert.equal(r3.code, 0, r3.out + r3.err);
  assert.equal(runs()[2].argv[1], '--json', 'cross-provider continue starts a fresh thread');
});

test('codex crank: workspace-write sandbox, auto-commit attributed to Codex', (t) => {
  const { repo, env, runs } = setup(t);
  const r = broker(['--provider', 'codex', 'dispatch', '--prompt', 'Create hello-from-codex.txt', '--role', 'coder', '--mode', 'crank'],
    { cwd: repo, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(runs()[0].argv.includes('sandbox_mode="workspace-write"'));
  assert.equal(fs.readFileSync(path.join(repo, 'hello-from-codex.txt'), 'utf-8'), 'Hello from Codex headless mode!');
  const log = execFileSync('git', ['log', '-1', '--format=%s%n%b'], { cwd: repo, encoding: 'utf-8' });
  assert.match(log, /^codex: Create hello-from-codex\.txt/);
  assert.match(log, /Codex session: thread-fresh-1/);
});

test('codex plan mode runs read-only even with the coder role', (t) => {
  const { repo, env, runs } = setup(t);
  const r = broker(['--provider', 'codex', 'dispatch', '--prompt', 'plan it', '--role', 'coder', '--mode', 'plan'], { cwd: repo, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(runs()[0].argv.includes('sandbox_mode="read-only"'));
});

test('codex --effort rejects Kimi-only levels before any state is written', (t) => {
  const { repo, env } = setup(t);
  const r = broker(['--provider', 'codex', 'dispatch', '--prompt', 'x', '--effort', 'max'], { cwd: repo, env });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /Invalid --effort "max"/);
});

test('codex doctor reports binary, auth and MCPs without spending quota', (t) => {
  const { repo, env, runs } = setup(t);
  const r = broker(['--provider', 'codex', 'doctor'], { cwd: repo, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.provider, 'codex');
  assert.equal(r.json.checks.binary.generation, 'codex');
  assert.equal(r.json.checks.auth.ok, true);
  assert.deepEqual(r.json.checks.mcp.names, ['docs']);
  assert.throws(runs, /ENOENT/, 'no model run happened');
});

// ------------------------------------------------------------------
// Review gate (`review-gate.mjs --provider codex`)
// ------------------------------------------------------------------

function runGate(args, payload, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'plugins/kimi/scripts/review-gate.mjs'), ...args], { env });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test('the codex review gate has its own toggle and blocks via Codex', async (t) => {
  const { data, env, runs } = setup(t);
  const transcript = path.join(data, 't.jsonl');
  fs.writeFileSync(transcript, '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"I hardcoded the key."}]}}\n');
  const e = { ...env, FAKE_CODEX_ANSWER: '{"block": true, "reason": "leaks secrets"}' };

  // Enabling Kimi's gate does not enable Codex's.
  fs.writeFileSync(path.join(data, 'review-gate.json'), JSON.stringify({ enabled: true }));
  let r = await runGate(['--provider', 'codex'], { transcript_path: transcript, session_id: 's1' }, e);
  assert.equal(r.stdout.trim(), '');

  fs.writeFileSync(path.join(data, 'review-gate-codex.json'), JSON.stringify({ enabled: true }));
  r = await runGate(['--provider', 'codex'], { transcript_path: transcript, session_id: 's1' }, e);
  assert.equal(r.code, 0);
  const decision = JSON.parse(r.stdout.trim());
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /^Codex review gate: leaks secrets/);
  const [run] = runs();
  assert.ok(run.argv.includes('sandbox_mode="read-only"'));
  assert.ok(run.argv.includes('model_reasoning_effort="low"'));
});
