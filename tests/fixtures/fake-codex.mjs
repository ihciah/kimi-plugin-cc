#!/usr/bin/env node
// Scripted stand-in for the Codex CLI (no account, no network). It speaks the
// real `codex exec --json` event protocol and records each run's argv + stdin
// to $FAKE_CODEX_LOG (one JSON object per line).
//
// Behavior is steered by the prompt:
//   contains "hello-from-codex.txt"  → creates that file (a write-capable crank)
//   contains "SLEEP_BUSY <ms>"        → emits item.started, stays silent <ms>, then completes
//   contains "FAIL_TURN"              → turn.failed, exit 1
// The answer text is $FAKE_CODEX_ANSWER, else "done".
import fs from 'node:fs';

const argv = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (argv[0] === '--version') {
  console.log('codex-cli 0.171.0');
  process.exit(0);
}
if (argv[0] === 'exec' && argv.includes('--help')) {
  console.log('Usage: codex exec [OPTIONS] [PROMPT]\nCommands:\n  resume  Resume a previous session\nOptions:\n      --json  Print events to stdout as JSONL');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'list') {
  console.log(JSON.stringify([{ name: 'docs', enabled: true }, { name: 'off', enabled: false }]));
  process.exit(0);
}
if (argv[0] !== 'exec') {
  console.error(`fake-codex: unsupported invocation ${argv.join(' ')}`);
  process.exit(2);
}

const stdin = fs.readFileSync(0, 'utf-8');
if (process.env.FAKE_CODEX_LOG) {
  fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ argv, stdin, cwd: process.cwd() }) + '\n');
}

const resume = argv[1] === 'resume';
// `exec resume [opts] <thread_id> -`: the id is the argument before the prompt.
const threadId = resume ? argv[argv.length - 2] : 'thread-fresh-1';
out({ type: 'thread.started', thread_id: threadId });
out({ type: 'turn.started' });

if (stdin.includes('FAIL_TURN')) {
  out({ type: 'turn.failed', error: { message: 'model overloaded' } });
  console.error('fatal: turn failed');
  process.exit(1);
}

const busy = stdin.match(/SLEEP_BUSY (\d+)/);
const finish = () => {
  if (stdin.includes('hello-from-codex.txt')) {
    out({ type: 'item.started', item: { id: 'item_1', type: 'file_change', changes: [{ path: `${process.cwd()}/hello-from-codex.txt`, kind: 'add' }], status: 'in_progress' } });
    fs.writeFileSync('hello-from-codex.txt', 'Hello from Codex headless mode!');
    out({ type: 'item.completed', item: { id: 'item_1', type: 'file_change', changes: [{ path: `${process.cwd()}/hello-from-codex.txt`, kind: 'add' }], status: 'completed' } });
  }
  out({ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: "/bin/zsh -lc 'npm test'", aggregated_output: 'ok\n', exit_code: 0, status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: process.env.FAKE_CODEX_ANSWER || 'done' } });
  out({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 0 } });
};

if (busy) {
  out({ type: 'item.started', item: { id: 'item_0', type: 'command_execution', command: "/bin/zsh -lc 'sleep 1'", aggregated_output: '', exit_code: null, status: 'in_progress' } });
  setTimeout(() => {
    out({ type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: "/bin/zsh -lc 'sleep 1'", aggregated_output: '', exit_code: 0, status: 'completed' } });
    finish();
  }, Number(busy[1]));
} else {
  finish();
}
