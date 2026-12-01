#!/usr/bin/env node
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isReviewGateEnabled, gateStateFile, gateCounterDir } from './lib/review-gate.mjs';
import { getProvider } from './lib/providers/index.mjs';
import { supportedEffort } from './lib/effort.mjs';
import { runOneShot } from './lib/agent.mjs';
import { timeoutMs } from './lib/timeouts.mjs';
import { parseArgs } from './lib/args.mjs';

/**
 * Stop-hook command for the review gate of one provider
 * (`review-gate.mjs [--provider kimi|codex|zcode]`; each plugin's hooks.json
 * passes its own).
 *
 * Registered statically in hooks/hooks.json; a no-op unless enabled via
 * `broker.mjs [--provider <p>] review-gate --enable` (state: <plugin data>/review-gate*.json).
 *
 * Claude Code invokes this with the Stop event payload on stdin. We take the
 * last assistant message from the transcript, ask the agent (headless,
 * read-only, low effort) whether it contains a critical issue, and emit a
 * block decision when it does. ANY failure is fail-open (exit 0, no output)
 * — the gate must never deadlock a session.
 */

const MAX_REVIEW_CHARS = 6000;

// Kimi Code cannot enforce read-only at the tool level in headless mode (Codex
// runs the gate in its read-only sandbox, ZCode in plan mode), so the
// constraint is also stated in the prompt (see roles/explore.md).
const READ_ONLY_PREAMBLE = 'You are read-only: do not modify files, run mutating commands, or start subagents. Inspect and report only.';

const here = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_FILE = path.join(here, '..', 'prompts', 'review-gate.md');

const provider = getProvider(parseArgs(process.argv.slice(2)).args.provider);
const env = (name) => process.env[`${provider.envPrefix}_REVIEW_GATE_${name}`];

async function main() {
  // The hook is always registered; the toggle lives in the plugin data dir.
  // Disabled (the default) → exit before reading stdin or spawning anything.
  if (!(await isReviewGateEnabled(gateStateFile(provider.name)))) process.exit(0);

  const payload = JSON.parse(await readStdin());
  // Loop safeguard: never re-fire on a stop this hook itself caused.
  if (payload.stop_hook_active) process.exit(0);

  const responseText = await lastAssistantText(payload.transcript_path);
  if (!responseText) process.exit(0);

  const gatePrompt = await readFile(PROMPT_FILE, 'utf-8');
  const prompt = `${READ_ONLY_PREAMBLE}\n\n${gatePrompt.trim()}\n\n---\n\nReview the following proposed response:\n\n${responseText.slice(0, MAX_REVIEW_CHARS)}`;

  const { text: finalText } = await runOneShot(provider, prompt, {
    timeoutMs: timeoutMs('KIMI_REVIEW_GATE_TIMEOUT_MS'),
    // Only what the provider can honor (ZCode has no per-run model/effort).
    model: provider.modelSelectable ? env('MODEL') : undefined,
    // Gate calls should be cheap and fast.
    effort: supportedEffort(provider, env('EFFORT') || 'low'),
    cwd: payload.cwd,
  });
  const verdict = parseVerdict(finalText);
  if (!verdict?.block) {
    await resetBlockCounter(payload.session_id); // any pass clears the streak
    process.exit(0);
  }

  // Circuit breaker: after KIMI_REVIEW_GATE_MAX_BLOCKS (3) consecutive blocks for the
  // same Claude session, allow the stop — a stuck gate must never deadlock.
  const maxBlocks = Number(process.env.KIMI_REVIEW_GATE_MAX_BLOCKS || 3);
  const blocks = await readBlockCounter(payload.session_id);
  if (blocks >= maxBlocks) {
    console.error(`${provider.displayName} review gate: circuit breaker tripped after ${blocks} consecutive blocks — allowing stop.`);
    process.exit(0);
  }
  await writeBlockCounter(payload.session_id, blocks + 1);
  // Claude Code Stop-hook decision protocol.
  console.log(JSON.stringify({
    decision: 'block',
    reason: `${provider.displayName} review gate: ${verdict.reason || 'critical issue found'}`,
  }));
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data || '{}'));
    process.stdin.on('error', () => resolve('{}'));
  });
}

/** Extract the last assistant text from a Claude Code transcript (JSONL). */
async function lastAssistantText(transcriptPath) {
  if (!transcriptPath) return '';
  let data;
  try {
    data = await readFile(transcriptPath, 'utf-8');
  } catch {
    return '';
  }
  const lines = data.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const content = obj.message?.content ?? obj.content;
    const role = obj.message?.role ?? obj.role ?? obj.type;
    if (role !== 'assistant') continue;
    if (typeof content === 'string' && content.trim()) return content;
    if (Array.isArray(content)) {
      const text = content
        .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (text) return text;
    }
  }
  return '';
}

/** Consecutive-block counter, persisted per Claude session in the plugin data dir. */
function counterFile(sessionId) {
  const key = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(gateCounterDir(provider.name), `${key}.json`);
}

async function readBlockCounter(sessionId) {
  try {
    const data = JSON.parse(await readFile(counterFile(sessionId), 'utf-8'));
    return Number(data.blocks) || 0;
  } catch {
    return 0;
  }
}

async function writeBlockCounter(sessionId, blocks) {
  try {
    const file = counterFile(sessionId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ blocks }));
  } catch { /* fail-open */ }
}

async function resetBlockCounter(sessionId) {
  try {
    await rm(counterFile(sessionId), { force: true });
  } catch { /* fail-open */ }
}

function parseVerdict(text) {
  if (!text) return null;
  const m = text.match(/\{[^{}]*"block"[^{}]*\}/s);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

main().catch(() => process.exit(0)); // fail-open, always
