#!/usr/bin/env node
/**
 * Zero-dependency lint for the plugin's .mjs sources:
 *   1. every file parses (`node --check`)
 *   2. no unused imports (named, default or namespace bindings)
 *   3. no dynamic `await import('node:...')` of a builtin — import it statically
 */
import { readdir, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function findMjsFiles(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
      await findMjsFiles(full, files);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      files.push(full);
    }
  }
  return files;
}

function checkFile(file) {
  return new Promise((resolve) => {
    const child = spawn('node', ['--check', file], { stdio: 'pipe' });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      resolve({ file, ok: code === 0, stderr });
    });
  });
}

const IMPORT_RE = /^import\s+([^'"]+?)\s+from\s+['"][^'"]+['"];?/gm;

/** Local binding names introduced by an import clause. */
export function importBindings(clause) {
  const names = [];
  let rest = clause.trim();
  const ns = rest.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
  if (ns) names.push(ns[1]);
  const braces = rest.match(/\{([^}]*)\}/);
  if (braces) {
    for (const part of braces[1].split(',')) {
      const p = part.trim();
      if (!p) continue;
      const m = p.match(/(?:[\w$]+\s+as\s+)?([A-Za-z_$][\w$]*)$/);
      if (m) names.push(m[1]);
    }
  }
  rest = rest.replace(/\{[^}]*\}/, '').replace(/\*\s+as\s+[\w$]+/, '');
  const def = rest.split(',')[0].trim();
  if (/^[A-Za-z_$][\w$]*$/.test(def)) names.push(def);
  return names;
}

export function lintSource(src) {
  const problems = [];
  const body = src.replace(IMPORT_RE, '');
  // Strip comments so a name mentioned only in prose still counts as unused.
  // Conservative: only comments that start a line, or a ` // ` tail comment —
  // never `/*` / `//` inside strings such as globs ('src/**/*.js') or URLs.
  const code = body
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\s\/\/\s.*$/gm, '');
  for (const m of src.matchAll(IMPORT_RE)) {
    for (const name of importBindings(m[1])) {
      // A preceding `.` is member access (`obj.name`), except a spread (`...name`).
      const re = new RegExp(`(^|[^\\w$.]|\\.\\.\\.)${name.replace(/\$/g, '\\$')}(?![\\w$])`);
      if (!re.test(code)) problems.push(`unused import "${name}"`);
    }
  }
  for (const m of src.matchAll(/await\s+import\(\s*['"](node:[\w/]+)['"]\s*\)/g)) {
    problems.push(`dynamic import of builtin ${m[1]} — use a static import`);
  }
  return problems;
}

async function main() {
  const files = await findMjsFiles(ROOT);
  let errors = 0;

  for (const { file, ok, stderr } of await Promise.all(files.map(checkFile))) {
    if (!ok) {
      console.error(`Syntax error in ${path.relative(ROOT, file)}: ${stderr.trim()}`);
      errors++;
    }
  }

  for (const file of files) {
    for (const problem of lintSource(await readFile(file, 'utf-8'))) {
      console.error(`${path.relative(ROOT, file)}: ${problem}`);
      errors++;
    }
  }

  if (errors === 0) {
    console.log(`✓ ${files.length} .mjs files parsed and linted`);
  } else {
    console.error(`✗ ${errors} lint problem(s)`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
