/**
 * The FLOWTRACE_PACKAGE_PREFIX filter, shared by the CJS hook and the ESM
 * loader so the two cannot disagree on which files they instrument (they once
 * disagreed on .mts/.cts).
 *
 * The value is a path substring, or a comma-separated list of them: a file
 * matches when its path contains any entry. That is the shape Python's filter
 * already has, and what lets `flowtrace run --changed` name several files
 * exactly instead of falling back to their common directory.
 *
 * A value with no comma is used verbatim, so a single prefix behaves exactly as
 * it did before lists existed. Once there is a comma it is a separator, and an
 * entry cannot itself contain one: there is no escape, because `\` is the path
 * separator on Windows. Entries are trimmed and empty ones dropped — an empty
 * entry would match every path (`includes('')`) and silently undo the filter.
 */

/**
 * @param {string} filename - absolute path of the file being loaded
 * @param {string} prefix   - the (non-empty) FLOWTRACE_PACKAGE_PREFIX value
 * @returns {boolean}
 */
export function matchesPrefix(filename, prefix) {
  if (!prefix.includes(',')) return filename.includes(prefix);
  return prefix.split(',').some((entry) => {
    const p = entry.trim();
    return p !== '' && filename.includes(p);
  });
}
