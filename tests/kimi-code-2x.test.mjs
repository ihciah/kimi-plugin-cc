// Compatibility with Kimi Code 2.x, found by running the plugin against the real CLI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeTempDir, cleanupTempDir } from './helpers.mjs';
import { invokeAgent } from '../plugins/kimi/scripts/lib/agent.mjs';
import { discoverKimiSessionId } from '../plugins/kimi/scripts/lib/providers/kimi.mjs';
import { parseTelemetry, classifyShellCommand } from '../plugins/kimi/scripts/lib/telemetry.mjs';
import { commitMessage } from '../plugins/kimi/scripts/lib/commit.mjs';
import { sessionTitle } from '../plugins/kimi/scripts/lib/dispatch.mjs';
import { loadRolePrompt } from '../plugins/kimi/scripts/lib/roles.mjs';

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

/** A fake Kimi Code: `session list --json` lists sessionsJson; a run prints a final message. */
function fakeKimiCode(bin, sessionsJson, runBody = 'echo \'{"role":"assistant","content":"ok"}\'') {
  const listFile = path.join(bin, 'sessions.json');
  fs.writeFileSync(listFile, JSON.stringify(sessionsJson));
  const p = path.join(bin, 'kimi');
  fs.writeFileSync(p, `#!/usr/bin/env bash
if [ "$1" = "session" ]; then cat '${listFile}'; exit 0; fi
${runBody}
`);
  fs.chmodSync(p, 0o755);
  return p;
}

function fakeSession(home, id, createdAt, wireText) {
  const dir = path.join(home, id);
  fs.mkdirSync(path.join(dir, 'agents', 'main'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents', 'main', 'wire.jsonl'), wireText);
  return { id, workDir: '/w', sessionDir: dir, createdAt, updatedAt: createdAt };
}

test('discoverKimiSessionId picks the session whose wire log carries our marker', async (t) => {
  const bin = makeTempDir();
  const home = makeTempDir();
  t.after(() => { cleanupTempDir(bin); cleanupTempDir(home); });
  const now = Date.now();
  const marker = 'kimi-plugin-cc session abc-123';
  const sessions = [
    fakeSession(home, 'session_other', now, '{"type":"context.append_message","text":"someone else"}\n'),
    fakeSession(home, 'session_mine', now - 1000, `{"type":"context.append_message","text":"task\\n<!-- ${marker} -->"}\n`),
    fakeSession(home, 'session_old', now - 3_600_000, `{"text":"<!-- ${marker} -->"}\n`),
  ];
  withEnv(t, 'KIMI_CLI_BIN', fakeKimiCode(bin, sessions));
  assert.equal(await discoverKimiSessionId({ cwd: home, marker, sinceMs: now }), 'session_mine');
  assert.equal(await discoverKimiSessionId({ cwd: home, marker: 'nope', sinceMs: now }), '');
});

test('a killed crank still reports the Kimi session id discovered while it ran', async (t) => {
  const bin = makeTempDir();
  const home = makeTempDir();
  const data = makeTempDir();
  t.after(() => [bin, home, data].forEach(cleanupTempDir));
  withEnv(t, 'KIMI_PLUGIN_DATA', data);
  withEnv(t, 'KIMI_DISPATCH_TIMEOUT_MS', '5000');
  // The run never prints a resume hint (it gets killed); the session list
  // exposes a session whose wire log holds this run's marker.
  const sessions = [fakeSession(home, 'session_killed', Date.now() + 500, 'kimi-plugin-cc session killed-1')];
  withEnv(t, 'KIMI_CLI_BIN', fakeKimiCode(bin, sessions, 'while true; do echo \'{"role":"assistant","content":"tick"}\'; sleep 0.2; done'));

  const found = [];
  const r = await invokeAgent({ prompt: 'p', sessionId: 'killed-1', cwd: home, onAgentSession: (id) => found.push(id) });
  assert.equal(r.timedOut, true);
  assert.equal(r.agentSessionId, 'session_killed', 'resumable even though no resume hint was printed');
  assert.deepEqual(found, ['session_killed']);
});

test('Kimi Code 2.x tool names (Read/Grep/Glob/Write/Edit/Bash) feed telemetry', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  const call = (name, args) => JSON.stringify({ role: 'assistant', tool_calls: [{ type: 'function', id: name, function: { name, arguments: JSON.stringify(args) } }] });
  const f = path.join(tmp, 'o.jsonl');
  fs.writeFileSync(f, [
    call('Read', { path: 'calc.py' }),
    call('Grep', { pattern: 'add' }),
    call('Write', { path: 'n.py', content: 'x' }),
    call('Edit', { path: 'calc.py' }),
    call('Bash', { command: 'python3 tests/test_calc.py' }),
    call('Bash', { command: 'git status --short' }),
  ].join('\n'));
  const telem = await parseTelemetry(f);
  assert.deepEqual(telem.tool_calls, { read: 3, write: 2, verify: 1 });
});

test('classifyShellCommand recognizes common test runners and read-only commands', () => {
  for (const c of ['python3 tests/test_calc.py', 'npm test', 'pnpm run lint', 'go test ./...', 'cargo test', 'pytest -q', 'node --test', 'npx vitest run']) {
    assert.equal(classifyShellCommand(c), 'verify', c);
  }
  for (const c of ['ls -la', 'git status --short', 'git diff HEAD', 'cat calc.py']) assert.equal(classifyShellCommand(c), 'read', c);
  for (const c of ['echo x > f', 'cargo build', 'git status > out.txt']) assert.equal(classifyShellCommand(c), 'write', c);
});

test('the coder role leaves committing to the plugin', async () => {
  const role = await loadRolePrompt('coder', { workDir: '/r' });
  assert.match(role, /Do NOT run `git commit`/);
  assert.doesNotMatch(role, /Stage and commit all changes/);
});

test('commit messages are readable and traceable', () => {
  const msg = commitMessage('7f396a33-89b4-4cdc-bd0f-d9ad77d24b1c', { title: 'Add subtract function with tests', kimi_session_id: 'session_x', task_path: '/t/T-1.md' });
  const [subject, , ...body] = msg.split('\n');
  assert.equal(subject, 'kimi: Add subtract function with tests');
  assert.ok(body.includes('kimi-plugin-cc session: 7f396a33-89b4-4cdc-bd0f-d9ad77d24b1c'));
  assert.ok(body.includes('Kimi Code session: session_x'));
  assert.equal(commitMessage('abcdef12-0000', { tag: 'pilot' }).split('\n')[0], 'pilot: session abcdef12');
  assert.ok(commitMessage('x'.repeat(8), { title: 'y'.repeat(200) }).split('\n')[0].length <= 72);
});

test('sessionTitle prefers the task spec title, else the first prompt line', async (t) => {
  const tmp = makeTempDir();
  t.after(() => cleanupTempDir(tmp));
  const spec = path.join(tmp, 'T.md');
  fs.writeFileSync(spec, '---\nid: T-1\ntitle: "Add subtract"\nstatus: ready\n---\nbody');
  assert.equal(await sessionTitle(spec, 'ignored'), 'Add subtract');
  assert.equal(await sessionTitle(null, '\n# Fix the parser\nmore'), 'Fix the parser');
  assert.equal(await sessionTitle(null, '---\nid: T-9\nstatus: ready\ntitle-less body'), 'title-less body');
});

test('slash command files are not double-prefixed (/kimi:<file name>)', () => {
  const dir = path.join(ROOT, 'plugins/kimi/commands');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    assert.ok(!f.includes(':'), `${f}: Claude Code already prefixes the plugin name — would become /kimi:${f.replace('.md', '')}`);
    const name = fs.readFileSync(path.join(dir, f), 'utf-8').match(/^name:\s*(.+)$/m)?.[1].trim();
    assert.equal(name, `kimi:${f.replace(/\.md$/, '')}`, `${f}: frontmatter name must match the invoked command`);
  }
});
