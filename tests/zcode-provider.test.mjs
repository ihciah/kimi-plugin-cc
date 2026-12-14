// ZCode provider: CLI surface, transcript adapter, capability gating
// (no per-run model/effort), and the full broker pipeline end to end against
// a scripted `zcode` (tests/fixtures/fake-zcode.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeTempDir, cleanupTempDir } from './helpers.mjs';
import {
  buildZcodeArgs,
  detectZcodeCli,
  parseZcodeLine,
  zcodeProvider,
} from '../plugins/kimi/scripts/lib/providers/zcode.mjs';
import { getProvider, providerNames, assertModelSelectable } from '../plugins/kimi/scripts/lib/providers/index.mjs';
import { resolveEffort } from '../plugins/kimi/scripts/lib/effort.mjs';
import { summarizeEvents } from '../plugins/kimi/scripts/lib/transcript.mjs';
import { invokeAgent } from '../plugins/kimi/scripts/lib/agent.mjs';
import { parseTelemetry } from '../plugins/kimi/scripts/lib/telemetry.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const BROKER = path.join(ROOT, 'plugins/kimi/scripts/broker.mjs');
const FAKE_ZCODE = path.join(here, 'fixtures', 'fake-zcode.mjs');

// ------------------------------------------------------------------
// CLI surface
// ------------------------------------------------------------------

test('buildZcodeArgs: stream-json prompt run, plan mode for read-only, yolo for cranks', () => {
  const ro = buildZcodeArgs({ prompt: '-starts with a dash', readOnly: true });
  assert.equal(ro[0], '--prompt=-starts with a dash', 'the = form survives a prompt that starts with "-"');
  assert.deepEqual(ro.slice(ro.indexOf('--output-format'), ro.indexOf('--output-format') + 2), ['--output-format', 'stream-json']);
  assert.deepEqual(ro.slice(ro.indexOf('--mode'), ro.indexOf('--mode') + 2), ['--mode', 'plan']);
  assert.ok(ro.includes('--disallowed-tools=AskUserQuestion,ExitPlanMode'), 'unattended: no human-in-the-loop tools');
  assert.ok(!ro.includes('--resume'));

  const rw = buildZcodeArgs({ prompt: 'x', resumeSessionId: 'sess_9' });
  assert.deepEqual(rw.slice(rw.indexOf('--mode'), rw.indexOf('--mode') + 2), ['--mode', 'yolo']);
  assert.deepEqual(rw.slice(-2), ['--resume', 'sess_9']);
});

test('zcode has no per-run model or effort: rejected up front, never defaulted', () => {
  assert.equal(zcodeProvider.modelSelectable, false);
  assert.throws(() => assertModelSelectable(zcodeProvider, 'glm-5'), /ZCode cannot select a model per run/);
  assert.doesNotThrow(() => assertModelSelectable(zcodeProvider, ''));
  assert.doesNotThrow(() => assertModelSelectable(getProvider('codex'), 'gpt-5-codex'));

  assert.deepEqual(resolveEffort({ mode: 'review', provider: zcodeProvider }), { effort: '', source: 'none' }, 'no mode default');
  assert.throws(() => resolveEffort({ explicit: 'high', mode: 'crank', provider: zcodeProvider }), /no per-run reasoning-effort switch/);
  assert.deepEqual(resolveEffort({ mode: 'review', provider: getProvider('codex') }), { effort: 'xhigh', source: 'mode-default' }, 'others keep their defaults');

  assert.throws(() => zcodeProvider.buildInvocation({ prompt: 'x', effort: 'low' }), /not supported/);
  assert.deepEqual(zcodeProvider.buildInvocation({ prompt: 'x' }).stdin, null, 'prompt travels in argv');
});

function fakeExec(map) {
  return (bin, args, opts, cb) => {
    const r = map[args.join(' ')];
    if (!r) return cb(new Error('ENOENT'), '', '');
    return cb(r.err || null, r.stdout || '', r.stderr || '');
  };
}

test('detectZcodeCli reads the CLI version (not the bundle version) and requires the headless surface', async () => {
  const help = '-p, --prompt <text>\n--mode <mode>\n--resume <sessionId>';
  const ok = await detectZcodeCli({
    fresh: true,
    execFileImpl: fakeExec({ version: { stdout: '0.18.0\n' }, '--help': { stdout: help } }),
  });
  assert.deepEqual([ok.ok, ok.generation, ok.version, ok.belowFloor], [true, 'zcode', '0.18.0', false]);

  const older = await detectZcodeCli({
    fresh: true,
    execFileImpl: fakeExec({ version: { stdout: '0.12.3\n' }, '--help': { stdout: help } }),
  });
  assert.deepEqual([older.ok, older.belowFloor], [true, true]);

  const bare = await detectZcodeCli({
    fresh: true,
    execFileImpl: fakeExec({ version: { stdout: '0.1.0\n' }, '--help': { stdout: 'Usage: zcode' } }),
  });
  assert.deepEqual([bare.ok, bare.generation], [false, 'unsupported']);

  const missing = await detectZcodeCli({ fresh: true, execFileImpl: fakeExec({}) });
  assert.deepEqual([missing.ok, missing.generation], [false, 'missing']);
  await detectZcodeCli({ fresh: true, execFileImpl: fakeExec({}) }); // leave the cache in a known state
});

test('the registry knows zcode', () => {
  assert.deepEqual(providerNames(), ['kimi', 'codex', 'zcode']);
  assert.equal(getProvider('zcode'), zcodeProvider);
});

// ------------------------------------------------------------------
// Transcript adapter (shapes from real zcode 0.18.0 stream-json output)
// ------------------------------------------------------------------

const SID = 'sess_1cbcf46c-9bae-433a-88d4-7aff9609617e';
const line = (type, payload, sessionId = SID) => ({ eventId: 'e', payload, seq: 1, sessionId, timestamp: 1, traceId: 't', turnId: 'turn_1', type });
const USAGE = { source: 'provider', modelRequestCount: 4, inputTokens: 76403, outputTokens: 377, totalTokens: 76780, cacheReadTokens: 75520, cacheWriteTokens: 0, reasoningTokens: 99 };
const REAL_EVENTS = [
  line('session.titleUpdated', { previousTitle: '', source: 'first_input', title: 'Read a.txt…' }),
  line('turn.started', { turnNumber: 0, input: 'Read a.txt…' }),
  line('model.streaming', { kind: 'reasoning_delta', delta: 'Kimi', done: false }),
  line('model.streaming', { kind: 'tool_call', toolCallId: 'Read:0', toolName: 'Read', input: { file_path: '/r/a.txt' } }),
  line('tool.updated', { toolCallId: 'Read:0', toolName: 'Read', input: { file_path: '/r/a.txt' }, kind: 'scheduled' }),
  line('tool.updated', { toolCallId: 'Read:0', toolName: 'Read', startedAt: 1, kind: 'started' }),
  line('tool.updated', { toolCallId: 'Read:0', result: { success: true, content: '1\thello\n2\t' }, duration: 76, kind: 'result' }),
  line('tool.updated', { toolCallIds: ['Read:0'], successCount: 1, errorCount: 0, kind: 'batch' }),
  line('tool.updated', { toolCallId: 'Bash:1', toolName: 'Bash', input: { command: 'ls', description: 'List files' }, kind: 'scheduled' }),
  line('tool.updated', { toolCallId: 'Bash:1', toolName: 'Bash', startedAt: 2, kind: 'started' }),
  line('tool.updated', { toolCallId: 'Bash:1', result: { success: true, content: 'a.txt' }, duration: 3640, kind: 'result' }),
  line('tool.updated', { toolCallId: 'Write:2', toolName: 'Write', input: { file_path: '/r/b.txt', content: 'world\n' }, kind: 'scheduled' }),
  line('tool.updated', { toolCallId: 'Write:2', toolName: 'Write', startedAt: 3, kind: 'started' }),
  line('tool.updated', { toolCallId: 'Write:2', result: { success: true, content: 'File created' }, duration: 11, kind: 'result' }),
  line('checkpoint.created', { checkpointId: 'checkpoint_1', fileCount: 1 }),
  line('turn.completed', { response: 'from a subagent', usage: USAGE }, 'sess_subagent_agent_9d7e'),
  line('model.streaming', { kind: 'text_delta', delta: 'DONE', done: false }),
  line('turn.completed', { response: 'DONE', tokenCount: 76780, usage: USAGE, toolCallCount: 3, resultType: 'success' }),
  { type: 'result', sessionId: SID, traceId: 't', turnId: 'turn_1', response: 'DONE', usage: USAGE, eventCount: 154 },
];

test('parseZcodeLine normalizes the real event stream', () => {
  const events = REAL_EVENTS.flatMap(parseZcodeLine);
  const s = summarizeEvents(events);
  assert.equal(s.finalMessage, 'DONE');
  assert.equal(s.agentSessionId, SID);
  assert.deepEqual(s.usage, { prompt_tokens: 76403, completion_tokens: 377, cached_tokens: 75520, records: 1 }, 'subagent turns and the closing summary are not double-counted');
  assert.deepEqual(
    events.filter((e) => e.kind === 'tool'),
    [
      { kind: 'tool', category: 'read', name: 'Read', path: '/r/a.txt' },
      { kind: 'tool', category: 'shell', name: 'Bash', command: 'ls' },
      { kind: 'tool', category: 'write', name: 'Write', path: '/r/b.txt' },
    ],
  );
  assert.deepEqual(events.filter((e) => e.kind === 'busy' || e.kind === 'settled').map((e) => `${e.kind}:${e.id}`),
    ['busy:Read:0', 'settled:Read:0', 'busy:Bash:1', 'settled:Bash:1', 'busy:Write:2', 'settled:Write:2']);
  assert.deepEqual(parseZcodeLine(line('turn.failed', { error: { message: 'boom' } })), [{ kind: 'error', message: 'boom' }]);
  assert.deepEqual(parseZcodeLine(line('some.future.event', {})), []);
  assert.deepEqual(parseZcodeLine(line('turn.completed', { response: '' })), [], 'an empty response never replaces the answer');
});

test('zcode telemetry uses the exact usage ZCode reports', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  const f = path.join(tmp, 'output.jsonl');
  fs.writeFileSync(f, REAL_EVENTS.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const telem = await parseTelemetry(f, zcodeProvider);
  assert.equal(telem.estimated, false);
  assert.equal(telem.prompt_tokens, 76403);
  assert.equal(telem.cached_tokens, 75520);
  assert.deepEqual(telem.tool_calls, { read: 2, write: 1, verify: 0 }, 'Read and `ls` are reads, Write a write');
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

test('invokeAgent: the idle watchdog never fires while a ZCode tool call is in flight', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  withEnv(t, { KIMI_PLUGIN_DATA: tmp, ZCODE_CLI_BIN: FAKE_ZCODE, FAKE_ZCODE_LOG: path.join(tmp, 'log.jsonl') });
  const seen = [];
  const r = await invokeAgent({
    provider: zcodeProvider,
    prompt: 'SLEEP_BUSY 2500',
    sessionId: 'busy-1',
    cwd: tmp,
    idleTimeoutMs: 700,
    onAgentSession: (id) => seen.push(id),
  });
  assert.equal(r.timedOut, false, `quiet in-flight command must not be killed (${r.timeoutReason})`);
  assert.equal(r.exitCode, 0);
  assert.equal(r.finalMessage, 'done');
  assert.equal(r.agentSessionId, 'sess_fresh-1');
  assert.deepEqual(seen, ['sess_fresh-1'], 'the session id is reported live, from the first turn event');
  const run = JSON.parse(fs.readFileSync(path.join(tmp, 'log.jsonl'), 'utf-8').trim());
  assert.equal(run.prompt, 'SLEEP_BUSY 2500', 'prompt in argv, no session marker for ZCode');
});

test('invokeAgent: oversized ZCode prompts spill to prompt.md', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  withEnv(t, { KIMI_PLUGIN_DATA: tmp, ZCODE_CLI_BIN: FAKE_ZCODE, FAKE_ZCODE_LOG: path.join(tmp, 'log.jsonl'), KIMI_PROMPT_ARG_MAX_BYTES: '50' });
  const r = await invokeAgent({ provider: zcodeProvider, prompt: 'x'.repeat(200), sessionId: 'big-1', cwd: tmp });
  assert.equal(r.exitCode, 0);
  assert.ok(r.promptFile && fs.readFileSync(r.promptFile, 'utf-8') === 'x'.repeat(200));
  const run = JSON.parse(fs.readFileSync(path.join(tmp, 'log.jsonl'), 'utf-8').trim());
  assert.match(run.prompt, /Your complete instructions are in the file .*prompt\.md/);
});

test('invokeAgent: a failed ZCode turn is a plain failure (no retries)', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  withEnv(t, { KIMI_PLUGIN_DATA: tmp, ZCODE_CLI_BIN: FAKE_ZCODE });
  const r = await invokeAgent({ provider: zcodeProvider, prompt: 'FAIL_TURN', sessionId: 'fail-1', cwd: tmp });
  assert.equal(r.exitCode, 1);
  assert.equal(r.retries, 0);
  assert.match(r.stderrTail, /turn failed/);
});

// ------------------------------------------------------------------
// Broker end to end (`--provider zcode`)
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
  const home = makeTempDir();
  t.after(() => [repo, data, home].forEach(cleanupTempDir));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  const log = path.join(data, 'zcode-runs.jsonl');
  const env = {
    ...process.env,
    KIMI_PLUGIN_DATA: data,
    ZCODE_CLI_BIN: FAKE_ZCODE,
    ZCODE_STORAGE_DIR: home,
    FAKE_ZCODE_LOG: log,
    KIMI_NOTIFY_CMD: 'true',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  const runs = () => fs.readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
  return { repo, data, home, env, runs };
}

const argOf = (argv, flag) => argv[argv.indexOf(flag) + 1];

test('zcode review: plan mode, no effort, validated JSON, provider-scoped session', (t) => {
  const { repo, data, env, runs } = setup(t);
  const review = JSON.stringify({ summary: 'clean', findings: [] });
  const r = broker(['--provider', 'zcode', 'dispatch', '--prompt-file', '-', '--role', 'explore', '--mode', 'review'],
    { cwd: repo, env: { ...env, FAKE_ZCODE_ANSWER: review }, input: 'review this diff' });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.finalMessage, review);
  assert.equal(r.json.agentSessionId, 'sess_fresh-1');

  const [run] = runs();
  assert.equal(run.mode, 'plan', 'reviews run under ZCode plan-mode permissions');
  assert.match(run.prompt, /# Explore Agent/, 'role prompt composed at the head');
  assert.match(run.prompt, /review this diff/);
  assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(repo));

  const meta = JSON.parse(fs.readFileSync(path.join(data, 'sessions', r.json.sessionId, 'meta.json'), 'utf-8'));
  assert.equal(meta.provider, 'zcode');
  assert.equal(meta.agent_session_id, 'sess_fresh-1');
  assert.equal(meta.status, 'completed');
  assert.equal(meta.effort, '', 'no effort was claimed for a CLI that cannot apply it');
  assert.equal(meta.telemetry.estimated, false, 'zcode reports exact usage');

  assert.equal(broker(['--provider', 'zcode', 'latest-session'], { cwd: repo, env }).json.session_id, r.json.sessionId);
  assert.equal(broker(['--provider', 'codex', 'latest-session'], { cwd: repo, env }).json.session_id, null);
  const res = broker(['--provider', 'zcode', 'result'], { cwd: repo, env });
  assert.equal(res.out.trim(), review);
  assert.match(res.err, /reopen this run in ZCode: .* --resume sess_fresh-1/);
  assert.equal(broker(['--provider', 'zcode', 'status'], { cwd: repo, env }).json.sessions.length, 1);
  assert.equal(broker(['status'], { cwd: repo, env }).json.sessions.length, 0, 'kimi list view excludes zcode sessions');
});

test('zcode review-loop rounds continue the same ZCode session', (t) => {
  const { repo, env, runs } = setup(t);
  const e = { ...env, FAKE_ZCODE_ANSWER: JSON.stringify({ summary: 'clean', findings: [] }) };
  const base = ['--provider', 'zcode', 'dispatch', '--prompt-file', '-', '--role', 'explore', '--mode', 'review'];
  const r1 = broker(base, { cwd: repo, env: e, input: 'round 1' });
  assert.equal(r1.code, 0, r1.out + r1.err);
  const r2 = broker([...base, '--continue-session', r1.json.sessionId], { cwd: repo, env: e, input: 'round 2' });
  assert.equal(r2.code, 0, r2.out + r2.err);
  assert.equal(argOf(runs()[1].argv, '--resume'), 'sess_fresh-1');
  assert.equal(runs()[1].mode, 'plan', 'resumed rounds stay read-only');
});

test('zcode crank: yolo mode, auto-commit attributed to ZCode', (t) => {
  const { repo, env, runs } = setup(t);
  const r = broker(['--provider', 'zcode', 'dispatch', '--prompt', 'Create hello-from-zcode.txt', '--role', 'coder', '--mode', 'crank'],
    { cwd: repo, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(runs()[0].mode, 'yolo');
  assert.equal(fs.readFileSync(path.join(repo, 'hello-from-zcode.txt'), 'utf-8'), 'Hello from ZCode headless mode!');
  const log = execFileSync('git', ['log', '-1', '--format=%s%n%b'], { cwd: repo, encoding: 'utf-8' });
  assert.match(log, /^zcode: Create hello-from-zcode\.txt/);
  assert.match(log, /ZCode session: sess_fresh-1/);
});

test('zcode plan mode runs read-only even with the coder role', (t) => {
  const { repo, env, runs } = setup(t);
  const r = broker(['--provider', 'zcode', 'dispatch', '--prompt', 'plan hello-from-zcode.txt', '--role', 'coder', '--mode', 'plan'], { cwd: repo, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(runs()[0].mode, 'plan');
  assert.ok(!fs.existsSync(path.join(repo, 'hello-from-zcode.txt')), 'the write was denied');
});

test('zcode rejects --model and --effort before any state is written', (t) => {
  const { repo, data, env } = setup(t);
  for (const extra of [['--model', 'glm-5'], ['--effort', 'high']]) {
    const r = broker(['--provider', 'zcode', 'dispatch', '--prompt', 'x', ...extra], { cwd: repo, env });
    assert.notEqual(r.code, 0, extra.join(' '));
    assert.match(r.err, /ZCode cannot select a model per run|no per-run reasoning-effort switch/);
  }
  assert.ok(!fs.existsSync(path.join(data, 'sessions')) || fs.readdirSync(path.join(data, 'sessions')).length === 0, 'no session was created');
});

test('zcode doctor reports binary, default model and auth without reading secrets or spending quota', (t) => {
  const { repo, home, env, runs } = setup(t);
  fs.mkdirSync(path.join(home, 'v2'), { recursive: true });
  fs.writeFileSync(path.join(home, 'v2', 'credentials.json'), JSON.stringify({ 'oauth:zai_cn:access_token': 'SECRET-TOKEN', 'oauth:active_provider': 'zai_cn' }));
  fs.writeFileSync(path.join(home, 'v2', 'provider_config.json'), JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{ providerId: 'my-glm', config: { apiKey: 'SECRET-KEY' } }] },
      defaultModelSelection: { providerId: 'zai', modelId: 'glm-5', options: { reasoningLevel: 'high' } },
    },
  }));
  const r = broker(['--provider', 'zcode', 'doctor'], { cwd: repo, env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.provider, 'zcode');
  assert.equal(r.json.checks.binary.generation, 'zcode');
  assert.equal(r.json.checks.config.default_model, 'zai/glm-5');
  assert.equal(r.json.checks.config.reasoning_level, 'high');
  assert.deepEqual([r.json.checks.auth.ok, r.json.checks.auth.via, r.json.checks.auth.oauth, r.json.checks.auth.providers], [true, 'oauth', ['zai_cn'], ['my-glm']]);
  assert.doesNotMatch(r.out, /SECRET/, 'secret values never leave the credential store');
  assert.throws(runs, /ENOENT/, 'no model run happened');

  const bare = broker(['--provider', 'zcode', 'doctor'], { cwd: repo, env: { ...env, ZCODE_STORAGE_DIR: path.join(home, 'nope') } });
  assert.equal(bare.code, 1);
  assert.equal(bare.json.checks.auth.ok, false);
  assert.match(bare.json.checks.auth.hint, /zcode login/);
});

// ------------------------------------------------------------------
// Review gate (`review-gate.mjs --provider zcode`)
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

test('the zcode review gate has its own toggle and blocks via ZCode in plan mode', async (t) => {
  const { data, env, runs } = setup(t);
  const transcript = path.join(data, 't.jsonl');
  fs.writeFileSync(transcript, '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"I hardcoded the key."}]}}\n');
  const e = { ...env, FAKE_ZCODE_ANSWER: '{"block": true, "reason": "leaks secrets"}' };

  fs.writeFileSync(path.join(data, 'review-gate-codex.json'), JSON.stringify({ enabled: true }));
  let r = await runGate(['--provider', 'zcode'], { transcript_path: transcript, session_id: 's1' }, e);
  assert.equal(r.stdout.trim(), '', "codex's toggle does not enable zcode's gate");

  fs.writeFileSync(path.join(data, 'review-gate-zcode.json'), JSON.stringify({ enabled: true }));
  r = await runGate(['--provider', 'zcode'], { transcript_path: transcript, session_id: 's1' }, e);
  assert.equal(r.code, 0);
  const decision = JSON.parse(r.stdout.trim());
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /^ZCode review gate: leaks secrets/);
  const [run] = runs();
  assert.equal(run.mode, 'plan', 'the gate is read-only');
});
