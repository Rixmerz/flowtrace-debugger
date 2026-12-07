/**
 * `flowtrace check` — records a baseline, then compares every later run with it.
 * Real runs of the Node capture layer on small projects in a temp directory,
 * through the real bin: the pieces `check` ties together (run, diff, the
 * baseline directory) are exactly what a unit test would have to fake.
 *
 * Run: node test/test-check.js
 */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const BIN = path.resolve(__dirname, '../bin/flowtrace.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtrace-check-'));

/** A Node project whose behaviour the test edits by rewriting app.js. */
function project(source) {
  const d = fs.mkdtempSync(path.join(TMP, 'p-'));
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'app' }));
  fs.writeFileSync(path.join(d, 'app.js'), source);
  return d;
}

const APP = (factor) => `
function price(n) { return { total: n * ${factor} }; }
function main() { return price(21); }
main();
`;

function check(cwd, args = [], command = ['node', 'app.js']) {
  const r = spawnSync(process.execPath, [BIN, 'check', '--lang', 'node', ...args, '--', ...command], {
    cwd, encoding: 'utf-8', timeout: 60000,
    env: { ...process.env, NODE_OPTIONS: '', NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  return { code: r.status, out: r.stdout.trimEnd(), err: r.stderr };
}

const baselines = (cwd) => {
  const dir = path.join(cwd, '.flowtrace', 'baselines');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const lines = (s) => s.split('\n').filter(Boolean);

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('first run with no baseline records it: one line, exit 0, nothing outside .flowtrace/', () => {
  const d = project(APP(2));
  const r = check(d);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(lines(r.out).length, 1, r.out);
  assert.match(r.out, /baseline grabada/);
  assert.deepEqual(fs.readdirSync(d).sort(), ['.flowtrace', 'app.js', 'package.json']);
  assert.equal(baselines(d).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.current.jsonl')).length, 1);
});

test('unchanged behaviour: one line, exit 0', () => {
  const d = project(APP(2));
  check(d);
  const r = check(d);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(lines(r.out).length, 1, r.out);
  assert.match(r.out, /sin cambios/);
});

test('changed behaviour: exit 1, and the line names the call and the value', () => {
  const d = project(APP(2));
  check(d);
  fs.writeFileSync(path.join(d, 'app.js'), APP(3));
  const r = check(d);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /DIFERENTE/);
  assert.match(r.out, /app\.price/);
  assert.match(r.out, /result\.value\.total: 42 → 63/);
});

test('differences are capped at --limit with a count of the rest', () => {
  const many = (n) => `
function leaf(i) { return { i, v: ${n} }; }
function main() { for (let i = 0; i < 12; i++) leaf(i); }
main();
`;
  const d = project(many(1));
  check(d);
  fs.writeFileSync(path.join(d, 'app.js'), many(2));
  const r = check(d, ['--limit', '3']);
  assert.equal(r.code, 1, r.out + r.err);
  const diffLines = lines(r.out).filter((l) => l.startsWith('  *'));
  assert.equal(diffLines.length, 3, r.out);
  assert.match(r.out, /… y 9 más/);
  assert.match(r.out, /flowtrace diff /, 'points at the full comparison');
  const dflt = check(d);
  assert.equal(lines(dflt.out).filter((l) => l.startsWith('  *')).length, 5, 'the default cap is 5');
  assert.match(dflt.out, /… y 7 más/);
});

test('--update replaces the baseline; the next check is unchanged', () => {
  const d = project(APP(2));
  check(d);
  fs.writeFileSync(path.join(d, 'app.js'), APP(3));
  assert.equal(check(d).code, 1);
  const u = check(d, ['--update']);
  assert.equal(u.code, 0, u.out + u.err);
  assert.match(u.out, /baseline actualizada/);
  assert.equal(check(d).code, 0);
});

test('a command that fails is exit 2 and leaves the baseline untouched', () => {
  const d = project(APP(2));
  check(d);
  const file = baselines(d).find((f) => f.endsWith('.jsonl') && !f.endsWith('.current.jsonl'));
  const before = fs.readFileSync(path.join(d, '.flowtrace', 'baselines', file), 'utf-8');
  fs.writeFileSync(path.join(d, 'app.js'), `${APP(2)}\nthrow new Error('boom');\n`);
  const r = check(d);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /terminó con código 1/);
  assert.match(r.out, /boom/, 'the tail of the failed command is shown');
  assert.equal(fs.readFileSync(path.join(d, '.flowtrace', 'baselines', file), 'utf-8'), before);
  assert.equal(check(d, ['--update']).code, 2, '--update does not record a failed run either');
  assert.equal(fs.readFileSync(path.join(d, '.flowtrace', 'baselines', file), 'utf-8'), before);
});

test('a command that fails inside traced code is explained by the trace summary: first error and call path', () => {
  const d = project(`
function parse(n) { if (n > 1) throw new Error('bad value ' + n); return n; }
function main() { return parse(5); }
main();
`);
  const r = check(d);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /terminó con código 1/);
  assert.match(r.out, /primer error: Error: bad value 5/);
  assert.match(r.out, /app\.main/);
  assert.match(r.out, /app\.parse {2}\{"n":5\}/);
  assert.ok(lines(r.out).length <= 1 + 7, 'the summary is capped');
  assert.deepEqual(baselines(d).filter((f) => !f.endsWith('.current.jsonl')), []);
});

test('a failing first run records nothing', () => {
  const d = project(`${APP(2)}\nthrow new Error('boom');\n`);
  assert.equal(check(d).code, 2);
  assert.deepEqual(baselines(d).filter((f) => !f.endsWith('.current.jsonl')), []);
});

test('an empty trace is exit 2, never a recorded or "unchanged" result', () => {
  const d = project(APP(2));
  const r = check(d, ['--package-prefix', '/nowhere/at/all']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /vacía/);
  assert.deepEqual(baselines(d).filter((f) => !f.endsWith('.current.jsonl')), []);
});

test('values diff already normalises stay normalised between runs', () => {
  const volatile = `
function render(o) { return { text: o }; }
render('<Widget object at 0x7f' + Math.floor(Math.random() * 2 ** 40).toString(16).padStart(10, '1') + '>');
render('Order@' + Math.floor(Math.random() * 2 ** 32).toString(16).padStart(8, '1'));
`;
  const d = project(volatile);
  check(d);
  for (let i = 0; i < 3; i++) {
    const r = check(d);
    assert.equal(r.code, 0, r.out + r.err);
  }
  assert.equal(check(d, ['--no-normalize-addresses']).code, 1, 'the flag is what made the difference');
});

test('checks of different commands coexist; --name pins one, and a bad name is exit 2', () => {
  const d = project(APP(2));
  fs.writeFileSync(path.join(d, 'other.js'), APP(5));
  check(d);
  check(d, [], ['node', 'other.js']);
  check(d, ['--name', 'pinned']);
  const kept = baselines(d).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.current.jsonl'));
  assert.equal(kept.length, 3, kept.join(', '));
  assert.ok(kept.includes('pinned.jsonl'));
  fs.writeFileSync(path.join(d, 'app.js'), APP(3));
  assert.equal(check(d).code, 1);
  assert.equal(check(d, [], ['node', 'other.js']).code, 0, 'the other check is unaffected');
  assert.equal(check(d, ['--name', '../escape']).code, 2);
});

test('--ignore-key reaches the comparison', () => {
  const d = project(APP(2));
  check(d);
  fs.writeFileSync(path.join(d, 'app.js'), APP(3));
  assert.equal(check(d).code, 1);
  assert.equal(check(d, ['--ignore-key', 'total']).code, 0);
});

test('an incomplete comparison is exit 2, not "unchanged"', () => {
  const d = project(APP(2));
  check(d);
  const r = check(d, ['--max-spans', '1']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /incompleta/);
});

test('usage errors are exit 2: no command, an unknown option', () => {
  const d = project(APP(2));
  const none = spawnSync(process.execPath, [BIN, 'check'], { cwd: d, encoding: 'utf-8' });
  assert.equal(none.status, 2);
  assert.match(none.stdout, /falta el comando/);
  assert.equal(check(d, ['--bogus']).code, 2);
});

test('the baseline key is stable, depends on the command and the directory, and --name replaces it', () => {
  const { _baselineKey: key } = require('../lib/commands/check');
  const a = key({ argv: ['node', 'a.js'], relCwd: '.' });
  assert.equal(a, key({ argv: ['node', 'a.js'], relCwd: '.' }));
  assert.notEqual(a, key({ argv: ['node', 'b.js'], relCwd: '.' }));
  assert.notEqual(a, key({ argv: ['node', 'a.js'], relCwd: 'sub' }));
  assert.match(a, /^node-a-js-[0-9a-f]{10}$/);
  assert.equal(key({ name: 'checkout', argv: ['x'], relCwd: '.' }), 'checkout');
});

test('check is listed in --help', () => {
  const r = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf-8' });
  assert.match(r.stdout, /\bcheck\b/);
});

let pass = 0, fail = 0;
for (const { name, fn } of tests) {
  try { fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message.split('\n').join('\n       ')}`); }
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
