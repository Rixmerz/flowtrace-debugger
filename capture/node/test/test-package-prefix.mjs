/**
 * FLOWTRACE_PACKAGE_PREFIX is a path substring, or a comma-separated list of
 * them. The unit tests pin the matching rules; the process tests prove the CJS
 * hook and the ESM loader both honour a list, since each has its own copy of
 * the call site.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { matchesPrefix } from '../src/filter.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP = join(__dirname, '../src/bootstrap.mjs');

// ---------- the matching rules ----------

test('a single value is a plain substring, exactly as before lists existed', () => {
  assert.equal(matchesPrefix('/p/src/orders/a.js', '/p/src/orders'), true);
  assert.equal(matchesPrefix('/p/src/billing/a.js', '/p/src/orders'), false);
  assert.equal(matchesPrefix('/p/src/orders/a.js', 'orders'), true);
});

test('a list matches when any entry is contained in the path', () => {
  const list = '/p/a.js,/p/sub/b.js';
  assert.equal(matchesPrefix('/p/a.js', list), true);
  assert.equal(matchesPrefix('/p/sub/b.js', list), true);
  assert.equal(matchesPrefix('/p/c.js', list), false, 'a sibling that is not listed');
  assert.equal(matchesPrefix('/p/sub/other.js', list), false);
});

test('entries are trimmed and empty entries never match everything', () => {
  assert.equal(matchesPrefix('/p/a.js', ' /p/a.js , /p/b.js '), true);
  assert.equal(matchesPrefix('/p/zzz.js', '/p/a.js,,/p/b.js'), false, 'includes("") would match every path');
  assert.equal(matchesPrefix('/p/zzz.js', ','), false, 'a list with no entries matches nothing');
  assert.equal(matchesPrefix('/p/zzz.js', ' , '), false);
});

test('a comma inside a path is a separator, never part of an entry', () => {
  // Documented limit: there is no escape, so a path with a comma cannot be
  // named; it splits into "/p/a" and "b/x.js" and widens the filter. That is
  // why `flowtrace run --changed` refuses such a path instead of passing it on.
  assert.equal(matchesPrefix('/p/a,b/x.js', '/p/a,b/x.js'), true);
  assert.equal(matchesPrefix('/p/a-unrelated/z.js', '/p/a,b/x.js'), true, 'the first half alone now matches other files');
});

// ---------- the two hooks, in real processes ----------

/** A project with three sibling modules in one directory and a driver per module system. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'ft-prefix-'));
  mkdirSync(join(dir, 'sub'));
  const cjs = (name) => `function ${name}(x) { return { v: x }; }\nmodule.exports = { ${name} };\n`;
  const esm = (name) => `export function ${name}(x) { return { v: x }; }\n`;
  for (const [file, body] of Object.entries({
    'a.js': cjs('fa'), 'b.js': cjs('fb'), 'c.js': cjs('fc'),
    'sub/d.js': cjs('fd'),
    'main.cjs': "const { fa } = require('./a'); const { fb } = require('./b'); const { fc } = require('./c'); const { fd } = require('./sub/d');\nfa(1); fb(2); fc(3); fd(4);\n",
    'e.mjs': esm('fe'), 'f.mjs': esm('ff'), 'g.mjs': esm('fg'),
    'main.mjs': "import { fe } from './e.mjs'; import { ff } from './f.mjs'; import { fg } from './g.mjs';\nfe(1); ff(2); fg(3);\n",
  })) {
    writeFileSync(join(dir, file), body);
  }
  return dir;
}

let runs = 0;
function methodsTraced(dir, entry, prefix) {
  // The layers append to FLOWTRACE_OUTPUT, so each run needs its own file.
  const out = join(dir, `trace-${++runs}.jsonl`);
  const r = spawnSync(process.execPath, ['--import', `file://${BOOTSTRAP}`, entry], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, FLOWTRACE_OUTPUT: out, FLOWTRACE_PACKAGE_PREFIX: prefix, NODE_OPTIONS: '' },
  });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  if (!existsSync(out)) return [];
  const names = readFileSync(out, 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((e) => e.event === 'enter').map((e) => e.method);
  return [...new Set(names)].sort();
}

test('CJS hook: a list of files traces exactly those files, not their siblings', () => {
  const dir = scratch();
  try {
    assert.deepEqual(methodsTraced(dir, 'main.cjs', `${join(dir, 'a.js')},${join(dir, 'sub', 'd.js')}`), ['fa', 'fd']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CJS hook: a single value still selects by substring', () => {
  const dir = scratch();
  try {
    assert.deepEqual(methodsTraced(dir, 'main.cjs', join(dir, 'b.js')), ['fb']);
    assert.deepEqual(methodsTraced(dir, 'main.cjs', join(dir, 'sub') + '/'), ['fd']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM loader: a list of files traces exactly those files, not their siblings', () => {
  const dir = scratch();
  try {
    assert.deepEqual(methodsTraced(dir, 'main.mjs', `${join(dir, 'e.mjs')},${join(dir, 'g.mjs')}`), ['fe', 'fg']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ESM loader: a single value still selects by substring', () => {
  const dir = scratch();
  try {
    assert.deepEqual(methodsTraced(dir, 'main.mjs', join(dir, 'f.mjs')), ['ff']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
