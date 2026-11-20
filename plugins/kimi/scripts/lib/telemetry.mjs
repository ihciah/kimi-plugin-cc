import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { warn } from './warn.mjs';
import { getProvider, providerOf, agentSessionIdOf } from './providers/index.mjs';
import { readTranscriptEvents, summarizeEvents } from './transcript.mjs';

/**
 * Cost in USD for a token mix at a provider's rates (provider.costRates()).
 */
export function estimateCostUsd(promptTokens, completionTokens, cachedTokens = 0, rates = getProvider().costRates()) {
  return ((promptTokens - cachedTokens) / 1_000_000) * rates.input +
    (completionTokens / 1_000_000) * rates.output +
    (cachedTokens / 1_000_000) * rates.cached;
}

const round4 = (v) => Math.round(v * 10000) / 10000;

/**
 * Rough live-cost estimate for a RUNNING crank from its transcript size in
 * bytes (chars/4 → tokens at the output rate). Used by the --max-cost
 * watchdog; real input costs are typically higher, so caps need headroom.
 * Post-run telemetry with real usage reconciles the accounting.
 */
export function estimateTranscriptCostUsd(transcriptBytes, rates = getProvider().costRates()) {
  return ((transcriptBytes / 4) / 1_000_000) * rates.output;
}

const VERIFY_CMD = new RegExp([
  String.raw`\beval_?\d`,
  String.raw`\b(pytest|jest|vitest|mocha|tox|unittest|rspec|phpunit|ctest)\b`,
  String.raw`\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|lint|check|typecheck)\b`,
  String.raw`\b(go|cargo|mix|dotnet|swift|deno|gradle|mvn)\s+(test|check|vet|clippy)\b`,
  String.raw`\bmake\s+(test|check)\b`,
  String.raw`--test\b`,
  String.raw`\btests?/`,
  String.raw`(^|[\s/])test_\w+\.py\b`,
  String.raw`\w_test\.(py|go)\b`,
  String.raw`\.(test|spec)\.[cm]?[jt]sx?\b`,
].join('|'));
const READONLY_CMD = /^\s*(ls|cat|head|tail|wc|pwd|find|grep|rg|tree|stat|file|which|echo|sed\s+-n|nl|git\s+(status|diff|log|show|branch|rev-parse|ls-files|blame))\b/;

/**
 * Classify a shell command for phase telemetry and `watch` progress.
 * @returns {'verify'|'read'|'write'}
 */
export function classifyShellCommand(cmd) {
  const c = String(cmd || '');
  if (VERIFY_CMD.test(c)) return 'verify';
  if (READONLY_CMD.test(c) && !/[>|]\s*\S/.test(c.replace(/2>&1/g, ''))) return 'read';
  return 'write';
}

/**
 * Telemetry rollup of a transcript.
 *
 * Token counts are exact when the provider reports usage in its stream
 * (Codex `turn.completed`); otherwise they are ESTIMATED from text volume
 * (~4 chars/token) and flagged `estimated: true` — attachTelemetry then tries
 * the provider's own session store (Kimi Code wire.jsonl). Phases are derived
 * from the ordering of real tool calls (read → exploration, write →
 * implementation, test/eval shell → verification).
 *
 * @param {string} outputFile - path to output.jsonl
 * @param {object} [provider] - the provider that wrote the transcript
 * @returns {Promise<null|{prompt_tokens:number, completion_tokens:number, cached_tokens:number, estimated:boolean, estimated_cost_usd:number, tool_calls:{read:number,write:number,verify:number}, phases:{exploration_sec:number, implementation_sec:number, verification_sec:number}}>}
 */
export async function parseTelemetry(outputFile, provider = getProvider()) {
  const events = await readTranscriptEvents(outputFile, provider);
  if (!events) {
    await warn('telemetry', `cannot read transcript ${outputFile}`, 'warning');
    return null;
  }

  let inputChars = 0;
  let outputChars = 0;
  const counts = { read: 0, write: 0, verify: 0 };
  for (const e of events) {
    if (e.kind === 'input') inputChars += e.chars;
    else if (e.kind === 'output') outputChars += e.chars;
    else if (e.kind === 'tool') {
      if (e.category === 'read') counts.read++;
      else if (e.category === 'write') counts.write++;
      else if (e.category === 'shell') counts[classifyShellCommand(e.command)]++;
    }
  }

  const { usage } = summarizeEvents(events);
  const tokens = usage || {
    prompt_tokens: Math.round(inputChars / 4),
    completion_tokens: Math.round(outputChars / 4),
    cached_tokens: 0,
  };
  const rates = provider.costRates();
  return {
    prompt_tokens: tokens.prompt_tokens,
    completion_tokens: tokens.completion_tokens,
    cached_tokens: tokens.cached_tokens,
    estimated: !usage,
    ...(usage ? { usage_records: usage.records } : {}),
    estimated_cost_usd: round4(estimateCostUsd(tokens.prompt_tokens, tokens.completion_tokens, tokens.cached_tokens, rates)),
    tool_calls: counts,
    // Count-weighted; attachTelemetry scales them to wall-clock seconds.
    phases: {
      exploration_sec: counts.read,
      implementation_sec: counts.write,
      verification_sec: counts.verify,
    },
  };
}

/**
 * Attach telemetry to a session's meta.json.
 *
 * @param {string} sessionId
 * @param {string} sessionsDir
 */
export async function attachTelemetry(sessionId, sessionsDir) {
  const outputFile = path.join(sessionsDir, sessionId, 'output.jsonl');
  const metaFile = path.join(sessionsDir, sessionId, 'meta.json');

  let meta;
  try {
    meta = JSON.parse(await readFile(metaFile, 'utf-8'));
  } catch (e) {
    await warn('telemetry', e, 'warning');
    return;
  }
  const provider = providerOf(meta);
  const telemetry = await parseTelemetry(outputFile, provider);
  if (!telemetry) return;

  // Prefer REAL usage from the provider's own session store over the
  // chars/4 estimate. Best-effort: any failure keeps the estimate.
  const agentSessionId = agentSessionIdOf(meta);
  if (telemetry.estimated && provider.realUsage && agentSessionId) {
    try {
      const real = await provider.realUsage(agentSessionId);
      if (real) {
        telemetry.prompt_tokens = real.prompt_tokens;
        telemetry.completion_tokens = real.completion_tokens;
        telemetry.cached_tokens = real.cached_tokens;
        telemetry.estimated = false;
        telemetry.usage_records = real.records;
        telemetry.estimated_cost_usd = round4(estimateCostUsd(real.prompt_tokens, real.completion_tokens, real.cached_tokens, provider.costRates()));
      }
    } catch (e) {
      await warn('telemetry', e, 'info');
    }
  }

  // Scale the count-weighted phases into real wall-clock seconds using the
  // session's actual elapsed time (started_at..finished_at), apportioned by
  // tool-call mix. Falls back to the raw counts when timestamps are absent.
  if (meta.started_at && meta.finished_at) {
    const elapsed = Math.max(0, (new Date(meta.finished_at) - new Date(meta.started_at)) / 1000);
    const p = telemetry.phases;
    const sum = p.exploration_sec + p.implementation_sec + p.verification_sec;
    if (sum > 0 && elapsed > 0) {
      telemetry.phases = {
        exploration_sec: Math.round((p.exploration_sec / sum) * elapsed),
        implementation_sec: Math.round((p.implementation_sec / sum) * elapsed),
        verification_sec: Math.round((p.verification_sec / sum) * elapsed),
      };
      telemetry.elapsed_sec = Math.round(elapsed);
    }
  }

  meta.telemetry = telemetry;
  await writeFile(metaFile, JSON.stringify(meta, null, 2));
}
