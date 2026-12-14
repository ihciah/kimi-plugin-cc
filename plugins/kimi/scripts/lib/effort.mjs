/**
 * Thinking-effort policy, shared by every provider. A provider declares which
 * levels its CLI accepts (provider.effortLevels) and may override a mode's
 * default (provider.modeEffortDefaults); the shared per-mode defaults and the
 * explicit-wins rule live here.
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
 * Shared per-mode defaults: review/challenge and execution modes think hard;
 * exploration thinks cheap. Effort scales differ per provider (Kimi's K3 takes
 * low/high/max, Codex goes up to xhigh), so a provider may override a mode
 * via provider.modeEffortDefaults. A default is only applied when the provider
 * accepts that level (a CLI without a per-run effort switch gets none). An
 * explicit --effort always wins; the off switch (--effort-default off /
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
  const level = provider.modeEffortDefaults?.[mode] ?? MODE_EFFORT_DEFAULTS[mode];
  const fallback = off ? '' : supportedEffort(provider, level);
  return fallback ? { effort: fallback, source: 'mode-default' } : { effort: '', source: 'none' };
}

/** `level` when the provider accepts it, else '' (the provider's own default applies). */
export function supportedEffort(provider, level) {
  return level && provider.effortLevels.includes(level) ? level : '';
}
