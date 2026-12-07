---
name: flowtrace-analysis
description: Record what code actually does at runtime. Use when a bug has no cause visible in the source, or to pin behaviour before refactoring code that has no tests.
---

`flowtrace` is on PATH (do not use npx or hand-wire a capture layer). Run it from the project, with a fixed input.

## Bug with no visible cause

```
flowtrace run -- <command>     # writes .flowtrace/<timestamp>.jsonl
flowtrace summary              # first error, call path to it, counts; 12 lines max
```

`flowtrace run --changed -- <command>` traces only the files in `git diff` (Node/TS and Python; other runtimes exit 2).
For more than the summary: MCP `trace_tree`, `log_search`, `log_aggregate`. `flowtrace://runtimes` lists supported runtimes and cross-process propagation; read it before saying a runtime is unsupported.

## Refactor without tests

```
flowtrace check -- <command>              # first run records the baseline (exit 0)
# ...change the code...
flowtrace check -- <command>              # 0 same, 1 differs (lists the calls), 2 could not run or compare
flowtrace check --update -- <command>     # accept the new behaviour
```

A command that exits non-zero is exit 2; if that is its expected result (a CLI returning 1 for "found differences"), add `--allow-exit 1`. The exit code is compared like any other behaviour.

`--changed` works here too. A volatile value (id, timestamp) shows up as a difference: add `--ignore-key <name>` or `--ignore-method <glob>`, never an ignore just to get exit 0. Two stored traces: `flowtrace diff base.jsonl new.jsonl`.

## Reading a trace

- A method missing from the trace was not instrumented, not necessarily not run. An empty trace is almost always the package prefix (`--package-prefix`: a path in Node/TS, a package or module name elsewhere).
- `enter` with no `exit`: the process died inside that call.
- `<truncated:...>` is a clipped value: raise `capture.maxArgLength` in `.flowtrace/config.json` and re-run.
- One file can hold many `trace_id`s: scope to one before concluding. Across processes one chain should share one `trace_id`; two ids mean a hop dropped `traceparent`.
- A parent shorter than its child (negative self time) started async work and returned; report the child's duration.
