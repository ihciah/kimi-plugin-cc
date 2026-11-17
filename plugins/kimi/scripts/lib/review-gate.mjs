import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPluginRoot } from './paths.mjs';

/**
 * Review-gate toggle.
 *
 * The Stop hook is registered STATICALLY in the plugin's hooks/hooks.json,
 * and scripts/review-gate.mjs exits immediately unless the gate is enabled
 * in a small state file in the plugin data dir. So toggling:
 *   - takes effect on the very next Stop (no /reload-plugins), and
 *   - survives plugin updates/reinstalls (the plugin dir is never mutated).
 */

export const HOOKS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'hooks.json');

const GATE_MARKER = 'review-gate.mjs';

export function gateStateFile() {
  return path.join(getPluginRoot(), 'review-gate.json');
}

/** Read the toggle. Fail-closed to "disabled" on a missing/corrupt file. */
export async function isReviewGateEnabled(stateFile = gateStateFile()) {
  try {
    return JSON.parse(await readFile(stateFile, 'utf-8')).enabled === true;
  } catch {
    return false;
  }
}

async function hookRegistered(hooksFile = HOOKS_FILE) {
  try {
    const cfg = JSON.parse(await readFile(hooksFile, 'utf-8'));
    return Array.isArray(cfg?.hooks?.Stop) && JSON.stringify(cfg.hooks.Stop).includes(GATE_MARKER);
  } catch {
    return false;
  }
}

async function writeState(stateFile, enabled) {
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify({ enabled, updated_at: new Date().toISOString() }, null, 2) + '\n');
}

export async function reviewGateStatus(stateFile = gateStateFile()) {
  return { enabled: await isReviewGateEnabled(stateFile), stateFile, hook_registered: await hookRegistered() };
}

export async function enableReviewGate(stateFile = gateStateFile()) {
  await writeState(stateFile, true);
  return { enabled: true, stateFile, note: 'Review gate enabled — active from the next Stop; no reload needed.' };
}

export async function disableReviewGate(stateFile = gateStateFile()) {
  await writeState(stateFile, false);
  return { enabled: false, stateFile, note: 'Review gate disabled — the Stop hook is now a no-op.' };
}
