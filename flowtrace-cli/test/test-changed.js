/**
 * `--changed`: the git diff becomes the capture layer's own filter, for
 * `flowtrace run` and `flowtrace check`. Real runs on throwaway git
 * repositories; the unit tests pin the filter each runtime gets.
 *
 * Run: node test/test-changed.js
 */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const BIN = path.resolve(__dirname, '../bin/flowtrace.js');
const changed = require('../lib/changed');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtrace-changed-'));
const ENV = { ...process.env, NODE_OPTIONS: '', NO_COLOR: '1', FORCE_COLOR: '0' };

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const lines = (s) => s.split('\n').filter(Boolean);

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf-8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** A committed repository holding `files` ({ relative path: content }). */
function repo(files, dirPrefix = 'r-') {
  const d = fs.mkdtempSync(path.join(TMP, dirPrefix));
  git(d, 'init', '-q');
  write(d, files);
  git(d, 'add', '-A');
  git(d, 'commit', '-qm', 'init');
  return d;
}
function write(d, files) {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), content);
  }
}

const NODE_FILES = {
  'package.json': '{"name":"app"}',
  'README.md': '# app\n',
  'main.js': "const { price } = require('./lib');\nconst { tax } = require('./other');\nprice(2); tax(3);\n",
  'lib.js': 'function price(n) { return { total: n * 2 }; }\nmodule.exports = { price };\n',
  'other.js': 'function tax(n) { return { tax: n * 0.1 }; }\nmodule.exports = { tax };\n',
};

function run(cwd, args, command = ['node', 'main.js']) {
  const r = spawnSync(process.execPath, [BIN, 'run', '--lang', 'node', ...args, '--', ...command], { cwd, encoding: 'utf-8', timeout: 60000, env: ENV });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function check(cwd, args, command = ['node', 'main.js'], lang = 'node') {
  const r = spawnSync(process.execPath, [BIN, 'check', '--lang', lang, ...args, '--', ...command], { cwd, encoding: 'utf-8', timeout: 60000, env: ENV });
  return { code: r.status, out: r.stdout.trimEnd(), err: r.stderr };
}
const events = (file) => lines(fs.readFileSync(file, 'utf-8')).map((l) => JSON.parse(l));
const filesIn = (file) => [...new Set(events(file).filter((e) => e.event === 'enter').map((e) => e.file))].sort();

// ---------- the file list ----------

test('listChangedFiles: tracked, staged and untracked count; deleted, .flowtrace/ and other repos do not', () => {
  const d = repo({ ...NODE_FILES, 'gone.js': 'x', 'sub/inner.js': 'y' });
  write(d, { 'lib.js': '// edited\n', 'staged.js': 'a', 'fresh.js': 'b', '.flowtrace/baselines/x.jsonl': '{}' });
  git(d, 'add', 'staged.js');
  fs.rmSync(path.join(d, 'gone.js'));
  assert.deepEqual(changed.listChangedFiles(d), ['fresh.js', 'lib.js', 'staged.js']);
  assert.deepEqual(changed.listChangedFiles(path.join(d, 'sub')), [], 'relative to a subdirectory, and only below it');
});

test('listChangedFiles: an explicit ref, a bad ref and a non-repository', () => {
  const d = repo(NODE_FILES);
  write(d, { 'lib.js': '// edited\n' });
  git(d, 'commit', '-qam', 'second');
  assert.deepEqual(changed.listChangedFiles(d), []);
  assert.deepEqual(changed.listChangedFiles(d, 'HEAD~1'), ['lib.js']);
  assert.throws(() => changed.listChangedFiles(d, 'no-such-ref'), changed.ChangedError);
  const plain = fs.mkdtempSync(path.join(TMP, 'plain-'));
  assert.throws(() => changed.listChangedFiles(plain), (e) => e instanceof changed.ChangedError && /--changed/.test(e.message));
});

// ---------- the filter each runtime gets ----------

test('node: the filter is the exact list of changed files, wherever they sit', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'n-'));
  const one = changed.scopeFor('node', ['src/a.js', 'README.md'], d);
  assert.equal(one.prefix, path.join(d, 'src', 'a.js'));
  assert.deepEqual(one.files, ['src/a.js']);
  const two = changed.scopeFor('ts', ['src/orders/a.ts', 'src/orders/deep/b.tsx'], d);
  assert.equal(two.prefix, [path.join(d, 'src', 'orders', 'a.ts'), path.join(d, 'src', 'orders', 'deep', 'b.tsx')].join(','));
  assert.equal(two.note, null, 'no common-directory fallback to explain any more');
  // What used to be refused: files in different directories, and in the root.
  assert.equal(changed.scopeFor('node', ['src/a.js', 'test/b.js'], d).prefix, [path.join(d, 'src', 'a.js'), path.join(d, 'test', 'b.js')].join(','));
  const flat = changed.scopeFor('node', ['a.js', 'b.js'], d);
  assert.equal(flat.prefix, [path.join(d, 'a.js'), path.join(d, 'b.js')].join(','));
  assert.deepEqual(flat.files, ['a.js', 'b.js']);
  assert.deepEqual(changed.scopeFor('node', ['README.md', 'node_modules/x/i.js', 'a.py'], d), { none: true });
});

test('node: a path with a comma is refused with the reason, never split; so is a project directory with one', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'n-'));
  assert.throws(() => changed.scopeFor('node', ['a.js', 'we,ird.js'], d), (e) => e instanceof changed.ChangedError && /coma/.test(e.message) && e.message.includes('we,ird.js'));
  assert.throws(() => changed.scopeFor('ts', ['a.ts', 'dir,x/b.ts'], d), changed.ChangedError);
  const withComma = fs.mkdtempSync(path.join(TMP, 'c,'));
  assert.throws(() => changed.scopeFor('node', ['a.js'], withComma), /coma/, 'the layer matches the absolute path, so a comma in the project directory counts');
  assert.deepEqual(changed.scopeFor('node', ['README.md', 'we,ird.txt'], d), { none: true }, 'a non-source file with a comma is not traced, so it is not an error');
});

test('python: one module per file, packages from __init__.py, an __init__ selects its package', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'py-'));
  write(d, { 'pkg/__init__.py': '', 'pkg/sub/__init__.py': '', 'pkg/sub/mod.py': '', 'pkg/top.py': '', 'script.py': '', 'tests/test_x.py': '', 'bad-name.py': '' });
  const s = changed.scopeFor('python', ['pkg/sub/mod.py', 'pkg/top.py', 'script.py', 'tests/test_x.py', 'bad-name.py', 'README.md'], d);
  assert.equal(s.prefix, 'pkg.sub.mod,pkg.top,script,test_x');
  assert.equal(s.note, null);
  const init = changed.scopeFor('python', ['pkg/sub/__init__.py'], d);
  assert.equal(init.prefix, 'pkg.sub');
  assert.match(init.note, /paquete entero/);
  assert.deepEqual(changed.scopeFor('python', ['bad-name.py', 'x.js'], d), { none: true });
});

test('java, go and rust are refused, with the reason, whether or not anything changed', () => {
  for (const lang of ['java', 'go', 'rust']) {
    for (const files of [['A.x'], []]) {
      assert.throws(() => changed.scopeFor(lang, files, TMP), (e) => e instanceof changed.ChangedError && e.message.includes(`no está soportado para ${lang}`));
    }
  }
});

// ---------- projecting a trace onto the changed files ----------

test('projectTrace keeps the changed files\' spans, re-parented to the nearest kept ancestor', async () => {
  const ev = (event, span, parent, file, extra = {}) => JSON.stringify({ event, span_id: span, parent_id: parent, trace_id: 't', method: span, ...(file ? { file } : {}), ...extra });
  const input = path.join(TMP, 'full.jsonl');
  fs.writeFileSync(input, [
    ev('enter', 'a', null, 'x.js'), ev('enter', 'b', 'a', 'y.js'), ev('enter', 'c', 'b', 'x.js'),
    ev('exit', 'c', 'b', null, { result: 1 }), ev('exit', 'b', 'a', null, { result: 2 }), ev('exit', 'a', null, null, { result: 3 }),
    ev('enter', 'd', null, null), ev('exit', 'd', null, null),
    'not json', '',
  ].join('\n'));
  const out = path.join(TMP, 'proj.jsonl');
  const stats = await changed.projectTrace(input, out, ['x.js']);
  assert.deepEqual(stats, { spans: 2, enters: 4, withoutFile: 1 });
  const got = events(out).map((e) => `${e.event}:${e.span_id}:${e.parent_id}`);
  assert.deepEqual(got, ['enter:a:null', 'enter:c:a', 'exit:c:b', 'exit:a:null']);
});

// ---------- flowtrace run --changed ----------

test('run --changed traces only the changed file (node): one file, and the rest of the project stays out', () => {
  const d = repo(NODE_FILES);
  write(d, { 'lib.js': 'function price(n) { return { total: n * 3 }; }\nmodule.exports = { price };\n' });
  const out = path.join(d, 't.jsonl');
  const r = run(d, ['--changed', '-o', out]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(filesIn(out), ['lib.js']);
  assert.match(r.out, /--changed HEAD: 1 archivo/);
});

test('run --changed <ref> compares with that commit, not with HEAD', () => {
  const d = repo(NODE_FILES);
  write(d, { 'other.js': 'function tax(n) { return { tax: n }; }\nmodule.exports = { tax };\n' });
  git(d, 'commit', '-qam', 'second');
  const out = path.join(d, 't.jsonl');
  assert.match(run(d, ['--changed', '-o', out]).out, /sin cambios respecto a HEAD/);
  assert.equal(run(d, ['--changed', 'HEAD~1', '-o', out]).code, 0);
  assert.deepEqual(filesIn(out), ['other.js']);
});

test('run --changed includes a new, untracked file', () => {
  const d = repo({ 'package.json': '{"name":"app"}', 'src/main.js': 'function main() { return 1; }\nmain();\n' });
  write(d, {
    'src/main.js': "const { fresh } = require('./fresh');\nfunction main() { return fresh(); }\nmain();\n",
    'src/fresh.js': 'function fresh() { return 1; }\nmodule.exports = { fresh };\n',
  });
  const out = path.join(d, 't.jsonl');
  const r = run(d, ['--changed', '-o', out], ['node', 'src/main.js']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(filesIn(out), ['src/fresh.js', 'src/main.js']);
  assert.match(r.out, /--changed HEAD: 2 archivo\(s\)\s*$/m, 'no common-directory note');
});

test('run --changed with several files in the project root traces exactly them (was exit 2)', () => {
  const d = repo(NODE_FILES);
  write(d, {
    'lib.js': 'function price(n) { return { total: n * 3 }; }\nmodule.exports = { price };\n',
    'other.js': 'function tax(n) { return { tax: n }; }\nmodule.exports = { tax };\n',
  });
  const out = path.join(d, 't.jsonl');
  const r = run(d, ['--changed', '-o', out]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(filesIn(out), ['lib.js', 'other.js'], 'main.js sits in the same directory, is unchanged, and stays out');
});

test('run --changed does not trace an unchanged sibling in the same directory', () => {
  const src = (n) => `function f${n}(x) { return { v: x + ${n} }; }\nmodule.exports = { f${n} };\n`;
  const d = repo({
    'package.json': '{"name":"app"}',
    'main.js': "const a = require('./src/a'); const b = require('./src/b'); const c = require('./src/c');\na.f1(1); b.f2(1); c.f3(1);\n",
    'src/a.js': src(1), 'src/b.js': src(2), 'src/c.js': src(3),
  });
  write(d, { 'src/a.js': `${src(1)}// edited\n`, 'src/b.js': `${src(2)}// edited\n` });
  const out = path.join(d, 't.jsonl');
  const r = run(d, ['--changed', '-o', out]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(filesIn(out), ['src/a.js', 'src/b.js'], 'src/c.js shares the directory with both, and the capture layer never saw it');
  assert.ok(!events(out).some((e) => e.method === 'f3'), 'no span of the unchanged sibling');
});

test('run --changed with a changed path containing a comma: exit 2 with one line, nothing run', () => {
  const d = repo(NODE_FILES);
  write(d, { 'lib.js': '// edited\n', 'we,ird.js': 'x\n' });
  const out = path.join(d, 't.jsonl');
  const r = run(d, ['--changed', '-o', out]);
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(lines(r.err).length, 1, r.err);
  assert.match(r.err, /coma.*we,ird\.js/);
  assert.ok(!fs.existsSync(out));
});

test('run in a project whose directory name has a comma still traces it, and only it (the default prefix is not a list)', () => {
  const d = repo({ ...NODE_FILES, 'main.js': `require('../c-sibling/x').outside();\n${NODE_FILES['main.js']}` }, 'c,');
  // The directory is "c,<random>": split at the comma, "<TMP>/c" would also match this sibling.
  write(path.dirname(d), { 'c-sibling/x.js': 'function outside() { return 1; }\nmodule.exports = { outside };\n' });
  const out = path.join(d, 't.jsonl');
  const r = run(d, ['-o', out]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(filesIn(out), ['lib.js', 'other.js']);
});

test('run --changed with nothing changed says so, exits 0 and runs nothing', () => {
  const d = repo({ ...NODE_FILES, 'main.js': `require('fs').appendFileSync('ran.log', 'x');\n${NODE_FILES['main.js']}` });
  const out = path.join(d, 't.jsonl');
  const r = run(d, ['--changed', '-o', out]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /flowtrace: no se ejecuta: sin cambios respecto a HEAD/);
  assert.ok(!fs.existsSync(path.join(d, 'ran.log')), 'the command did not run');
  assert.ok(!fs.existsSync(out), 'and no trace file was created');
});

test('run --changed when only non-source files changed: same, with the reason', () => {
  const d = repo(NODE_FILES);
  write(d, { 'README.md': '# changed\n' });
  const r = run(d, ['--changed', '-o', path.join(d, 't.jsonl')]);
  assert.equal(r.code, 0);
  assert.match(r.out, /ningún archivo cambiado respecto a HEAD es código node instrumentable/);
});

test('run --changed on java, go and rust: exit 2 with a one-line reason, nothing traced', () => {
  const d = repo({ 'pom.xml': '<project/>', 'README.md': 'x' });
  write(d, { 'A.java': 'class A {}' });
  for (const [lang, command] of [['java', ['java', '-version']], ['go', ['go', 'run', '.']], ['rust', ['cargo', 'run']]]) {
    const out = path.join(d, `${lang}.jsonl`);
    const r = spawnSync(process.execPath, [BIN, 'run', '--lang', lang, '--changed', '-o', out, '--', ...command], { cwd: d, encoding: 'utf-8', env: ENV, timeout: 60000 });
    assert.equal(r.status, 2, `${lang}: ${r.stdout}${r.stderr}`);
    assert.equal(lines(r.stderr).length, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`--changed no está soportado para ${lang}`));
    assert.ok(!fs.existsSync(out));
  }
});

test('run --changed with --package-prefix, a bad ref, or outside git: exit 2', () => {
  const d = repo(NODE_FILES);
  assert.equal(run(d, ['--changed', '--package-prefix', 'x']).code, 2);
  const bad = run(d, ['--changed', 'no-such-ref']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--changed/);
  const plain = fs.mkdtempSync(path.join(TMP, 'plain-'));
  write(plain, NODE_FILES);
  assert.equal(run(plain, ['--changed']).code, 2);
});

const hasPython = spawnSync('python3', ['--version']).status === 0;
if (hasPython) {
  test('run --changed traces only the changed module (python)', () => {
    const d = repo({
      'pkg/__init__.py': '',
      'pkg/a.py': 'def price(n):\n    return {"total": n * 2}\n',
      'pkg/b.py': 'def tax(n):\n    return {"tax": n}\n',
      'main.py': 'from pkg import a, b\na.price(2)\nb.tax(3)\n',
    });
    write(d, { 'pkg/a.py': 'def price(n):\n    return {"total": n * 3}\n' });
    const out = path.join(d, 't.jsonl');
    const r = spawnSync(process.execPath, [BIN, 'run', '--lang', 'python', '--changed', '-o', out, '--', 'python3', 'main.py'], { cwd: d, encoding: 'utf-8', env: ENV, timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(filesIn(out), ['pkg/a.py']);
  });
} else {
  console.log('  skip python --changed e2e: python3 not on PATH');
}

// ---------- flowtrace check --changed ----------

/** A repo with a recorded (whole-project) baseline for `node main.js`. */
function recorded(extra = {}) {
  const d = repo({ ...NODE_FILES, ...extra });
  const r = check(d, []);
  assert.equal(r.code, 0, r.out + r.err);
  return d;
}

test('check --changed compares only the changed file against the baseline of the whole project', () => {
  const d = recorded();
  write(d, { 'lib.js': 'function price(n) { return { total: n * 3 }; }\nmodule.exports = { price };\n' });
  const r = check(d, ['--changed']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /DIFERENTE \(1 diferencia/);
  assert.match(r.out, /lib\.price: result\.value\.total: 4 → 6/);
  assert.ok(!/other|tax/.test(r.out), 'nothing outside the changed file is compared');
});

test('check --changed: a change that does not alter behaviour is unchanged', () => {
  const d = recorded();
  write(d, { 'lib.js': 'function price(n) {\n  // reworded\n  return { total: n * 2 };\n}\nmodule.exports = { price };\n' });
  const r = check(d, ['--changed']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /sin cambios \(1 spans, solo 1 archivo\(s\) cambiado\(s\)\)/);
});

test('check --changed: two changed files in the project root are compared, and nothing else', () => {
  const d = recorded();
  write(d, {
    'lib.js': 'function price(n) { return { total: n * 3 }; }\nmodule.exports = { price };\n',
    'other.js': 'function tax(n) { return { tax: n * 0.2 }; }\nmodule.exports = { tax };\n',
  });
  const r = check(d, ['--changed']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /DIFERENTE \(2 diferencia/);
  assert.match(r.out, /lib\.price/);
  assert.match(r.out, /other\.tax/);
});

test('check --changed: an unchanged sibling in the same directory is not part of the comparison', () => {
  const src = (n) => `function f${n}(x) { return { v: x + ${n} }; }\nmodule.exports = { f${n} };\n`;
  const d = recorded({
    'main.js': "const a = require('./src/a'); const b = require('./src/b'); const c = require('./src/c');\na.f1(1); b.f2(1); c.f3(1);\n",
    'src/a.js': src(1), 'src/b.js': src(2), 'src/c.js': src(3),
  });
  write(d, {
    'src/a.js': 'function f1(x) { return { v: x + 10 }; }\nmodule.exports = { f1 };\n',
    'src/b.js': 'function f2(x) { return { v: x + 20 }; }\nmodule.exports = { f2 };\n',
  });
  const r = check(d, ['--changed']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /DIFERENTE \(2 diferencia/);
  assert.ok(!/f3/.test(r.out), 'src/c.js shares the directory but is not in the diff');
});

test('check --changed: the command now exiting non-zero is a difference even when no changed code runs', () => {
  const d = recorded();
  // main.js is the only changed file and has no function of its own, so nothing is in scope.
  write(d, { 'main.js': `${NODE_FILES['main.js']}process.exitCode = 1;\n` });
  const r = check(d, ['--changed', '--allow-exit', '1']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /DIFERENTE \(1 diferencia/);
  assert.match(r.out, /! código de salida: 0 → 1/);
  assert.equal(check(d, ['--changed']).code, 2, 'unlisted, it is still a failed command');
});

test('check --changed: an exit-code difference and a call difference in the changed file come together', () => {
  const d = recorded();
  write(d, {
    'main.js': `${NODE_FILES['main.js']}process.exitCode = 1;\n`,
    'lib.js': 'function price(n) { return { total: n * 3 }; }\nmodule.exports = { price };\n',
  });
  const r = check(d, ['--changed', '--allow-exit', '1']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /DIFERENTE \(2 diferencia/);
  assert.match(r.out, /! código de salida: 0 → 1/);
  assert.match(r.out, /lib\.price: result\.value\.total: 4 → 6/);
});

test('check --changed with nothing changed, or only unrelated files: exit 0 and the command does not run', () => {
  const d = recorded({ 'main.js': `require('fs').appendFileSync('ran.log', 'x');\n${NODE_FILES['main.js']}` });
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'main logs its runs');
  assert.equal(check(d, ['--update']).code, 0);
  const ran = () => (fs.existsSync(path.join(d, 'ran.log')) ? fs.readFileSync(path.join(d, 'ran.log'), 'utf-8').length : 0);
  fs.rmSync(path.join(d, 'ran.log'));
  const none = check(d, ['--changed']);
  assert.equal(none.code, 0, none.out + none.err);
  assert.match(none.out, /no se ejecuta: sin cambios respecto a HEAD/);
  write(d, { 'README.md': '# edited\n' });
  const docs = check(d, ['--changed']);
  assert.equal(docs.code, 0);
  assert.match(docs.out, /ningún archivo cambiado/);
  assert.equal(ran(), 0);
});

test('check --changed when the command never reaches the changed file: exit 0, and it says so', () => {
  const d = recorded({ 'unused.js': 'function dead() { return 1; }\nmodule.exports = { dead };\n' });
  write(d, { 'unused.js': 'function dead() { return 2; }\nmodule.exports = { dead };\n' });
  const r = check(d, ['--changed']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /el comando no ejecuta código de los 1 archivo/);
});

test('check --changed when changed code starts being executed: exit 1', () => {
  const d = repo({ 'package.json': '{"name":"app"}', 'src/main.js': "function main() { return 1; }\nmain();\n" });
  assert.equal(check(d, [], ['node', 'src/main.js']).code, 0);
  write(d, {
    'src/main.js': "const { extra } = require('./extra');\nfunction main() { return extra(); }\nmain();\n",
    'src/extra.js': 'function extra() { return 2; }\nmodule.exports = { extra };\n',
  });
  const r = check(d, ['--changed'], ['node', 'src/main.js']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /DIFERENTE/);
});

test('check --changed records the whole project when there is no baseline, and says it did', () => {
  const d = repo(NODE_FILES);
  const r = check(d, ['--changed']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /baseline grabada/);
  assert.match(r.out, /--changed no aplica al grabar/);
  const baseline = fs.readdirSync(path.join(d, '.flowtrace', 'baselines')).find((f) => f.endsWith('.jsonl') && !f.includes('.current.'));
  assert.deepEqual(filesIn(path.join(d, '.flowtrace', 'baselines', baseline)), ['lib.js', 'other.js']);
});

test('check --changed on an unsupported runtime: exit 2 and the one-line reason', () => {
  const d = repo({ 'pom.xml': '<project/>' });
  const dir = path.join(d, '.flowtrace', 'baselines');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'j.jsonl'), '{"event":"enter","span_id":"a","parent_id":null,"method":"m"}\n');
  write(d, { 'A.java': 'class A {}' });
  const r = check(d, ['--changed', '--name', 'j'], ['java', '-version'], 'java');
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(lines(r.out).length, 1, r.out);
  assert.match(r.out, /--changed no está soportado para java/);
});

test('check --changed against a baseline without `file` events: exit 2, re-record with --update', () => {
  const d = recorded();
  const dir = path.join(d, '.flowtrace', 'baselines');
  const base = fs.readdirSync(dir).find((f) => f.endsWith('.jsonl') && !f.includes('.current.'));
  const stripped = lines(fs.readFileSync(path.join(dir, base), 'utf-8')).map((l) => { const e = JSON.parse(l); delete e.file; return JSON.stringify(e); });
  fs.writeFileSync(path.join(dir, base), `${stripped.join('\n')}\n`);
  write(d, { 'lib.js': 'function price(n) { return { total: n * 3 }; }\nmodule.exports = { price };\n' });
  const r = check(d, ['--changed']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /no trae el campo `file`.*--update/);
});

(async () => {
  let pass = 0, fail = 0;
  for (const { name, fn } of tests) {
    try { await fn(); pass++; console.log(`  ok   ${name}`); }
    catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message.split('\n').join('\n       ')}`); }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
