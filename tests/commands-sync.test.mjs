// The /kimi and /codex command sets are generated from one template set, and
// the codex plugin shares the kimi plugin's engine.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { staleFiles, renderTemplate } from '../scripts/gen-commands.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('generated command files match templates/commands', async () => {
  assert.deepEqual(await staleFiles(), [], 'run npm run gen:commands');
});

test('template sections and variables render per provider', () => {
  const src = 'a {{Agent}}\n{{#kimi}}\nK\n{{/kimi}}\n{{^kimi}}\nnot-K\n{{/kimi}}\nz{{P}}\n';
  assert.match(renderTemplate(src, 'kimi'), /a Kimi\nK\nz\n$/);
  assert.match(renderTemplate(src, 'codex'), /a Codex\nnot-K\nz --provider codex\n$/);
  assert.throws(() => renderTemplate('{{nope}}', 'kimi'), /unknown variable/);
});

test('every /codex command that calls the broker selects the codex provider', () => {
  const dir = path.join(ROOT, 'plugins/codex/commands');
  for (const f of fs.readdirSync(dir)) {
    const md = fs.readFileSync(path.join(dir, f), 'utf-8');
    assert.match(md, new RegExp(`^name: codex:${f.replace(/\.md$/, '')}$`, 'm'), f);
    for (const call of md.match(/scripts\/broker\.mjs\\?"[^\n]*/g) || []) {
      assert.match(call, /broker\.mjs\\?" --provider codex /, `${f}: ${call}`);
    }
    assert.doesNotMatch(md, /\/kimi:/, `${f} must not point at /kimi commands`);
  }
});

test('the codex plugin is its own namespace sharing the kimi engine', () => {
  assert.equal(JSON.parse(read('plugins/codex/.claude-plugin/plugin.json')).name, 'codex');
  for (const d of ['scripts', 'roles', 'prompts', 'schemas']) {
    const link = path.join(ROOT, 'plugins/codex', d);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), `${d} is shared, not copied`);
    assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(ROOT, 'plugins/kimi', d)));
  }
  const hook = JSON.parse(read('plugins/codex/hooks/hooks.json')).hooks.Stop[0].hooks[0];
  assert.match(hook.command, /review-gate\.mjs" --provider codex$/);
  const market = JSON.parse(read('.claude-plugin/marketplace.json'));
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [['kimi', './plugins/kimi'], ['codex', './plugins/codex']]);
});
