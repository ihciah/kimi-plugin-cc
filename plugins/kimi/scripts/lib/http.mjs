import { timeoutMs } from './timeouts.mjs';

/**
 * Bound a fetch() so a stalled third-party API can never hang a dispatch:
 * adds AbortSignal.timeout(ms) unless the caller passed its own signal.
 * An expiry rejects with a TimeoutError, which every caller already treats
 * like any other network failure (warn and continue without the feature).
 */
export function withTimeout(init = {}, ms = timeoutMs('KIMI_HTTP_TIMEOUT_MS')) {
  if (init.signal) return init;
  return { ...init, signal: AbortSignal.timeout(Math.max(1, Math.floor(ms))) };
}

/** fetch() with the default HTTP timeout (or `ms`). Resolves globalThis.fetch per call. */
export function timedFetch(url, init = {}, ms) {
  return globalThis.fetch(url, withTimeout(init, ms));
}

/** Wrap an injectable fetch implementation (tests) with the same timeout. */
export function timedFetchImpl(impl, ms) {
  return (url, init = {}) => impl(url, withTimeout(init, ms));
}
