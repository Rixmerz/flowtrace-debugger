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

// ---------- the command's exit code ----------

/** APP(factor) that ends with the given exit code, after tracing as usual. */
const APP_EXIT = (code, factor = 2) => `${APP(factor)}\nprocess.exitCode = ${code};\n`;
const metaOf = (cwd) => {
  const dir = path.join(cwd, '.flowtrace', 'baselines');
  const file = fs.readdirSync(dir).find((f) => f.endsWith('.json'));
  return { file: path.join(dir, file), json: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) };
};

test('--allow-exit: a listed non-zero code is recorded, then compared like any run', () => {
  const d = project(APP_EXIT(1));
  const first = check(d, ['--allow-exit', '1']);
  assert.equal(first.code, 0, first.out + first.err);
  assert.match(first.out, /baseline grabada.*el comando salió con código 1/);
  assert.equal(metaOf(d).json.exitCode, 1);
  const same = check(d, ['--allow-exit', '1']);
  assert.equal(same.code, 0, same.out + same.err);
  assert.equal(lines(same.out).length, 1, same.out);
  assert.match(same.out, /sin cambios \(\d+ spans; código de salida 1\)/);
  fs.writeFileSync(path.join(d, 'app.js'), APP_EXIT(1, 3));
  const diff = check(d, ['--allow-exit', '1']);
  assert.equal(diff.code, 1, diff.out + diff.err);
  assert.match(diff.out, /result\.value\.total: 42 → 63/);
  assert.ok(!/código de salida:/.test(diff.out), 'same exit code, so no exit-code difference');
});

test('--allow-exit takes a list; any listed code passes and any other still does not', () => {
  const d = project(APP_EXIT(3));
  assert.equal(check(d, ['--allow-exit', '1,3']).code, 0);
  assert.equal(check(d, ['--allow-exit', ' 1 , 3 ']).code, 0, 'spaces around entries are fine');
  assert.equal(check(d, ['--allow-exit', '0,3']).code, 0, 'listing 0 is harmless');
  assert.equal(check(d, ['--allow-exit', '1,2']).code, 2, 'a list that leaves out 3');
});

test('the exit code is compared: 0 -> 1 (allowed) is a difference even when every call is the same', () => {
  const d = project(APP_EXIT(0));
  assert.equal(check(d).code, 0);
  fs.writeFileSync(path.join(d, 'app.js'), APP_EXIT(1));
  const r = check(d, ['--allow-exit', '1']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(lines(r.out).length, 2, r.out);
  assert.match(r.out, /DIFERENTE \(1 diferencia/);
  assert.match(r.out, /! código de salida: 0 → 1/);
  // The baseline is not replaced by a run that differed; --update accepts it.
  assert.equal(metaOf(d).json.exitCode, 0);
  assert.equal(check(d, ['--allow-exit', '1', '--update']).code, 0);
  assert.equal(metaOf(d).json.exitCode, 1);
  assert.equal(check(d, ['--allow-exit', '1']).code, 0);
});

test('the exit code is compared the other way too: 1 -> 0 is a difference', () => {
  const d = project(APP_EXIT(1));
  assert.equal(check(d, ['--allow-exit', '1']).code, 0);
  fs.writeFileSync(path.join(d, 'app.js'), APP_EXIT(0));
  const r = check(d, ['--allow-exit', '1']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /! código de salida: 1 → 0/);
});

test('an exit-code difference and call differences are reported together, the exit code first and never cut by --limit', () => {
  const d = project(APP_EXIT(0));
  check(d);
  fs.writeFileSync(path.join(d, 'app.js'), APP_EXIT(1, 3));
  const calls = check(d, ['--allow-exit', '1', '--limit', '9']);
  const callLines = lines(calls.out).filter((l) => l.startsWith('  *')).length;
  assert.ok(callLines >= 2, calls.out);
  const r = check(d, ['--allow-exit', '1', '--limit', '1']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, new RegExp(`DIFERENTE \\(${callLines + 1} diferencia`), 'the exit code counts as one more');
  assert.equal(lines(r.out)[1].trim(), '! código de salida: 0 → 1');
  assert.equal(lines(r.out).length, 3, 'one line shown, then the count of the rest');
  assert.match(r.out, new RegExp(`… y ${callLines} más`));
});

test('a code the list does not name is still exit 2, with the summary, and the baseline is untouched', () => {
  const d = project(APP(2));
  check(d);
  const before = metaOf(d).json;
  fs.writeFileSync(path.join(d, 'app.js'), APP_EXIT(3));
  const r = check(d, ['--allow-exit', '1,2']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /terminó con código 3; no se compara/);
  assert.deepEqual(metaOf(d).json, before);
  const none = check(d);
  assert.equal(none.code, 2, 'and without the option, as before');
  assert.match(none.out, /terminó con código 3.*--allow-exit 3/, 'the message names the way out');
});

test('a failing run recorded as the first run stays unrecorded unless its code is listed', () => {
  const d = project(APP_EXIT(1));
  assert.equal(check(d).code, 2);
  assert.deepEqual(baselines(d).filter((f) => !f.endsWith('.current.jsonl')), []);
});

test('a baseline recorded before exit codes were stored is "unknown", not a difference', () => {
  const d = project(APP_EXIT(0));
  check(d);
  const { file, json } = metaOf(d);
  delete json.exitCode;
  fs.writeFileSync(file, JSON.stringify(json));
  assert.equal(check(d).code, 0, 'exit 0 against an unknown code');
  fs.writeFileSync(path.join(d, 'app.js'), APP_EXIT(1));
  const r = check(d, ['--allow-exit', '1']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!/DIFERENTE/.test(r.out), r.out);
  fs.rmSync(file);
  assert.equal(check(d, ['--allow-exit', '1']).code, 0, 'no metadata file at all is unknown too');
  fs.writeFileSync(file, '{ not json');
  assert.equal(check(d, ['--allow-exit', '1']).code, 0, 'and so is a corrupt one');
});

test('a default run records the exit code 0 in the baseline metadata', () => {
  const d = project(APP(2));
  check(d);
  assert.equal(metaOf(d).json.exitCode, 0);
});

test('a malformed --allow-exit is a usage error: exit 2, one line, nothing run or recorded', () => {
  for (const bad of ['', 'x', '1,', ',1', '1,,3', '1;3', '-1', '1.5', '256', '1000', '0x1', 'one']) {
    const d = project(`${APP(2)}\nrequire('fs').writeFileSync('ran.txt', 'x');\n`);
    const r = check(d, ['--allow-exit', bad]);
    assert.equal(r.code, 2, `"${bad}": ${r.out}${r.err}`);
    assert.equal(lines(r.out).length, 1, `"${bad}": ${r.out}`);
    assert.match(r.out, /--allow-exit: se esperaba una lista de códigos de salida/);
    assert.ok(!fs.existsSync(path.join(d, 'ran.txt')), `"${bad}": the command must not run`);
    assert.ok(!fs.existsSync(path.join(d, '.flowtrace')), `"${bad}": nothing recorded`);
  }
  const d = project(APP(2));
  const missing = spawnSync(process.execPath, [BIN, 'check', '--lang', 'node', '--', 'node', 'app.js', '--allow-exit'], { cwd: d, encoding: 'utf-8' });
  assert.equal(missing.status, 0, 'after `--` it belongs to the command, not to check');
  const noValue = spawnSync(process.execPath, [BIN, 'check', '--allow-exit'], { cwd: d, encoding: 'utf-8' });
  assert.equal(noValue.status, 2, 'the option without a value is commander\'s usage error, also 2');
});

test('parseAllowExit: sorted, de-duplicated integers, or an error', () => {
  const { _parseAllowExit: parse } = require('../lib/commands/check');
  assert.deepEqual(parse(undefined), []);
  assert.deepEqual(parse('3,1,3'), [1, 3]);
  assert.deepEqual(parse('255'), [255]);
  assert.throws(() => parse('256'), /--allow-exit/);
  assert.throws(() => parse(true), /--allow-exit/);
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
