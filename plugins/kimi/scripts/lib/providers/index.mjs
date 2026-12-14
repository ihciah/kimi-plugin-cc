import { kimiProvider } from './kimi.mjs';
import { codexProvider } from './codex.mjs';
import { zcodeProvider } from './zcode.mjs';

/**
 * Agent-CLI providers. Everything the broker knows about a specific coding
 * agent CLI lives behind this contract; the dispatch pipeline, background
 * supervisor, watchdogs, auto-commit, telemetry, `watch` and the review gate
 * are provider-agnostic.
 *
 * Provider contract:
 *
 *   name, displayName        'kimi' / 'Kimi Code', 'codex' / 'Codex', 'zcode' / 'ZCode'
 *   envPrefix                prefix of provider-scoped env knobs (KIMI_, CODEX_, ZCODE_)
 *   bin()                    executable, read at call time (KIMI_CLI_BIN / CODEX_CLI_BIN / ZCODE_CLI_BIN)
 *   detect({fresh})          {ok, bin, generation, version, error?} — cached per process
 *   assertSupported()        detect() or throw an actionable install/upgrade error
 *   effortLevels             accepted --effort values; empty = the CLI has no
 *                            per-run effort switch (mode defaults are skipped)
 *   normalizeEffort(v)       validate an --effort value (throws)
 *   modeEffortDefaults?      per-mode overrides of MODE_EFFORT_DEFAULTS (lib/effort.mjs)
 *   modelSelectable          whether a run can pick its model (--model)
 *   promptTransport          'argv' (spill oversized prompts to prompt.md) | 'stdin'
 *   buildInvocation(o)       {args, env, stdin} for one headless run;
 *                            o = {prompt, model, effort, resumeSessionId, readOnly}
 *                            (model/effort only when the provider supports them)
 *   transientExitCodes       exit codes retried (with backoff) by the runner
 *   parseLine(obj)           one transcript JSON line → normalized events (see below)
 *   discoverSession?(o)      poll for the native session id of a running crank
 *                            (only when the transcript reveals it late); the runner
 *                            then embeds an inert marker in fresh prompts
 *   realUsage?(id)           exact token usage from the CLI's own session store
 *   costRates()              {input, output, cached} USD per 1M tokens
 *   handoff(id)              {handoff, visualize?} commands to reopen a session natively
 *   exportSession?(id, out)  native debug export → {ok, bundle, via}
 *   doctor()                 {binary, config, auth, mcp} checks (no quota spent)
 *
 * Normalized transcript events (provider.parseLine):
 *
 *   {kind: 'session', id}                          native session/thread id
 *   {kind: 'assistant', text}                      an assistant message (last one = final answer)
 *   {kind: 'reasoning', text}                      thinking / reasoning summary
 *   {kind: 'tool', category, name, path?, query?, command?}
 *                                                  category: read | write | shell | other
 *   {kind: 'busy', id} / {kind: 'settled', id}     a long tool call started / finished
 *                                                  (the idle watchdog never fires mid-call)
 *   {kind: 'usage', prompt, completion, cached}    exact token usage for one turn
 *   {kind: 'input' | 'output', chars}              raw text volume (token estimate fallback)
 *   {kind: 'error', message}
 */

const PROVIDERS = new Map([kimiProvider, codexProvider, zcodeProvider].map((p) => [p.name, p]));

export const DEFAULT_PROVIDER = 'kimi';

export function providerNames() {
  return Array.from(PROVIDERS.keys());
}

/**
 * @param {string} [name] - defaults to DEFAULT_PROVIDER
 * @returns {object} the provider
 */
export function getProvider(name = DEFAULT_PROVIDER) {
  const p = PROVIDERS.get(String(name || DEFAULT_PROVIDER));
  if (!p) throw new Error(`Unknown provider "${name}". Available providers: ${providerNames().join(', ')}`);
  return p;
}

/**
 * Reject a --model the provider cannot honor, before any state is written
 * (a silently ignored model would misreport what actually ran).
 */
export function assertModelSelectable(provider, model) {
  if (model && !provider.modelSelectable) {
    throw new Error(`${provider.displayName} cannot select a model per run (--model "${model}"): it uses the default model configured in ${provider.displayName}.`);
  }
}

/** The provider that ran a session (sessions predating providers are Kimi). */
export function providerOf(meta) {
  return getProvider(meta?.provider || DEFAULT_PROVIDER);
}

/** The native agent session id a session recorded (legacy metas: kimi_session_id). */
export function agentSessionIdOf(meta) {
  return meta?.agent_session_id || meta?.kimi_session_id || '';
}

/**
 * File name for provider-scoped state. The default provider keeps the
 * historic unsuffixed name, so existing installs keep their state.
 *   ('.session', 'kimi') → '.session'; ('.session', 'codex') → '.session-codex'
 */
export function providerScopedName(base, providerName = DEFAULT_PROVIDER, ext = '') {
  return providerName === DEFAULT_PROVIDER ? `${base}${ext}` : `${base}-${providerName}${ext}`;
}
