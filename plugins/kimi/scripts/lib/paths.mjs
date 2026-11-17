import os from 'node:os';
import path from 'node:path';

/**
 * Single source of truth for where the plugin keeps its state.
 *
 * Read at call time (never cached) so tests and callers can repoint
 * KIMI_PLUGIN_DATA between invocations. os.homedir() honors $HOME on POSIX
 * and works on Windows, where $HOME is usually unset.
 */
export function getPluginRoot() {
  return process.env.KIMI_PLUGIN_DATA || path.join(os.homedir(), '.kimi-plugin-cc');
}

export function getSessionsDir() {
  return path.join(getPluginRoot(), 'sessions');
}

export function getSessionDir(sessionId) {
  return path.join(getSessionsDir(), sessionId);
}
