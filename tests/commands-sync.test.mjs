// Every provider plugin's command set is generated from one template set, and
// every plugin other than kimi shares the kimi plugin's engine.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { staleFiles, renderTemplate, PROVIDERS } from '../scripts/gen-commands.mjs';
import { providerNames, DEFAULT_PROVIDER } from '../plugins/kimi/scripts/lib/providers/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const SHARED_PLUGINS = providerNames().filter((name) => name !== DEFAULT_PROVIDER);

test('generated command files match templates/commands', async () => {
  assert.deepEqual(await staleFiles(), [], 'run npm run gen:commands');
});

test('every registered provider has a generated command set', () => {
  assert.deepEqual(Object.keys(PROVIDERS), providerNames());
});

test('template sections and variables render per provider', () => {
  const src = 'a {{Agent}}\n{{#kimi}}\nK\n{{/kimi}}\n{{^kimi}}\nnot-K\n{{/kimi}}\nz{{P}}\n';
  assert.match(renderTemplate(src, 'kimi'), /a Kimi\nK\nz\n$/);
  assert.match(renderTemplate(src, 'codex'), /a Codex\nnot-K\nz --provider codex\n$/);
  assert.throws(() => renderTemplate('{{nope}}', 'kimi'), /unknown variable/);
});

test('inline sections keep their line; whole-line sections drop theirs', () => {
  const src = 'hint: [--a]{{^zcode}} [--model <m>]{{/zcode}}\nnext\n{{^zcode}}\nonly-others\n{{/zcode}}\nend\n';
  assert.match(renderTemplate(src, 'kimi'), /hint: \[--a\] \[--model <m>\]\nnext\nonly-others\nend\n$/);
  assert.match(renderTemplate(src, 'zcode'), /hint: \[--a\]\nnext\nend\n$/);
});

for (const name of SHARED_PLUGINS) {
  test(`every /${name} command that calls the broker selects the ${name} provider`, () => {
    const dir = path.join(ROOT, 'plugins', name, 'commands');
    for (const f of fs.readdirSync(dir)) {
      const md = fs.readFileSync(path.join(dir, f), 'utf-8');
      assert.match(md, new RegExp(`^name: ${name}:${f.replace(/\.md$/, '')}$`, 'm'), f);
      for (const call of md.match(/scripts\/broker\.mjs\\?"[^\n]*/g) || []) {
        assert.match(call, new RegExp(`broker\\.mjs\\\\?" --provider ${name} `), `${f}: ${call}`);
      }
      assert.doesNotMatch(md, /\/kimi:/, `${f} must not point at /kimi commands`);
    }
  });

  test(`the ${name} plugin is its own namespace sharing the kimi engine`, () => {
    assert.equal(JSON.parse(read(`plugins/${name}/.claude-plugin/plugin.json`)).name, name);
    for (const d of ['scripts', 'roles', 'prompts', 'schemas']) {
      const link = path.join(ROOT, 'plugins', name, d);
      assert.ok(fs.lstatSync(link).isSymbolicLink(), `${d} is shared, not copied`);
      assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(ROOT, 'plugins/kimi', d)));
    }
    const hook = JSON.parse(read(`plugins/${name}/hooks/hooks.json`)).hooks.Stop[0].hooks[0];
    assert.match(hook.command, new RegExp(`review-gate\\.mjs" --provider ${name}$`));
  });
}

test('the marketplace lists one plugin per provider', () => {
  const market = JSON.parse(read('.claude-plugin/marketplace.json'));
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), providerNames().map((n) => [n, `./plugins/${n}`]));
});

test('/zcode commands never offer --model or --effort (ZCode has no per-run switch)', () => {
  const dir = path.join(ROOT, 'plugins/zcode/commands');
  for (const f of fs.readdirSync(dir)) {
    const md = fs.readFileSync(path.join(dir, f), 'utf-8');
    assert.doesNotMatch(md, /\[--model <model>\]|\[--effort /, f);
  }
});
