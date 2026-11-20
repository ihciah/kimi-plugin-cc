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
 * Per-mode defaults: review/challenge and execution modes think hard;
 * exploration thinks cheap. Every value must be accepted by every provider.
 * An explicit --effort always wins; the off switch (--effort-default off /
 * KIMI_EFFORT_DEFAULTS=off) restores no-default.
 */
export const MODE_EFFORT_DEFAULTS = {
  review: 'high',
  challenge: 'high',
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
  if (!off && MODE_EFFORT_DEFAULTS[mode]) {
    return { effort: MODE_EFFORT_DEFAULTS[mode], source: 'mode-default' };
  }
  return { effort: '', source: 'none' };
}
