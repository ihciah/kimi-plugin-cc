#!/usr/bin/env node
// Scripted stand-in for the ZCode CLI (no account, no network). It speaks the
// real `zcode --prompt=… --output-format stream-json` event protocol (shapes
// captured from zcode 0.18.0) and records each run's argv + cwd to
// $FAKE_ZCODE_LOG (one JSON object per line).
//
// Behavior is steered by the prompt:
//   contains "hello-from-zcode.txt"  → Write tool creates that file (denied under --mode plan)
//   contains "SLEEP_BUSY <ms>"        → a Bash tool call starts, stays silent <ms>, then completes
//   contains "FAIL_TURN"              → turn.failed, exit 1
// The answer text is $FAKE_ZCODE_ANSWER, else "done".
import fs from 'node:fs';

const argv = process.argv.slice(2);

if (argv[0] === 'version') {
  console.log('0.18.0');
  process.exit(0);
}
if (argv[0] === '--help') {
  console.log([
    'zcode 0.18.0',
    'Options:',
    '  -p, --prompt <text>  Run a single prompt without opening the TUI',
    '  --mode <mode>    Permission mode for prompts: build, edit, plan, yolo, or guarded',
    '  --resume <sessionId>  Resume a persisted session by sessionId (sess_...)',
  ].join('\n'));
  process.exit(0);
}

const promptArg = argv.find((a) => a.startsWith('--prompt='));
if (!promptArg || argv[argv.indexOf('--output-format') + 1] !== 'stream-json') {
  console.error(`fake-zcode: unsupported invocation ${argv.join(' ')}`);
  process.exit(2);
}
const prompt = promptArg.slice('--prompt='.length);
const mode = argv[argv.indexOf('--mode') + 1];
const resumeIdx = argv.indexOf('--resume');
const sessionId = resumeIdx >= 0 ? argv[resumeIdx + 1] : 'sess_fresh-1';

if (process.env.FAKE_ZCODE_LOG) {
  fs.appendFileSync(process.env.FAKE_ZCODE_LOG, JSON.stringify({ argv, prompt, mode, cwd: process.cwd() }) + '\n');
}

let seq = 0;
const ev = (type, payload, sid = sessionId) => process.stdout.write(JSON.stringify({
  eventId: `e${++seq}`, payload, seq, sessionId: sid, timestamp: Date.now(), traceId: 't1', turnId: 'turn_1', type,
}) + '\n');
const usage = { source: 'provider', modelRequestCount: 2, inputTokens: 1200, outputTokens: 300, totalTokens: 1500, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 10 };

ev('turn.started', { turnNumber: 0, input: prompt.slice(0, 40) });
ev('model.streaming', { kind: 'reasoning_delta', delta: 'thinking', done: false });

if (prompt.includes('FAIL_TURN')) {
  ev('turn.failed', { error: { message: 'model overloaded' } });
  console.error('fatal: turn failed');
  process.exit(1);
}

let n = 0;
const tool = (toolName, input, result) => {
  const toolCallId = `${toolName}:${n++}`;
  ev('tool.updated', { toolCallId, toolName, input, kind: 'scheduled' });
  ev('tool.updated', { toolCallId, toolName, startedAt: Date.now(), kind: 'started' });
  return () => ev('tool.updated', result.success
    ? { toolCallId, result, duration: 1, kind: 'result' }
    : { toolCallId, error: result.error, kind: 'error' });
};

const finish = () => {
  if (prompt.includes('hello-from-zcode.txt')) {
    const file = `${process.cwd()}/hello-from-zcode.txt`;
    if (mode === 'plan') {
      tool('Write', { file_path: file, content: 'x' }, { success: false, error: 'Plan mode only allows read-only, non-destructive tools' })();
    } else {
      const done = tool('Write', { file_path: file, content: 'Hello from ZCode headless mode!' }, { success: true, content: 'File created' });
      fs.writeFileSync('hello-from-zcode.txt', 'Hello from ZCode headless mode!');
      done();
    }
  }
  tool('Bash', { command: 'npm test', description: 'Run tests' }, { success: true, content: 'ok\n' })();
  // A background subagent streams into the same transcript; it is not the run's own session.
  ev('turn.completed', { response: 'subagent answer', usage }, 'sess_subagent_agent_x');
  const answer = process.env.FAKE_ZCODE_ANSWER || 'done';
  ev('model.streaming', { kind: 'text_delta', delta: answer, done: false });
  ev('turn.completed', { response: answer, usage, resultType: 'success' });
  process.stdout.write(JSON.stringify({ type: 'result', sessionId, traceId: 't1', turnId: 'turn_1', response: answer, usage }) + '\n');
};

const busy = prompt.match(/SLEEP_BUSY (\d+)/);
if (busy) {
  const done = tool('Bash', { command: 'sleep 1' }, { success: true, content: '' });
  setTimeout(() => {
    done();
    finish();
  }, Number(busy[1]));
} else {
  finish();
}
