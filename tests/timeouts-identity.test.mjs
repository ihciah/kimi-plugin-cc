// Timeouts are bounded and configurable; the repo ships under its own identity.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeTempDir, cleanupTempDir } from './helpers.mjs';
import { timeoutMs, DEFAULT_TIMEOUTS } from '../plugins/kimi/scripts/lib/timeouts.mjs';
import { researchTopics } from '../plugins/kimi/scripts/lib/research.mjs';
import { context7Docs } from '../plugins/kimi/scripts/lib/context7.mjs';
import { fetchAndCompare } from '../plugins/kimi/scripts/lib/git.mjs';
import { codexReview } from '../plugins/kimi/scripts/lib/codex-bridge.mjs';
import { remoteGitOpts } from '../plugins/kimi/scripts/lib/exec.mjs';
import { envKeyAllowed } from '../plugins/kimi/scripts/broker.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');

function withEnv(t, key, value) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  });
}

/** A fetch that never answers — it only settles when its signal aborts. */
function hangingFetch(seen) {
  return (url, init = {}) => {
    seen.push(init.signal);
    return new Promise((_, reject) => {
      if (!init.signal) return; // would hang forever
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  };
}

test('timeout defaults: dispatch 40m, review gate 15m, deep research 20m', (t) => {
  for (const k of Object.keys(DEFAULT_TIMEOUTS)) withEnv(t, k, undefined);
  assert.equal(timeoutMs('KIMI_DISPATCH_TIMEOUT_MS'), 40 * 60 * 1000);
  assert.equal(timeoutMs('KIMI_REVIEW_GATE_TIMEOUT_MS'), 15 * 60 * 1000);
  assert.equal(timeoutMs('KIMI_DEEP_RESEARCH_TIMEOUT_MS'), 20 * 60 * 1000);
  assert.equal(timeoutMs('KIMI_IDLE_TIMEOUT_MS'), 5 * 60 * 1000);
});

test('invalid timeout env values fall back to the default instead of NaN', (t) => {
  for (const bad of ['', 'abc', '0', '-5']) {
    withEnv(t, 'KIMI_DISPATCH_TIMEOUT_MS', bad);
    assert.equal(timeoutMs('KIMI_DISPATCH_TIMEOUT_MS'), DEFAULT_TIMEOUTS.KIMI_DISPATCH_TIMEOUT_MS, `"${bad}"`);
  }
  withEnv(t, 'KIMI_DISPATCH_TIMEOUT_MS', '1234');
  assert.equal(timeoutMs('KIMI_DISPATCH_TIMEOUT_MS'), 1234);
  assert.throws(() => timeoutMs('KIMI_NOPE_MS'), /unknown timeout/);
});

test('every new timeout knob is importable from .env', () => {
  for (const k of Object.keys(DEFAULT_TIMEOUTS)) assert.equal(envKeyAllowed(k), true, k);
});

test('a hung third-party API cannot stall research (KIMI_HTTP_TIMEOUT_MS)', async (t) => {
  withEnv(t, 'TAVILY_API_KEY', 'test-key');
  withEnv(t, 'KIMI_HTTP_TIMEOUT_MS', '200');
  const seen = [];
  const orig = globalThis.fetch;
  globalThis.fetch = hangingFetch(seen);
  t.after(() => { globalThis.fetch = orig; });
  const t0 = Date.now();
  const out = await researchTopics(['react hooks']);
  assert.equal(out, '');
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
  assert.ok(seen[0] instanceof AbortSignal, 'request must carry an abort signal');
});

test('injected fetch implementations get the timeout too (Context7)', async (t) => {
  withEnv(t, 'KIMI_HTTP_TIMEOUT_MS', '200');
  const seen = [];
  const t0 = Date.now();
  const out = await context7Docs('react', { fetchImpl: hangingFetch(seen) });
  assert.equal(out, null);
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(seen[0] instanceof AbortSignal);
});

test('git fetch against a hung remote is bounded by KIMI_GIT_FETCH_TIMEOUT_MS', async (t) => {
  const base = makeTempDir();
  t.after(() => cleanupTempDir(base));
  const origin = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf-8' });
  execFileSync('git', ['init', '-q', '--bare', origin]);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t.dev');
  git(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'f'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'a');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  // The "remote" now hangs: upload-pack never answers.
  const hang = path.join(base, 'hang-upload-pack');
  fs.writeFileSync(hang, '#!/usr/bin/env bash\nsleep 30\n');
  fs.chmodSync(hang, 0o755);
  git(repo, 'config', 'remote.origin.uploadpack', hang);

  withEnv(t, 'KIMI_GIT_FETCH_TIMEOUT_MS', '500');
  const t0 = Date.now();
  const r = await fetchAndCompare(['f'], repo);
  assert.ok(Date.now() - t0 < 5000, `fetch hung for ${Date.now() - t0}ms`);
  assert.equal(r.diverged, false);
  assert.equal(remoteGitOpts().env.GIT_TERMINAL_PROMPT, '0', 'remote git must never prompt');
  // The whole process group dies — no orphaned upload-pack/ssh helper.
  await new Promise((res) => setTimeout(res, 2500));
  const left = execFileSync('ps', ['-axo', 'command'], { encoding: 'utf-8' }).split('\n').filter((l) => l.includes(hang));
  assert.deepEqual(left, [], 'remote git helpers must be killed with git');
});

function codexShim(t, body) {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const p = path.join(dir, 'codex');
  fs.writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  fs.chmodSync(p, 0o755);
  return { dir, p };
}

test('codexReview never runs the prompt through a shell', async (t) => {
  const answer = JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'VERDICT: APPROVE' } });
  const { dir, p } = codexShim(t, `cat > "$(dirname "$0")/stdin.txt"; echo '${answer}'`);
  const marker = path.join(dir, 'pwned');
  withEnv(t, 'CODEX_CLI_BIN', p);
  const r = await codexReview(`review this diff\n+ x = $(touch ${marker}); \`touch ${marker}\``);
  assert.equal(r.verdict, 'APPROVE');
  assert.ok(!fs.existsSync(marker), 'shell metacharacters in the prompt must not execute');
  assert.match(fs.readFileSync(path.join(dir, 'stdin.txt'), 'utf-8'), /\$\(touch/, 'the prompt reaches codex verbatim (on stdin)');
});

test('codexReview is bounded by KIMI_CODEX_TIMEOUT_MS and degrades to SKIP', async (t) => {
  const { p } = codexShim(t, 'sleep 30');
  withEnv(t, 'CODEX_CLI_BIN', p);
  withEnv(t, 'KIMI_CODEX_TIMEOUT_MS', '300');
  const t0 = Date.now();
  const r = await codexReview('anything');
  assert.equal(r.verdict, 'SKIP');
  assert.match(r.reason, /timed out/);
  assert.ok(Date.now() - t0 < 5000);
});

test('review-gate hook limit outlasts the script default', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/kimi/hooks/hooks.json'), 'utf-8'));
  const hookSec = cfg.hooks.Stop[0].hooks[0].timeout;
  assert.ok(hookSec * 1000 > DEFAULT_TIMEOUTS.KIMI_REVIEW_GATE_TIMEOUT_MS, `${hookSec}s must exceed the 15m gate default`);
});

test('the repo ships under its own identity (ihciah)', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
  const mkt = JSON.parse(read('.claude-plugin/marketplace.json'));
  assert.equal(mkt.name, 'ihciah-kimi');
  assert.equal(mkt.owner.name, 'ihciah');
  const plugin = JSON.parse(read('plugins/kimi/.claude-plugin/plugin.json'));
  assert.equal(plugin.repository, 'https://github.com/ihciah/kimi-plugin-cc');
  assert.equal(JSON.parse(read('package.json')).repository.url, 'https://github.com/ihciah/kimi-plugin-cc.git');
  // Manifests carry no trace of the old upstream identity.
  for (const f of ['package.json', 'kimi.plugin.json', '.claude-plugin/marketplace.json', 'plugins/kimi/.claude-plugin/plugin.json']) {
    assert.doesNotMatch(read(f), /luanmorenommaciel|owshq\.com/, `${f} still points at the old upstream`);
  }
  // Docs may credit the original repo, but never tell users to install from it.
  for (const f of ['README.md', 'docs/getting-started.md', 'CONTRIBUTING.md']) {
    assert.doesNotMatch(read(f), /luanmorenommaciel-kimi|marketplace add luanmorenommaciel|install https:\/\/github\.com\/luanmorenommaciel|clone https:\/\/github\.com\/luanmorenommaciel/,
      `${f} still installs from the old upstream`);
  }
  assert.match(read('README.md'), /Originally created by Luan Moreno/);
  assert.match(read('README.md'), /\/plugin install kimi@ihciah-kimi/);
  // MIT: the original author's notice is retained and comes BEFORE ours.
  for (const f of ['LICENSE', 'plugins/kimi/LICENSE', 'NOTICE', 'plugins/kimi/NOTICE']) {
    const text = read(f);
    const orig = text.search(/Original work Copyright .*2026 (KURV EDP|Luan Moreno)/);
    const mine = text.search(/Modified work Copyright .*2026 ihciah/);
    assert.ok(orig >= 0 && mine > orig, `${f}: original author must be credited before ihciah`);
    assert.match(text, /Luan Moreno/, `${f}: names the original author`);
  }
});
