/**
 * `flowtrace summary` — the first error, its call path, a hard line cap and
 * counts for what is left out. Hand-written traces, through the real bin.
 *
 * Run: node test/test-summary.js
 */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const BIN = path.resolve(__dirname, '../bin/flowtrace.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtrace-summary-'));

function summary(args, cwd = TMP) {
  const r = spawnSync(process.execPath, [BIN, 'summary', ...args], { cwd, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout.trimEnd(), err: r.stderr, lines: r.stdout.split('\n').filter(Boolean) };
}

let seq = 0;
/**
 * A chain of `depth` nested calls m0 > m1 > ..., the innermost failing, then
 * (optionally) a second failing leaf under the root. Every caller of a failing
 * call exits with the error too, as an exception unwinding does.
 */
function write(name, { depth = 4, secondError = null, noError = false, lines = [] } = {}) {
  const ev = (e) => JSON.stringify({ ts: 1, trace_id: 'a'.repeat(32), thread: 'main', lang: 'node', module: 'app', class: '', visibility: 'public', depth: 0, ...e });
  const id = (n) => String(++seq * 100000 + n).padStart(16, '0');
  const out = [];
  const spans = Array.from({ length: depth }, (_, i) => id(i));
  spans.forEach((s, i) => out.push(ev({
    event: 'enter', span_id: s, parent_id: i ? spans[i - 1] : null, method: `m${i}`, depth: i,
    args: i === depth - 1 ? { n: 5 } : { payload: 'x'.repeat(300), i }, file: `src/m${i}.js`, line: 10 + i,
  })));
  const err = noError ? {} : { error: { type: 'RangeError', msg: 'bad value 5', stack: ['a', 'b'] } };
  for (let i = depth - 1; i >= 0; i--) out.push(ev({ event: 'exit', span_id: spans[i], parent_id: i ? spans[i - 1] : null, method: `m${i}`, result: {}, duration_ns: 1, ...err }));
  if (secondError) {
    const s = id(99);
    out.push(ev({ event: 'enter', span_id: s, parent_id: null, method: 'other', args: {} }));
    out.push(ev({ event: 'exit', span_id: s, parent_id: null, method: 'other', result: {}, error: { type: secondError, msg: 'again' } }));
  }
  out.push(...lines);
  const file = path.join(TMP, name);
  fs.writeFileSync(file, out.join('\n') + '\n');
  return file;
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('names the first error, where it happened and the path from the root', () => {
  const r = summary([write('a.jsonl')]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /a\.jsonl: 4 spans, 1 trace_id, 1 error\(es\) en 4 span\(s\) con error/);
  assert.match(r.out, /primer error: RangeError: bad value 5/);
  assert.match(r.out, /en app\.m3 \(src\/m3\.js:13\), trace aaaaaaaa/);
  assert.match(r.out, /camino: 4 llamada\(s\)/);
  const frames = r.lines.filter((l) => /^ {2}\d\. /.test(l));
  assert.deepEqual(frames.map((l) => l.match(/\d\. (\S+)/)[1]), ['app.m0', 'app.m1', 'app.m2', 'app.m3']);
  assert.match(frames[3], /\{"n":5\}$/);
});

test('arguments are trimmed to one short line; empty ones are left out', () => {
  const r = summary([write('args.jsonl', { depth: 3 })]);
  const frames = r.lines.filter((l) => /^ {2}\d\. /.test(l));
  assert.ok(frames.every((l) => l.length < 130), frames.join('\n'));
  assert.match(frames[0], /…$/);
  assert.ok(!r.out.includes('x'.repeat(100)));
});

test('the line cap is hard at every size, and the failing call always survives it', () => {
  const file = write('deep.jsonl', { depth: 40, secondError: 'KeyError' });
  for (const n of [5, 6, 8, 12, 30]) {
    const r = summary([file, '--lines', String(n)]);
    assert.ok(r.lines.length <= n, `--lines ${n} gave ${r.lines.length}`);
    assert.match(r.out, /app\.m39 {2}\{"n":5\}/, `--lines ${n}: the failing call is shown`);
    assert.match(r.out, /primer error/);
  }
});

test('what the cap leaves out is counted, not silently dropped', () => {
  const file = write('omit.jsonl', { depth: 40, secondError: 'KeyError' });
  const r = summary([file, '--lines', '9']);
  assert.match(r.out, /… \d+ llamada\(s\) intermedias omitidas/);
  const omitted = Number(r.out.match(/… (\d+) llamada/)[1]);
  const shown = r.lines.filter((l) => /^ {2}\d+\. /.test(l)).length;
  assert.equal(omitted + shown, 40, 'omitted + shown is the whole path');
  assert.match(r.out, /otros errores: 1 — KeyError×1/);
  const tight = summary([file, '--lines', '5']);
  assert.match(tight.out, /solo las últimas 1/);
});

test('a failure that unwinds through its callers is one error, not one per caller', () => {
  const r = summary([write('unwind.jsonl', { depth: 6 })]);
  assert.match(r.out, /1 error\(es\) en 6 span\(s\) con error/);
  assert.ok(!/otros errores/.test(r.out));
});

test('a trace without errors still answers: roots and most-called methods, with counts', () => {
  const r = summary([write('ok.jsonl', { depth: 3, noError: true })]);
  assert.equal(r.code, 0);
  assert.match(r.out, /sin errores/);
  assert.match(r.out, /raíces: m0×1|raíces: app\.m0×1/);
  assert.match(r.out, /más llamadas: app\.m0×1, app\.m1×1, app\.m2×1/);
});

test('spans that never exit are counted (the process died inside them)', () => {
  const r = summary([write('open.jsonl', { depth: 2, noError: true, lines: [JSON.stringify({ event: 'enter', span_id: 'f'.repeat(16), parent_id: null, trace_id: 'a'.repeat(32), method: 'hung', args: {} })] })]);
  assert.match(r.out, /1 sin cerrar/);
});

test('with no file it takes the newest trace in .flowtrace/', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'proj-'));
  fs.mkdirSync(path.join(d, '.flowtrace'));
  const older = write('older.jsonl', { depth: 2 });
  const newer = write('newer.jsonl', { depth: 3, noError: true });
  fs.copyFileSync(older, path.join(d, '.flowtrace', 'a.jsonl'));
  fs.copyFileSync(newer, path.join(d, '.flowtrace', 'b.jsonl'));
  fs.utimesSync(path.join(d, '.flowtrace', 'a.jsonl'), new Date(1e12), new Date(1e12));
  fs.utimesSync(path.join(d, '.flowtrace', 'b.jsonl'), new Date(2e12), new Date(2e12));
  assert.match(summary([], d).out, /^b\.jsonl: 3 spans/);
  assert.equal(summary([], fs.mkdtempSync(path.join(TMP, 'empty-'))).code, 2);
});

test('missing file, a file with no v2 events, a bad --lines: exit 2 with one line', () => {
  const junk = path.join(TMP, 'junk.jsonl');
  fs.writeFileSync(junk, 'not json\n{"timestamp":1,"event":"ENTER"}\n');
  for (const args of [['nope.jsonl'], [junk], [write('x.jsonl'), '--lines', '2'], [write('y.jsonl'), '--lines', 'abc']]) {
    const r = summary(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.lines.length, 1, r.out);
  }
});

test('a large trace (200,000 spans) is summarised, one pass', () => {
  const file = path.join(TMP, 'big.jsonl');
  const rows = [];
  for (let i = 0; i < 200000; i++) {
    const s = String(i + 1).padStart(16, '0');
    rows.push(JSON.stringify({ event: 'enter', span_id: s, parent_id: null, trace_id: 'b'.repeat(32), module: 'app', method: i % 2 ? 'odd' : 'even', args: { i } }));
    rows.push(JSON.stringify({ event: 'exit', span_id: s, parent_id: null, trace_id: 'b'.repeat(32), module: 'app', method: 'm', result: {}, ...(i === 150000 ? { error: { type: 'Boom', msg: 'late' } } : {}) }));
  }
  fs.writeFileSync(file, rows.join('\n') + '\n');
  const t = Date.now();
  const r = summary([file]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /200000 spans, 1 trace_id, 1 error\(es\)/);
  assert.match(r.out, /primer error: Boom: late/);
  assert.ok(Date.now() - t < 20000);
});

test('summary is listed in --help', () => {
  assert.match(spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf-8' }).stdout, /\bsummary\b/);
});

let pass = 0, fail = 0;
for (const { name, fn } of tests) {
  try { fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message.split('\n').join('\n       ')}`); }
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
