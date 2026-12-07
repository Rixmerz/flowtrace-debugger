/**
 * `flowtrace check [options] -- <command>` — characterisation in one command:
 * run <command> under tracing, then compare the new trace with the stored
 * baseline of that command.
 *
 * Exit codes (same meaning as `flowtrace diff`, so a hook or CI gate can treat
 * the two alike):
 *   0  behaviour unchanged — or no baseline yet, and this run became it
 *   1  behaviour differs
 *   2  could not run or compare: the command failed, left no trace, or the
 *      comparison was incomplete
 *
 * "The command failed" means a non-zero exit code that `--allow-exit` does not
 * list. A listed code is an expected outcome (a CLI that exits 1 for "found
 * differences", the test of an error path): the run is recorded or compared like
 * any other, and the exit code itself is part of the behaviour being compared.
 *
 * Nothing here compares traces or runs the capture layers. The run is
 * `flowtrace run` in a child process (it ends with process.exit and mirrors the
 * traced program's status, so it cannot be called in-process), and the
 * comparison is diff.js. This file owns only what ties them together: where the
 * baseline lives, and a short rendering of the result.
 *
 * Baselines live in `<project>/.flowtrace/baselines/` — the directory `flowtrace
 * init` gitignores and `flowtrace run` already writes its traces to — so
 * recording one never dirties the working tree. They are therefore local: a
 * clone starts without them, and the first `check` there records instead of
 * comparing. A baseline that must reach CI is a committed trace compared with
 * `flowtrace diff`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const chalk = require('chalk');
const diffCommand = require('./diff');
const { _findFlowtraceRoot: findFlowtraceRoot } = require('./run');
const { ignoresFlowtrace } = require('../gitignore');
const changed = require('../changed');
const { summarize } = require('../summary');

const BIN = path.resolve(__dirname, '..', '..', 'bin', 'flowtrace.js');
const BASELINES = path.join('.flowtrace', 'baselines');
/** Lines of the failed command's own output shown when it does not succeed. */
const TAIL_LINES = 5;
const DEFAULT_LIMIT = 5;
/** Lines of `flowtrace summary` shown for a command that failed. */
const FAILURE_LINES = 8;

/** Thrown for anything that must exit 2. */
class CheckError extends Error {}

/**
 * `--allow-exit 1,3` -> [1, 3]. Strict on purpose: a typo that silently allowed
 * nothing, or everything, would turn a failing command into a green check.
 */
function parseAllowExit(raw) {
  if (raw === undefined) return [];
  const bad = () => new CheckError(
    `--allow-exit: se esperaba una lista de códigos de salida (enteros de 0 a 255) separados por comas, como "1" o "1,3", no "${raw}"`
  );
  if (typeof raw !== 'string') throw bad();
  const codes = raw.split(',').map((c) => c.trim());
  if (!codes.every((c) => /^\d{1,3}$/.test(c) && Number(c) <= 255)) throw bad();
  return [...new Set(codes.map(Number))].sort((a, b) => a - b);
}

/** The exit code a baseline was recorded with, or null: old baselines have none. */
function recordedExitCode(metaFile) {
  try {
    const { exitCode } = JSON.parse(fs.readFileSync(metaFile, 'utf-8'));
    return Number.isInteger(exitCode) ? exitCode : null;
  } catch {
    return null;
  }
}

/** Filename-safe: the key becomes part of three file names. */
function slug(text, max) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max);
}

/**
 * The key that makes two checks of one project coexist. It is derived from the
 * command and the directory it runs from, so `check -- node a.js` and
 * `check -- node b.js` do not share a baseline. `--name` replaces it: renaming
 * a script would otherwise change the key, and a check that silently finds no
 * baseline records the refactored behaviour as the new truth.
 */
function baselineKey({ name, argv, relCwd }) {
  if (name !== undefined) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.')) {
      throw new CheckError(`--name: usa letras, números, ".", "_" o "-" (no "${name}")`);
    }
    return name;
  }
  const digest = crypto.createHash('sha1').update(JSON.stringify([relCwd, argv])).digest('hex').slice(0, 10);
  return `${slug(argv.join(' '), 40) || 'check'}-${digest}`;
}

function baselinePaths(flowRoot, key) {
  const dir = path.join(flowRoot, BASELINES);
  return {
    dir,
    trace: path.join(dir, `${key}.jsonl`),
    meta: path.join(dir, `${key}.json`),
    current: path.join(dir, `${key}.current.jsonl`),
    scopedBase: path.join(dir, `${key}.scoped-baseline.jsonl`),
    scopedCurrent: path.join(dir, `${key}.scoped-current.jsonl`),
  };
}

/** A trace with no bytes means no instrumented function ran. */
function hasEvents(file) {
  try { return fs.statSync(file).size > 0; } catch { return false; }
}

/**
 * Runs `flowtrace run` as a child, output captured: the traced program's own
 * stdout is not what a hook wants relayed. Only the tail is kept, for the case
 * where the command fails.
 */
function runTraced({ cwd, argv, outPath, options, changedRef }) {
  const args = [BIN, 'run', '-o', outPath];
  if (changedRef !== undefined) args.push('--changed', changedRef);
  if (options.lang) args.push('--lang', options.lang);
  if (options.packagePrefix) args.push('--package-prefix', options.packagePrefix);
  if (options.inject) args.push('--inject', options.inject);
  args.push('--', ...argv);

  return new Promise((resolve) => {
    // stdin stays attached: a traced program may read it, and `run` can ask
    // which language to use in a directory that holds several projects.
    const child = spawn(process.execPath, args, { cwd, stdio: ['inherit', 'pipe', 'pipe'] });
    let output = '';
    const keep = (chunk) => { output = (output + chunk).slice(-8192); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (err) => resolve({ code: 2, output: err.message }));
    child.on('close', (code, signal) => resolve({ code: signal ? 1 : code, signal: Boolean(signal), output }));
  });
}

/** The last lines of the output, minus stack frames and Node's version footer:
 *  they push the line that names the error out of a window this short. */
function tail(output) {
  return output.split('\n').map((l) => l.trimEnd())
    .filter((l) => l && !/^\s+at\s/.test(l) && !/^Node\.js v/.test(l))
    .slice(-TAIL_LINES).map((l) => `  ${l}`);
}

/**
 * Why a command failed: the first error of its trace and the call path that
 * holds it, from `flowtrace summary`, when the failure happened inside
 * instrumented code; otherwise the end of its own output.
 */
async function failureDetail(trace, output) {
  if (hasEvents(trace)) {
    try {
      const s = await summarize(trace, { lines: FAILURE_LINES });
      // The first line only counts spans and trace ids; the reason is below it.
      if (s.error) return s.lines.slice(1).map((l) => `  ${l}`);
    } catch { /* an unreadable trace falls back to the output */ }
  }
  return tail(output);
}

// ---------- rendering ----------

const fmt = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
const errText = (e) => (e ? e.type : 'sin error');

/** One line per difference: what changed, where in the call tree. */
function sampleLine(category, s) {
  const where = s.path ? s.path.join(' > ') : s.call;
  switch (category) {
    case 'calls_added': return `+ llamada nueva: ${where}`;
    case 'calls_removed': return `- llamada que ya no ocurre: ${where}`;
    case 'calls_reordered': return `~ reordenada (${s.from} → ${s.to}): ${where}`;
    case 'count_changed': return `# ${s.method}: ${s.before} → ${s.after} llamadas`;
    case 'error_changed':
    case 'error_msg_changed': return `! error: ${where}: ${errText(s.before)} → ${errText(s.after)}`;
    default: {
      const d = s.diff && s.diff[0];
      return d
        ? `* ${where}: ${d.path}: ${fmt(d.before)} → ${fmt(d.after)}`
        : `* ${where}: ${category === 'args_changed' ? 'argumentos' : 'resultado'} distintos`;
    }
  }
}

const CATEGORIES = [
  'result_changed', 'args_changed', 'error_changed', 'error_msg_changed',
  'calls_added', 'calls_removed', 'calls_reordered', 'count_changed',
];

/**
 * The differing calls, capped at `limit` lines, with a count of the rest.
 * `extra` are differences that are not calls (the exit code): listed first, so
 * the cap cuts calls and never the exit code.
 */
function renderDifferent(result, limit, hint, extra = []) {
  const total = extra.length + CATEGORIES.reduce((n, c) => n + (result.summary[c] || 0), 0);
  const lines = [...extra];
  for (const category of CATEGORIES) {
    for (const s of result.samples[category] || []) lines.push(sampleLine(category, s));
  }
  const shown = lines.slice(0, limit);
  const out = [`flowtrace check: DIFERENTE (${total} diferencia(s))`, ...shown.map((l) => `  ${l}`)];
  if (total > shown.length) out.push(`  … y ${total - shown.length} más — ${hint}`);
  return out;
}

// ---------- main ----------

function copyAtomic(from, to) {
  const tmp = `${to}.tmp`;
  fs.copyFileSync(from, tmp);
  fs.renameSync(tmp, to);
}

/** `.flowtrace/` untracked would show up in `git status`; say so once. */
function ignoreHint(flowRoot) {
  if (!fs.existsSync(path.join(flowRoot, '.git'))) return null;
  const gi = path.join(flowRoot, '.gitignore');
  if (fs.existsSync(gi) && ignoresFlowtrace(fs.readFileSync(gi, 'utf-8'))) return null;
  const r = spawnSync('git', ['check-ignore', '-q', BASELINES], { cwd: flowRoot });
  return r.status === 0 ? null : '  aviso: .flowtrace/ no está en .gitignore; ejecuta `flowtrace init` para ignorarlo.';
}

function diffOptionsFrom(options, limit) {
  return {
    ignoreMethod: options.ignoreMethod,
    ignoreKey: options.ignoreKey,
    ignoreOrder: options.ignoreOrder,
    normalizeAddresses: options.normalizeAddresses,
    errorMsg: options.errorMsg,
    ignoreFile: options.ignoreFile,
    maxSpans: options.maxSpans,
    limit,
    json: true,
  };
}

/**
 * @returns {Promise<number>} the exit code. Lines go through `io.stdout` so the
 * tests (and a caller that captures them) decide where they end up.
 */
async function checkCommand(options = {}, argv = [], io = {}) {
  const cwd = io.cwd || process.cwd();
  const say = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const sayAll = (lines) => lines.forEach(say);

  try {
    if (!argv.length) {
      throw new CheckError('falta el comando. Uso: flowtrace check [opciones] -- <comando>');
    }
    const limit = options.limit === undefined ? DEFAULT_LIMIT : Number(options.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new CheckError(`--limit: se esperaba un entero positivo, no "${options.limit}"`);
    }
    const allowExit = parseAllowExit(options.allowExit);

    const flowRoot = findFlowtraceRoot(cwd);
    const key = baselineKey({
      name: options.name,
      argv,
      relCwd: path.relative(flowRoot, cwd).split(path.sep).join('/') || '.',
    });
    const p = baselinePaths(flowRoot, key);
    fs.mkdirSync(p.dir, { recursive: true });
    const hadBaseline = fs.existsSync(p.trace);
    const recording = !hadBaseline || options.update === true;

    // --changed narrows the run being compared, never the baseline: a baseline
    // recorded over the files that happen to differ today cannot be compared
    // with a later run that differs in other files. Recording takes the whole
    // project; the comparison then projects both traces to the changed files.
    const scoped = options.changed !== undefined && !recording;
    let changedFiles = [];
    let ref;
    if (scoped) {
      ref = options.changed === true ? 'HEAD' : options.changed;
      changedFiles = changed.listChangedFiles(cwd, ref);
    }

    const ran = await runTraced({ cwd, argv, outPath: p.current, options, changedRef: scoped ? ref : undefined });
    const refused = /^Error: (--changed.*)$/m.exec(ran.output);
    if (ran.code === 2 && refused) {
      say(`flowtrace check: ${refused[1]}`);
      return 2;
    }
    if (ran.code !== 0 && (ran.signal || !allowExit.includes(ran.code))) {
      const allow = ran.signal ? '' : ` Si es un resultado esperado: --allow-exit ${ran.code}.`;
      sayAll([
        `flowtrace check: el comando terminó con código ${ran.code}; no se compara y la baseline no cambia.${allow}`,
        ...(await failureDetail(p.current, ran.output)),
      ]);
      return 2;
    }
    const nothing = scoped && ran.output.split('\n').find((l) => l.startsWith(changed.NOTHING_TO_RUN));
    if (nothing) {
      say(`flowtrace check: ${nothing.replace(/^flowtrace: /, '')}`);
      return 0;
    }
    // Scoped, an empty trace is an answer: the command never reached the changed files.
    if (!scoped && !hasEvents(p.current)) {
      sayAll([
        'flowtrace check: la traza está vacía (ninguna función instrumentada se ejecutó).',
        '  Revisa el prefijo con --package-prefix: un prefijo que no coincide da una traza vacía.',
        // An allowed non-zero code can also be `flowtrace run` itself failing.
        ...(ran.code !== 0 ? [`  El comando terminó con código ${ran.code}:`, ...tail(ran.output)] : []),
      ]);
      return 2;
    }

    if (recording) {
      copyAtomic(p.current, p.trace);
      const now = new Date().toISOString();
      let createdAt = now;
      try { createdAt = JSON.parse(fs.readFileSync(p.meta, 'utf-8')).createdAt || now; } catch { /* first record */ }
      fs.writeFileSync(p.meta, JSON.stringify({ command: argv, cwd: path.relative(flowRoot, cwd) || '.', exitCode: ran.code, createdAt, updatedAt: now }, null, 2) + '\n');
      const rel = path.relative(cwd, p.trace) || p.trace;
      const full = options.changed !== undefined ? '; --changed no aplica al grabar: se trazó el proyecto entero' : '';
      const exited = ran.code !== 0 ? `; el comando salió con código ${ran.code}` : '';
      say(`flowtrace check: ${hadBaseline ? 'baseline actualizada' : 'baseline grabada (primera ejecución)'} en ${rel}${exited}${full}`);
      const hint = hadBaseline ? null : ignoreHint(flowRoot);
      if (hint) say(hint);
      return 0;
    }

    // The exit code is behaviour: a program that starts failing (or stops) has
    // changed even when every traced call is the same. A baseline recorded
    // before the code was stored says nothing about it, which is not a difference.
    const was = recordedExitCode(p.meta);
    const exitDiff = was !== null && was !== ran.code
      ? [`! código de salida: ${was} → ${ran.code}`]
      : [];
    const exitNote = ran.code !== 0 ? `; código de salida ${ran.code}` : '';
    const exitOnly = () => {
      sayAll([`flowtrace check: DIFERENTE (${exitDiff.length} diferencia(s))`, ...exitDiff.map((l) => `  ${l}`)]);
      return 1;
    };

    let from = p.trace;
    let to = p.current;
    let scopeNote = '';
    if (scoped) {
      const before = await changed.projectTrace(p.trace, p.scopedBase, changedFiles);
      const after = hasEvents(p.current)
        ? await changed.projectTrace(p.current, p.scopedCurrent, changedFiles)
        : { spans: 0, enters: 0, withoutFile: 0 };
      for (const [what, st] of [['la baseline', before], ['la traza', after]]) {
        // Without `file` nothing can be attributed to a changed file, and
        // "no spans in scope" would read as "unchanged".
        if (st.enters > 0 && st.withoutFile === st.enters) {
          throw new CheckError(`${what} no trae el campo \`file\` en sus eventos, así que --changed no puede acotarla${what === 'la baseline' ? '; regrábala con --update' : ''}.`);
        }
      }
      const n = changedFiles.length;
      if (!before.spans && !after.spans) {
        if (exitDiff.length) return exitOnly();
        say(`flowtrace check: sin cambios: el comando no ejecuta código de los ${n} archivo(s) cambiado(s)${exitNote}.`);
        return 0;
      }
      if (!before.spans || !after.spans) {
        say(`flowtrace check: DIFERENTE: el comando ${after.spans ? 'ahora ejecuta' : 'ya no ejecuta'} código de los archivos cambiados (${before.spans} → ${after.spans} spans).`);
        sayAll(exitDiff.map((l) => `  ${l}`));
        return 1;
      }
      from = p.scopedBase;
      to = p.scopedCurrent;
      scopeNote = `, solo ${n} archivo(s) cambiado(s)`;
    }

    const captured = [];
    const errors = [];
    // diff colours its error prefix; this output is relayed as plain text.
    const colour = chalk.level;
    chalk.level = 0;
    let code;
    try {
      code = await diffCommand(from, to, diffOptionsFrom(options, limit), {
        cwd,
        stdout: (s) => captured.push(s),
        stderr: (s) => errors.push(s),
      });
    } finally {
      chalk.level = colour;
    }
    if (code === 2) {
      // diff's message is already one Spanish sentence saying why; relay it.
      const why = errors.find(Boolean) || 'la comparación falló';
      say(`flowtrace check: ${why}`);
      return 2;
    }
    const result = JSON.parse(captured.join('\n'));
    const rel = (f) => path.relative(cwd, f) || f;
    if (code === 1 || exitDiff.length) {
      sayAll(renderDifferent(result, limit, `flowtrace diff ${rel(from)} ${rel(to)}`, exitDiff));
      return 1;
    }
    const truncated = result.truncated_values
      ? `; ${result.truncated_values} valor(es) truncado(s) comparados solo por su prefijo`
      : '';
    say(`flowtrace check: sin cambios (${result.spans_b} spans${scopeNote}${exitNote})${truncated}`);
    return 0;
  } catch (err) {
    say(`flowtrace check: ${err.message}`);
    return 2;
  }
}

module.exports = checkCommand;
module.exports._baselineKey = baselineKey;
module.exports._parseAllowExit = parseAllowExit;
module.exports._baselinePaths = baselinePaths;
module.exports._renderDifferent = renderDifferent;
module.exports.CheckError = CheckError;
