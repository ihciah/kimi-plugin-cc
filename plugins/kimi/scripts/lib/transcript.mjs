import { readFile } from 'node:fs/promises';

/**
 * Provider-agnostic view of a session transcript (output.jsonl): every line
 * is parsed by the provider that wrote it into normalized events (see
 * providers/index.mjs), so result, telemetry and watch never look at a
 * provider's wire format.
 */

/** One raw transcript line → normalized events (malformed lines yield none). */
export function eventsOfLine(line, provider) {
  if (!line || !line.trim()) return [];
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return [];
  }
  return provider.parseLine(obj);
}

/** @returns {Promise<object[]|null>} all events, or null when the file is unreadable */
export async function readTranscriptEvents(file, provider) {
  let data;
  try {
    data = await readFile(file, 'utf-8');
  } catch {
    return null;
  }
  return data.split('\n').flatMap((line) => eventsOfLine(line, provider));
}

/**
 * Fold events into the run's outcome: the last assistant message (the final
 * answer), the native session id, and exact usage when the provider reports it.
 *
 * @returns {{finalMessage: string, agentSessionId: string, usage: null|{prompt_tokens:number, completion_tokens:number, cached_tokens:number, records:number}, errors: string[]}}
 */
export function summarizeEvents(events) {
  let finalMessage = '';
  let agentSessionId = '';
  let usage = null;
  const errors = [];
  for (const e of events || []) {
    if (e.kind === 'assistant') finalMessage = e.text;
    else if (e.kind === 'session') agentSessionId = e.id;
    else if (e.kind === 'error') errors.push(e.message);
    else if (e.kind === 'usage') {
      usage ||= { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, records: 0 };
      usage.prompt_tokens += e.prompt;
      usage.completion_tokens += e.completion;
      usage.cached_tokens += e.cached;
      usage.records++;
    }
  }
  return { finalMessage, agentSessionId, usage, errors };
}

/** @returns {Promise<{finalMessage: string, agentSessionId: string}>} */
export async function summarizeTranscript(file, provider) {
  const { finalMessage, agentSessionId } = summarizeEvents(await readTranscriptEvents(file, provider));
  return { finalMessage, agentSessionId };
}
