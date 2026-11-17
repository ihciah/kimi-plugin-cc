/**
 * Every tunable timeout in one place. Values are milliseconds, read from the
 * environment at call time (tests and long-lived supervisors see overrides).
 *
 * A missing, empty, non-numeric or non-positive value falls back to the
 * default — `Number('abc')` would otherwise be NaN, and setTimeout(fn, NaN)
 * fires immediately (instantly "timing out" every crank).
 */

const SEC = 1000;
const MIN = 60 * SEC;

export const DEFAULT_TIMEOUTS = Object.freeze({
  /** Hard wall-clock cap per crank attempt. */
  KIMI_DISPATCH_TIMEOUT_MS: 40 * MIN,
  /** Kill a crank that produced no output / touched no session file for this long. */
  KIMI_IDLE_TIMEOUT_MS: 5 * MIN,
  /** Stop-hook review gate: one headless Kimi review of Claude's response. */
  KIMI_REVIEW_GATE_TIMEOUT_MS: 15 * MIN,
  /** Tavily deep-research task: create + poll until done. */
  KIMI_DEEP_RESEARCH_TIMEOUT_MS: 20 * MIN,
  /** Any single third-party HTTP request (Tavily, Exa, Firecrawl, Context7). */
  KIMI_HTTP_TIMEOUT_MS: 60 * SEC,
  /** `git fetch` / `git ls-remote` against origin. */
  KIMI_GIT_FETCH_TIMEOUT_MS: 30 * SEC,
  /** One Codex plan/diff review. */
  KIMI_CODEX_TIMEOUT_MS: 5 * MIN,
});

/**
 * @param {keyof typeof DEFAULT_TIMEOUTS} name
 * @returns {number} milliseconds
 */
export function timeoutMs(name) {
  if (!(name in DEFAULT_TIMEOUTS)) throw new Error(`unknown timeout ${name}`);
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(v) && v > 0 ? v : DEFAULT_TIMEOUTS[name];
}
