/**
 * Boolean CLI flag: true for a bare `--flag`, `--flag true` or `--flag=true`.
 */
export function flag(opts, name) {
  const v = opts?.[name];
  return v === true || v === 'true';
}
