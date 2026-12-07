/**
 * `--changed`: limit instrumentation to the files of a git diff, expressed in
 * each capture layer's existing filter (FLOWTRACE_PACKAGE_PREFIX). The layers
 * are not touched, so what can be narrowed is what their filters can say:
 *
 *   node / ts  one path substring (`filename.includes(prefix)`): a single file
 *              exactly; several files only down to their deepest common
 *              directory, and no further than that
 *   python     a comma-separated list of module names: exact per module, except
 *              that an `__init__.py` selects its whole package (the filter
 *              matches `name` and `name.*`)
 *   java, go, rust  refused — see UNSUPPORTED. A silent fallback to "trace
 *              everything" would hand back the very output --changed exists to
 *              avoid, looking like it worked.
 *
 * Because a filter can be wider than the file list (a directory, a package),
 * `projectTrace` narrows a trace to the changed files afterwards, by the `file`
 * field every Node and Python `enter` event carries.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

/** Thrown for anything `--changed` cannot do; the message is the whole reason. */
class ChangedError extends Error {}

/** `flowtrace run` prints this when there is nothing to run; `check` relays it. */
const NOTHING_TO_RUN = 'flowtrace: no se ejecuta';

const NODE_EXT = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.mts', '.cts']);
const NODE_MODULES_RE = /(^|[\\/])node_modules[\\/]/;

const UNSUPPORTED = {
  java: 'el filtro de la capa Java es un único prefijo de paquete, no una lista de archivos',
  go: 'la capa de Go filtra por paquete (import path), no por archivo',
  rust: 'la capa de Rust filtra por nombre de crate, no por archivo',
};

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new ChangedError('--changed necesita git y no se pudo ejecutar');
  if (r.status !== 0) {
    const why = (r.stderr || '').split('\n').find(Boolean) || `git ${args[0]} falló`;
    throw new ChangedError(`--changed: ${why.replace(/^fatal: /, '')}`);
  }
  return r.stdout.split('\0').filter(Boolean);
}

/**
 * Files that differ from `ref` in the working tree — staged, unstaged and
 * untracked, deleted ones excluded — as POSIX paths relative to `cwd`. A file
 * the change adds is part of the change, so untracked files count, but
 * `.flowtrace/` never does: the baselines would otherwise "change" every run.
 */
function listChangedFiles(cwd, ref = 'HEAD') {
  const scope = ['--', '.', ':(exclude).flowtrace'];
  const tracked = git(cwd, ['diff', '--name-only', '-z', '--relative', '--diff-filter=d', ref, ...scope]);
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', ...scope]);
  return [...new Set([...tracked, ...untracked])]
    .filter((f) => { try { return fs.statSync(path.join(cwd, f)).isFile(); } catch { return false; } })
    .sort();
}

/** Deepest directory (as an absolute path) that contains every file. */
function commonDir(absFiles) {
  const split = absFiles.map((f) => path.dirname(f).split(path.sep));
  let common = split[0];
  for (const parts of split.slice(1)) {
    let i = 0;
    while (i < common.length && i < parts.length && common[i] === parts[i]) i++;
    common = common.slice(0, i);
  }
  return common.join(path.sep) || path.sep;
}

/** Dotted module name of a .py file, or null when it cannot be imported by name. */
function pythonModule(abs) {
  const parts = [];
  let dir = path.dirname(abs);
  while (fs.existsSync(path.join(dir, '__init__.py'))) {
    parts.unshift(path.basename(dir));
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const stem = path.basename(abs, '.py');
  const name = (stem === '__init__' ? parts : [...parts, stem]).join('.');
  return name && name.split('.').every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) ? name : null;
}

/**
 * The filter for `files` in `lang`.
 * @returns {{none: true} | {prefix: string, files: string[], note: string|null}}
 * @throws {ChangedError} when the layer cannot express the change
 */
function scopeFor(lang, files, cwd) {
  if (UNSUPPORTED[lang]) {
    throw new ChangedError(`--changed no está soportado para ${lang}: ${UNSUPPORTED[lang]}.`);
  }

  if (lang === 'python') {
    const picked = files
      .filter((f) => f.endsWith('.py'))
      .map((f) => ({ file: f, module: pythonModule(path.resolve(cwd, f)) }))
      .filter((m) => m.module);
    if (!picked.length) return { none: true };
    const modules = [...new Set(picked.map((m) => m.module))].sort();
    const packages = picked.filter((m) => path.basename(m.file) === '__init__.py').map((m) => m.module);
    return {
      prefix: modules.join(','),
      files: picked.map((m) => m.file),
      note: packages.length ? `__init__.py selecciona el paquete entero: ${packages.join(', ')}` : null,
    };
  }

  // node and ts share the capture layer.
  const picked = files.filter((f) => NODE_EXT.has(path.extname(f)) && !NODE_MODULES_RE.test(f));
  if (!picked.length) return { none: true };
  const abs = picked.map((f) => path.resolve(cwd, f));
  if (picked.length === 1) return { prefix: abs[0], files: picked, note: null };
  const dir = commonDir(abs);
  if (dir === path.resolve(cwd) || path.relative(cwd, dir).startsWith('..')) {
    throw new ChangedError(
      `--changed: los ${picked.length} archivos cambiados no comparten un directorio más estrecho que el proyecto, ` +
      'y la capa de Node filtra por una sola subcadena de ruta. Cambia los archivos por directorio, o acota con --package-prefix <ruta> (sin --changed).'
    );
  }
  return {
    prefix: dir + path.sep,
    files: picked,
    note: `la capa de Node filtra por una sola ruta: se instrumenta ${path.relative(cwd, dir).split(path.sep).join('/')}/ entero`,
  };
}

/**
 * Copies `inFile` to `outFile` keeping only the spans declared in `files`.
 * A kept span whose parent was dropped is re-parented to its nearest kept
 * ancestor — what a capture limited to those files would have recorded, since
 * the layers only know the instrumented spans — so a baseline taken over the
 * whole project and a trace taken over the changed files compare like with like.
 *
 * @returns {Promise<{spans: number, withoutFile: number, enters: number}>}
 */
async function projectTrace(inFile, outFile, files) {
  const keep = new Set(files);
  // span_id -> the span an event under it hangs from: itself when kept, else
  // the nearest kept ancestor (null at the top).
  const effective = new Map();
  const out = fs.createWriteStream(outFile);
  const rl = readline.createInterface({ input: fs.createReadStream(inFile, { encoding: 'utf-8' }), crlfDelay: Infinity });
  const stats = { spans: 0, withoutFile: 0, enters: 0 };
  for await (const line of rl) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev === null || typeof ev !== 'object' || typeof ev.span_id !== 'string') continue;
    if (ev.event === 'enter') {
      stats.enters++;
      if (typeof ev.file !== 'string') stats.withoutFile++;
      const up = typeof ev.parent_id === 'string' ? (effective.get(ev.parent_id) ?? null) : null;
      if (typeof ev.file === 'string' && keep.has(ev.file)) {
        effective.set(ev.span_id, ev.span_id);
        stats.spans++;
        out.write(`${JSON.stringify({ ...ev, parent_id: up })}\n`);
      } else {
        effective.set(ev.span_id, up);
      }
    } else if (effective.get(ev.span_id) === ev.span_id) {
      out.write(`${line}\n`);
    }
  }
  await new Promise((resolve, reject) => { out.on('error', reject); out.end(resolve); });
  return stats;
}

module.exports = { ChangedError, NOTHING_TO_RUN, listChangedFiles, scopeFor, projectTrace };
module.exports._commonDir = commonDir;
module.exports._pythonModule = pythonModule;
