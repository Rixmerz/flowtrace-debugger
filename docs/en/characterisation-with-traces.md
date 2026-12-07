# Characterisation with traces

A characterisation (golden-master) test pins what code *does* today, so a
refactor can be checked against it. With FlowTrace the pinned thing is a trace:
record one before the change, record another after, and compare behaviour.

`flowtrace diff` (CLI) and `trace_behavior_diff` (MCP tool) do the comparison.
They are the same code. The older `trace_diff` only compares which methods ran
and their average durations; it does not see arguments, results or errors.

## Workflow

```bash
# 1. Record a baseline on the known-good revision and commit it.
flowtrace run -- python checkout.py          # writes .flowtrace/<timestamp>.jsonl
mkdir -p characterisation
cp .flowtrace/<timestamp>.jsonl characterisation/checkout.jsonl

# 2. After the change, record again and compare.
flowtrace run -- python checkout.py
flowtrace diff characterisation/checkout.jsonl .flowtrace/<new-timestamp>.jsonl
echo $?        # 0 same, 1 different, 2 usage / I/O error or incomplete comparison
```

Drive the program with a fixed input, and set a package prefix
(`flowtrace init` auto-detects one) so the trace holds your code and not the
frameworks under it.

Options: `--ignore-method <glob>` and `--ignore-key <key>` (both repeatable),
`--ignore-order`, `--no-error-msg`, `--no-normalize-addresses` (compare
memory addresses such as `0x7f3a…` verbatim instead of as `0x<addr>`), `--limit N` (samples per category, default
10; counts are always exact), `--json` (the same object the MCP tool returns).

## One command: `flowtrace check`

```bash
flowtrace check -- python checkout.py            # first run: records the baseline, exit 0
flowtrace check -- python checkout.py            # later runs: compare with it
flowtrace check --update -- python checkout.py   # replace the baseline
```

It runs the command under `flowtrace run` and compares with the same code as
`flowtrace diff`, so the ignore flags (`--ignore-key`, `--ignore-method`,
`--ignore-order`, `--no-error-msg`, `--no-normalize-addresses`,
`--ignore-file`, `--max-spans`) and the default normalisation work unchanged.

| Exit | Meaning |
|---|---|
| 0 | behaviour unchanged, or no baseline existed and this run became it |
| 1 | behaviour differs |
| 2 | could not run or compare: the command exited non-zero, no instrumented function ran, or the comparison was incomplete |

A failing command is exit 2 and never touches the baseline: a run that died
half way would otherwise be reported as "calls removed". Output is a single line
when unchanged; when different, the differing calls, at most `--limit` (default
5), then `… and N more` and the `flowtrace diff` command that shows all of them.

**Where baselines live.** `.flowtrace/baselines/<key>.jsonl` (plus a `<key>.json`
with the command and dates, and `<key>.current.jsonl`, the latest run). That is
the directory `flowtrace init` gitignores and `flowtrace run` already writes to,
so recording one does not dirty the working tree; the first `check` after
`git clone` records again instead of comparing. The key is a slug of the command
plus a hash of the command and its directory relative to the project, so several
checks coexist. Pin it with `--name` when the command will change (renaming a
script otherwise starts a new baseline, which records the refactored behaviour
as the truth). A baseline that CI must see is a committed trace compared with
`flowtrace diff`, as above.

### Commands that exit non-zero on purpose: `--allow-exit`

A CLI that returns 1 for "found differences", or the test of an error path,
exits non-zero by design. List its codes and it is traced and compared like any
other run:

```bash
flowtrace check --allow-exit 1 -- node lint-report.js      # one code
flowtrace check --allow-exit 1,3 -- node lint-report.js    # several
```

`--allow-exit` takes a comma-separated list of integers from 0 to 255; anything
else is a usage error (exit 2) before the command runs. A non-zero code that is
not listed stays exit 2 with the summary, and the message names the flag to use
if the code was expected.

The exit code is part of what is compared, in every run, with or without the
flag: the baseline's `<key>.json` stores it as `exitCode`, and a different code
is a difference (exit 1) shown as `! código de salida: 0 → 1` (the CLI prints Spanish) even when every traced
call is the same. It is listed before the calls, so `--limit` never cuts it, and
it also counts under `--changed`, because the command is run whole. A baseline
recorded before the field existed has no code to compare: that is "unknown", not
a difference; `--update` stores it.

A non-zero exit that is not the program's own (`flowtrace run` failing to start
the capture layer) cannot be told apart from it by its code, so listing 1 or 2
can let such a failure through to the comparison; an empty trace is still exit 2,
and then the end of the command's output is shown.

### Only the files you changed: `--changed`

```bash
flowtrace check --changed -- python checkout.py          # working tree vs HEAD
flowtrace check --changed HEAD~1 -- python checkout.py   # vs another ref
flowtrace run --changed -- python checkout.py            # the same limit, no comparison
```

The files are those of `git diff <ref>` (staged, unstaged and new untracked
ones; `.flowtrace/` never). They become the capture layer's own filter
(`FLOWTRACE_PACKAGE_PREFIX`), so what can be narrowed is what each filter can
say:

| Runtime | What `--changed` instruments |
|---|---|
| Node / TypeScript | exactly the changed files, however many: the layer's filter takes a comma-separated list of paths. A path containing a comma cannot be written in that list (it has no escape: `\` is the Windows path separator), so it is refused with exit 2 instead of being split in two; that includes a project directory whose own name has a comma |
| Python | the module of each file (found from the `__init__.py` chain). An `__init__.py` selects its whole package |
| Java, Go, Rust | exit 2 with a one-line reason; nothing is traced rather than everything |

With nothing to trace (no change, or none in a file of that runtime) it prints
why and exits 0 without running the command.

In `check` the baseline is always recorded over the whole project (a baseline
taken over whichever files differ today could not be compared with a later run
that differs in others), and `--changed` only narrows the run being compared.
Both traces are then reduced to the spans declared in the changed files, by the
`file` field of their `enter` events, with calls re-parented to the nearest
kept caller. That makes a directory- or package-wide filter harmless, and makes
the comparison say only what happened *in the files you touched*. If the
command never reaches them, `check` says so and exits 0; if it starts or stops
reaching them, that is a difference (exit 1). A baseline recorded before `file`
existed cannot be reduced: exit 2, re-record with `--update`.

## What is compared

Both traces are folded into call trees. A call's identity is
`lang|module|class|method`; its payload is its normalised `args`, `result` and
error type (and message, unless `--no-error-msg`). Sibling lists are aligned
with an LCS, so one inserted call does not turn every later sibling into a
difference. The verdict is `same` or `different`, with exact counts for:

- `calls_added`, `calls_removed`, `calls_reordered`
- `args_changed`, and `result_changed` (same arguments, different answer)
- `error_changed` (appeared, disappeared, or changed type), `error_msg_changed`
- `count_changed`: per-method call counts

Each sample carries the call path from the root and only the keys that differ.

## What is ignored or normalised by default

- Ignored: `ts`, `duration_ns`, `trace_id`, `span_id`, `parent_id`, `thread`,
  `file`, `line`, `visibility`, `depth`, and error stacks.
- `<redacted>` compares equal to `<redacted>`.
- Identity hashes (`Foo@1a2b3c`) and memory addresses (`0x7f3a9c0e1d40`,
  Python's `<Foo object at 0x...>`) are rewritten to a placeholder. Short hex
  constants such as `0xff` are compared as they are.
- Key order inside args/result is irrelevant.

## Adding ignores

Anything volatile that the capture layers do not already redact (generated ids,
wall-clock values) will show up as a difference. Name it:

```bash
flowtrace diff base.jsonl now.jsonl --ignore-key created_at --ignore-key 'result.order.id' \
  --ignore-method 'app.Logger.*'
```

- A bare key (`created_at`, `*_at`) matches at any depth. A path anchored at
  `args.` or `result.` matches exactly there; `*` stands for one segment.
- `--ignore-method` globs match `module.class.method`; a matching call is
  dropped together with everything it calls.

To make them permanent put a `characterisation.json` **next to the baseline**
(it is committed with it, so CI sees it), or in `.flowtrace/` (local only,
because `flowtrace init` gitignores that directory):

```json
{ "ignoreKeys": ["created_at", "result.order.id"],
  "ignoreMethods": ["app.Logger.*"],
  "ignoreOrder": false, "compareErrorMsg": true }
```

Flags add to the file's lists. Unknown keys in the file are an error (exit 2),
so a typo cannot silently weaken the comparison.

## Truncated values

A value cut by the capture layer is `<truncated:{prefix}...>`. Two such values
compare by their kept prefix only: equal prefixes count as equal, but this is
reported (`truncated_values`, and a warning) because the part beyond the prefix
was never seen. Differences inside the prefix are reported and flagged
`truncated`. Raise `max-arg-length` (0 = no truncation) when the large values
matter.

## Limits

- **Threads and async.** Order across threads or tasks is scheduling, not
  behaviour. When two traces span several threads and show added/removed/
  reordered calls, the output warns you. Use `--ignore-order` for such flows:
  siblings are then compared as an unordered set (and a real change inside a
  permuted list is still reported). Strict order is the default.
- **Cross-process.** Each file is one process's trace. Merge the files of a
  request first if you want to compare across a process hop; otherwise each
  process is compared on its own, and a span whose parent is not in the file is
  treated as a root.
- **Layers differ.** A Node trace and a Python trace of the same program have
  different shapes (nested functions, for instance). Compare like with like.
- **Size.** Work is bounded: past `--max-spans` (default 2,000,000) or the
  alignment budget the output says `truncated` / `complete: false`. An
  incomplete comparison never exits 0, because an unproven "same" must not pass
  a gate. Call counts still cover everything.
- A characterisation trace only pins the paths your driver exercised.
