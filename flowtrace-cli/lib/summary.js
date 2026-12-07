/**
 * A trace in a handful of lines: the first error, the call path that holds it,
 * and counts for everything left out. For an agent that needs to know what went
 * wrong without being handed the trace (or a call tree of thousands of nodes).
 *
 * One streaming pass, so the size of the file does not matter. Memory is the
 * spans currently open, not the spans in the file: an ancestor of the failing
 * call is by definition still open when that call exits with an error, which is
 * what lets the path be rebuilt without keeping every enter.
 *
 * "An error" is an origin: a span that exits with an error while none of its
 * callees did. The callers the exception unwinds through also exit with it and
 * are reported as `spans con error`, not as more errors.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const DEFAULT_LINES = 12;
const MIN_LINES = 5;
const ARGS_WIDTH = 80;
const MSG_WIDTH = 120;
const TRACE_IDS_CAP = 100000;
const TOP = 3;

const clip = (text, width) => (text.length > width ? `${text.slice(0, width - 1)}…` : text);

function label(ev) {
  return [ev.module, ev.class, ev.method].filter((p) => typeof p === 'string' && p).join('.') || '<anónima>';
}

/** `{}` and missing args say nothing; the rest is JSON cut to one short line. */
function argsText(args) {
  if (args === undefined || args === null) return '';
  let text;
  try { text = JSON.stringify(args); } catch { return ''; }
  return !text || text === '{}' ? '' : clip(text, ARGS_WIDTH);
}

function errorText(error) {
  const msg = typeof error.msg === 'string' && error.msg ? `: ${error.msg.replace(/\s+/g, ' ')}` : '';
  return clip(`${error.type || 'error'}${msg}`, MSG_WIDTH);
}

/**
 * Reads `file` and gathers what the summary needs.
 * @returns {Promise<object>} facts; see render() for how they are shown
 */
async function readFacts(file) {
  const open = new Map(); // span_id -> { parent, ev, errChild } while the span has not exited
  const traces = new Set();
  const facts = {
    events: 0, spans: 0, errorSpans: 0, errors: 0, first: null, otherTypes: new Map(),
    roots: new Map(), methods: new Map(), unfinished: 0,
  };
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf-8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev === null || typeof ev !== 'object' || typeof ev.span_id !== 'string') continue;
    facts.events++;
    if (traces.size < TRACE_IDS_CAP && typeof ev.trace_id === 'string') traces.add(ev.trace_id);

    if (ev.event === 'enter') {
      facts.spans++;
      const name = label(ev);
      facts.methods.set(name, (facts.methods.get(name) || 0) + 1);
      if (ev.parent_id === null || ev.parent_id === undefined) facts.roots.set(name, (facts.roots.get(name) || 0) + 1);
      open.set(ev.span_id, { parent: typeof ev.parent_id === 'string' ? ev.parent_id : null, ev, errChild: false });
      continue;
    }
    if (ev.event !== 'exit') continue;

    const node = open.get(ev.span_id);
    if (ev.error && typeof ev.error === 'object') {
      facts.errorSpans++;
      // An exception unwinds through every caller, and each of those spans
      // exits with the error too. Only the one with no failing callee below it
      // is where the error came from; counting the rest would report one
      // failure as a dozen.
      const origin = !(node && node.errChild);
      const up = node && node.parent !== null ? open.get(node.parent) : null;
      if (up) up.errChild = true;
      if (origin) {
        facts.errors++;
        if (!facts.first) {
          const chain = [];
          const seen = new Set();
          for (let id = ev.span_id; id && open.has(id) && !seen.has(id); id = open.get(id).parent) {
            seen.add(id);
            chain.unshift(open.get(id).ev);
          }
          facts.first = { error: ev.error, exit: ev, chain, traceId: ev.trace_id };
        } else {
          const type = ev.error.type || 'error';
          if (facts.otherTypes.size < 50 || facts.otherTypes.has(type)) {
            facts.otherTypes.set(type, (facts.otherTypes.get(type) || 0) + 1);
          }
        }
      }
    }
    open.delete(ev.span_id);
  }
  facts.unfinished = open.size;
  facts.traceCount = traces.size;
  facts.traceCountCapped = traces.size >= TRACE_IDS_CAP;
  return facts;
}
function counted(map, n) {
  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const shown = sorted.slice(0, n).map(([k, c]) => `${k}×${c}`);
  const rest = sorted.length - shown.length;
  return `${shown.join(', ')}${rest > 0 ? ` (+${rest} más)` : ''}`;
}

/** At most `limit` lines — the cap is hard; what does not fit becomes a count. */
function render(facts, name, limit) {
  const errs = facts.errors
    ? `${facts.errors} error(es) en ${facts.errorSpans} span(s) con error`
    : 'sin errores';
  const lines = [`${name}: ${facts.spans} spans, ${facts.traceCount}${facts.traceCountCapped ? '+' : ''} trace_id, ${errs}${
    facts.unfinished ? `, ${facts.unfinished} sin cerrar` : ''}`];

  if (!facts.first) {
    lines.push(`raíces: ${counted(facts.roots, TOP) || '(ninguna)'}`);
    lines.push(`más llamadas: ${counted(facts.methods, TOP) || '(ninguna)'}`);
    return lines.slice(0, limit);
  }

  const { error, exit, chain } = facts.first;
  lines.push(`primer error: ${errorText(error)}`);
  const where = chain.length ? chain[chain.length - 1] : exit;
  const at = typeof where.file === 'string' ? ` (${where.file}${where.line ? `:${where.line}` : ''})` : '';
  lines.push(`  en ${label(exit)}${at}, trace ${String(facts.first.traceId || '').slice(0, 8)}`);

  // The header line of the path, the path, and a footer only if it leaves the
  // path at least three frames: the failing call matters more than the types
  // of the other errors, and the header line already counts them.
  const footer = facts.errors > 1
    ? [`otros errores: ${facts.errors - 1}${facts.otherTypes.size ? ` — ${counted(facts.otherTypes, TOP)}` : ''}`]
    : [];
  const fixed = lines.length + 1;
  let room = limit - fixed - footer.length;
  if (room < Math.min(chain.length, 3)) {
    footer.length = 0;
    room = limit - fixed;
  }
  const frame = (ev, i) => {
    const args = argsText(ev.args);
    return `  ${i + 1}. ${label(ev)}${args ? `  ${args}` : ''}`;
  };
  const frames = [];
  let note = '';
  if (chain.length <= room) {
    chain.forEach((ev, i) => frames.push(frame(ev, i)));
  } else if (room >= 3) {
    // The root says where the work started and the end says where it failed;
    // what is between them is counted instead of shown.
    const tailN = room - 2;
    frames.push(frame(chain[0], 0), `  … ${chain.length - 1 - tailN} llamada(s) intermedias omitidas`);
    for (let i = chain.length - tailN; i < chain.length; i++) frames.push(frame(chain[i], i));
  } else {
    for (let i = chain.length - room; i < chain.length; i++) frames.push(frame(chain[i], i));
    note = `; solo las últimas ${room}`;
  }
  lines.push(`camino: ${chain.length} llamada(s), de la raíz al error${note}`, ...frames, ...footer);
  return lines.slice(0, limit);
}

/**
 * @param {string} file JSONL trace
 * @param {{lines?: number}} [options]
 * @returns {Promise<{lines: string[], error: boolean, spans: number}>}
 * @throws {Error} when the file is unreadable or holds no v2 events
 */
async function summarize(file, options = {}) {
  const limit = Math.max(MIN_LINES, Number.isInteger(options.lines) ? options.lines : DEFAULT_LINES);
  let facts;
  try {
    facts = await readFacts(file);
  } catch (err) {
    throw new Error(`no se pudo leer ${file}: ${err.code === 'ENOENT' ? 'no existe' : err.message}`, { cause: err });
  }
  if (facts.events === 0) throw new Error(`${file} no contiene eventos FlowTrace v2`);
  return { lines: render(facts, path.basename(file), limit), error: facts.first !== null, spans: facts.spans };
}

module.exports = { summarize, DEFAULT_LINES, MIN_LINES };
