/**
 * `flowtrace summary [file]` — a trace in a few lines: the first error, the
 * call path that holds it, and counts for what was left out. The cap is hard
 * (`--lines`), so the output is safe to hand to a model as it is.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { summarize, DEFAULT_LINES, MIN_LINES } = require('../summary');

/** Newest trace in `.flowtrace/` — the same default as `flowtrace analyze`. */
function latestTrace(cwd) {
  const dir = path.join(cwd, '.flowtrace');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? path.join(dir, files[0].f) : null;
}

/** @returns {Promise<number>} the exit code: 0 summarised, 2 nothing to read */
async function summaryCommand(file, options = {}, io = {}) {
  const cwd = io.cwd || process.cwd();
  const say = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const lines = options.lines === undefined ? DEFAULT_LINES : Number(options.lines);
  if (!Number.isInteger(lines) || lines < MIN_LINES) {
    say(`flowtrace summary: --lines: se esperaba un entero >= ${MIN_LINES}, no "${options.lines}"`);
    return 2;
  }
  const target = file ? path.resolve(cwd, file) : latestTrace(cwd);
  if (!target) {
    say('flowtrace summary: no hay trazas en .flowtrace/; pasa un archivo o ejecuta `flowtrace run`.');
    return 2;
  }
  try {
    (await summarize(target, { lines })).lines.forEach(say);
    return 0;
  } catch (err) {
    say(`flowtrace summary: ${err.message}`);
    return 2;
  }
}

module.exports = summaryCommand;
module.exports._latestTrace = latestTrace;
