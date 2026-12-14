/**
 * Thinking-effort policy, shared by every provider. A provider only declares
 * which levels its CLI accepts (provider.effortLevels); the per-mode
 * defaults and the explicit-wins rule live here.
 */

/** Build a validator for one provider's effort levels. */
export function effortNormalizer(levels) {
  return (value) => {
    const v = String(value || '').trim().toLowerCase();
    if (!levels.includes(v)) {
      throw new Error(`Invalid --effort "${value}". Valid levels: ${levels.join(', ')}`);
    }
    return v;
  };
}

/**
 * Per-mode defaults: review/challenge think hardest (at `high`, reviews tend
 * to stop after a few files with a progress summary instead of a finished
 * review); execution modes think hard; exploration thinks cheap. A default is
 * only applied when the provider accepts that level (a CLI without a per-run
 * effort switch gets none). An explicit --effort always wins; the off switch
 * (--effort-default off / KIMI_EFFORT_DEFAULTS=off) restores no-default.
 */
export const MODE_EFFORT_DEFAULTS = {
  review: 'xhigh',
  challenge: 'xhigh',
  explore: 'low',
  crank: 'high',
  plan: 'high',
};

/**
 * Resolve the effective effort for a dispatch.
 *
 * @param {object} opts
 * @param {string} [opts.explicit] - the user's --effort
 * @param {string} [opts.mode]
 * @param {boolean} [opts.off] - disable mode defaults
 * @param {object} opts.provider - validates the explicit value
 * @returns {{effort: string, source: 'explicit'|'mode-default'|'none'}}
 */
export function resolveEffort({ explicit, mode, off = false, provider }) {
  if (explicit) {
    return { effort: provider.normalizeEffort(explicit), source: 'explicit' };
  }
  const fallback = off ? '' : supportedEffort(provider, MODE_EFFORT_DEFAULTS[mode]);
  return fallback ? { effort: fallback, source: 'mode-default' } : { effort: '', source: 'none' };
}

/** `level` when the provider accepts it, else '' (the provider's own default applies). */
export function supportedEffort(provider, level) {
  return level && provider.effortLevels.includes(level) ? level : '';
}
