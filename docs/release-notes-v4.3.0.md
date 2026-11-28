# FlowTrace v4.3.0 Release Notes

**Compare two traces of the same flow, and open the function a span came from.**

---

## Highlights

- **Behavioural trace comparison.** `flowtrace diff <base> <current>` (CLI) and `trace_behavior_diff` (MCP) align the two call trees and report exactly what changed: calls added, removed or reordered, changed arguments, a changed result for the same arguments, errors appearing or disappearing, and per-method count changes. Durations, ids, threads and `file`/`line` are ignored. It is a characterisation (golden-master) check for code you are about to change. See [docs/en/characterisation-with-traces.md](en/characterisation-with-traces.md).
- **`file` and `line` on `enter` events** in every file-writing capture layer (Java, Python, Node/TypeScript, Go, Rust). A consumer can now join a span to the function that declares it. `trace_find_error` returns them on each step of the failing path.
- **Fewer spans the program did not cause.** Python, Node/TypeScript and Java no longer record the capture layer's own serialisation (`__repr__`, `toJSON`, `toString()`) as spans.
- **Fixes from real-project trials** on a Java (Spring) project and a large Python project: `mvn test` now traces the forked test JVM, `flowtrace run` no longer edits `.gitignore`, and a traced Python script can import its siblings.
- **Schema v2 is unchanged** in version. `enter` gained the optional `file` and `line`; a trace written before 4.3.0 still validates.

---

## Breaking changes

None. The new fields are optional and every consumer keeps reading older traces. `flowtrace run -o <file>` now starts from an empty file; pass `--append` for the previous behaviour.

---

## Using the diff

```bash
npm install -g @rixmerz/flowtrace@4.3.0
flowtrace run -o before.jsonl -- python app.py
# ... change the code ...
flowtrace run -o after.jsonl -- python app.py
flowtrace diff before.jsonl after.jsonl
```

Exit status: 0 same, 1 different, 2 usage or I/O error or an incomplete comparison. `--json` prints the object the MCP tool returns. Ignore lists (`--ignore-method`, `--ignore-key`, or `characterisation.json`) may carry the reason an entry is ignored, and the reason is printed with the ignored counts. `--no-normalize-addresses` compares memory addresses verbatim.

---

## Fixes since 4.2.0

- **Python:** a generator's span no longer stays the current parent after it yields (`@contextmanager` bodies were attributed to the generator). The script's directory is on `sys.path[0]`, so `flowtrace run -- python tests/runtests.py` can import siblings. `FLOWTRACE_SAFE_REPR=1` (opt-in) renders objects with a Python `__repr__` without calling it; the default is unchanged.
- **Java:** `flowtrace run -- mvn test` (and Gradle) injects the agent through `JAVA_TOOL_OPTIONS`, which the forked surefire JVM inherits, and an empty trace now prints a warning naming the likely causes. `flowtrace init` no longer picks the parent POM's groupId. The tracer's own `toString()` calls are not recorded.
- **CLI:** `-o` is resolved against the directory `run` was started in, `run` never plants `.flowtrace/` in a subdirectory, and `diff` normalises cut and low addresses.
- **Rust:** a function whose body shares a line with its braces is left uninstrumented rather than reporting a wrong column, and the location test no longer shares spans with its neighbours.

Full list: [CHANGELOG.md](../CHANGELOG.md).

---

## Versions

| Component | Version |
|-----------|---------|
| `@rixmerz/flowtrace` (CLI) | 4.2.0 → 4.3.0 |
| FlowTrace Claude Code plugin and marketplace | 2.9.0 → 2.10.0 |
| `@flowtrace/mcp-server` | 2.3.0 → 2.4.0 |
| Node capture | 2.2.0 → 2.3.0 |
| Python capture (`flowtrace-runtime`) | 2.2.0 → 2.3.0 |
| Java extension | 2.2.0 → 2.3.0 |
| Rust capture layer (`flowtrace`, `flowtrace-tracing`, `flowtrace-rust`) | 0.1.0 → 0.2.0 |
| Go capture | no version, a module path only (code changed) |
| `@rixmerz/flowtrace-browser` | 2.3.0 (unchanged) |
| Dashboard | 2.2.0 (unchanged) |

The CHANGELOG's [4.3.0] entry lists every manifest, including the ones that did not move.
