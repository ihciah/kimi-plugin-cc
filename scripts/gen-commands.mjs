#!/usr/bin/env node
/**
 * Render the slash-command files of every provider plugin from ONE template
 * set (templates/commands/*.md), so /kimi:*, /codex:* and /zcode:* never drift apart.
 *
 *   node scripts/gen-commands.mjs           # (re)write plugins/<provider>/commands/*.md
 *   node scripts/gen-commands.mjs --check   # exit 1 if any generated file is stale
 *
 * Template syntax:
 *   {{name}}                         a per-provider variable (PROVIDERS below)
 *   {{#kimi}}…{{/kimi}}              kept only for that provider
 *   {{^kimi}}…{{/kimi}}              kept for every provider except that one
 * A section whose tags are each alone on their line swallows those lines, so
 * whole-line sections leave no blank lines behind; inline sections may sit
 * inside a line.
 */
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProvider } from '../plugins/kimi/scripts/lib/providers/index.mjs';
import { resolveEffort } from '../plugins/kimi/scripts/lib/effort.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATES_DIR = path.join(ROOT, 'templates', 'commands');

/** Default effort per mode, read from the effort policy so the docs never drift from it. */
function effortVars(providerName) {
  const provider = getProvider(providerName);
  const at = (mode) => resolveEffort({ mode, provider }).effort;
  return { crankEffort: at('crank'), reviewEffort: at('review'), exploreEffort: at('explore') };
}

export const PROVIDERS = {
  kimi: {
    dir: 'plugins/kimi/commands',
    vars: {
      provider: 'kimi',
      Agent: 'Kimi',
      AgentCli: 'Kimi Code',
      P: '',
      envPrefix: 'KIMI',
      effortLevels: 'low|medium|high|xhigh|max',
      ...effortVars('kimi'),
      exampleModel: 'kimi-code/k3',
      headless: '`kimi -p`',
      resumeCmd: '`kimi --session <id>`',
      readOnly: 'read-only by prompt contract',
      gateStateFile: 'review-gate.json',
    },
  },
  codex: {
    dir: 'plugins/codex/commands',
    vars: {
      provider: 'codex',
      Agent: 'Codex',
      AgentCli: 'Codex CLI',
      P: ' --provider codex',
      envPrefix: 'CODEX',
      effortLevels: 'none|minimal|low|medium|high|xhigh',
      ...effortVars('codex'),
      exampleModel: 'gpt-5-codex',
      headless: '`codex exec`',
      resumeCmd: '`codex exec resume <id>`',
      readOnly: "read-only, enforced by Codex's `read-only` sandbox",
      gateStateFile: 'review-gate-codex.json',
    },
  },
  // ZCode has no per-run --model/--effort: templates drop those parts with
  // {{^zcode}}…{{/zcode}}, so effortLevels, the *Effort defaults and exampleModel are absent
  // on purpose (a stray use fails generation).
  zcode: {
    dir: 'plugins/zcode/commands',
    vars: {
      provider: 'zcode',
      Agent: 'ZCode',
      AgentCli: 'ZCode CLI',
      P: ' --provider zcode',
      envPrefix: 'ZCODE',
      headless: '`zcode --prompt`',
      resumeCmd: '`zcode --resume <id>`',
      readOnly: "read-only, enforced by ZCode's `plan` permission mode",
      gateStateFile: 'review-gate-zcode.json',
    },
  },
};

// Whole-line sections (each tag alone on its line) swallow their own
// newlines; inline sections (`a{{^zcode}} b{{/zcode}} c`) keep the line intact.
const BLOCK_SECTION_RE = /^\{\{([#^])(\w+)\}\}\n([\s\S]*?)^\{\{\/\2\}\}\n/gm;
const INLINE_SECTION_RE = /\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/g;
const VAR_RE = /\{\{(\w+)\}\}/g;

/** Render one template for one provider. Unknown variables throw. */
export function renderTemplate(src, providerName, file = '<template>') {
  const { vars } = PROVIDERS[providerName];
  const keep = (_, op, name, body) => {
    if (!PROVIDERS[name]) throw new Error(`${file}: unknown section {{${op}${name}}}`);
    return (name === providerName) === (op === '#') ? body : '';
  };
  const sectioned = src.replace(BLOCK_SECTION_RE, keep).replace(INLINE_SECTION_RE, keep);
  const rendered = sectioned.replace(VAR_RE, (_, key) => {
    if (!(key in vars)) throw new Error(`${file}: unknown variable {{${key}}}`);
    return vars[key];
  });
  return withGeneratedNotice(rendered, file);
}

/** Mark the output as generated, right after the YAML frontmatter. */
function withGeneratedNotice(md, file) {
  const notice = `<!-- Generated from templates/commands/${file} by \`npm run gen:commands\` — edit the template, not this file. -->\n`;
  const m = md.match(/^---\n[\s\S]*?\n---\n/);
  return m ? `${m[0]}${notice}${md.slice(m[0].length)}` : `${notice}${md}`;
}

/** @returns {Promise<Map<string, string>>} repo-relative output path → content */
export async function renderAll() {
  const out = new Map();
  const files = (await readdir(TEMPLATES_DIR)).filter((f) => f.endsWith('.md')).sort();
  for (const file of files) {
    const src = await readFile(path.join(TEMPLATES_DIR, file), 'utf-8');
    for (const [name, target] of Object.entries(PROVIDERS)) {
      out.set(path.join(target.dir, file), renderTemplate(src, name, file));
    }
  }
  return out;
}

/** @returns {Promise<string[]>} generated files whose committed content differs */
export async function staleFiles() {
  const stale = [];
  for (const [rel, content] of await renderAll()) {
    let current = null;
    try {
      current = await readFile(path.join(ROOT, rel), 'utf-8');
    } catch { /* missing counts as stale */ }
    if (current !== content) stale.push(rel);
  }
  // A command file without a template would silently survive regeneration.
  const expected = new Set((await renderAll()).keys());
  for (const target of Object.values(PROVIDERS)) {
    let present = [];
    try {
      present = (await readdir(path.join(ROOT, target.dir))).filter((f) => f.endsWith('.md'));
    } catch { /* dir missing — reported above */ }
    for (const f of present) {
      const rel = path.join(target.dir, f);
      if (!expected.has(rel)) stale.push(`${rel} (no template)`);
    }
  }
  return stale;
}

async function main() {
  if (process.argv.includes('--check')) {
    const stale = await staleFiles();
    if (stale.length) {
      console.error(`Stale generated command files (run npm run gen:commands):\n  ${stale.join('\n  ')}`);
      process.exit(1);
    }
    console.log('✓ generated command files are up to date');
    return;
  }
  for (const [rel, content] of await renderAll()) {
    await mkdir(path.dirname(path.join(ROOT, rel)), { recursive: true });
    await writeFile(path.join(ROOT, rel), content);
  }
  console.log(`✓ rendered ${(await renderAll()).size} command files`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
