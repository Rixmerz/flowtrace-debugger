# FlowTrace — Claude Code plugin

A skill saying when to trace and which commands to run, the trace-analysis MCP
server (`log_*` and `trace_*` tools, the `flowtrace://runtimes` resource), and
`flowtrace` on PATH.

```
/plugin marketplace add Rixmerz/flowtrace-debugger
/plugin install flowtrace@rixmerz-flowtrace
```

## No build step

A plugin install copies a directory and never builds, so `.mcp.json` points at
`mcp/server.bundle.js`, a committed single-file esbuild bundle that runs with no
`node_modules`. After touching `mcp-server/src`:

```bash
make bundle-mcp     # rebuild plugin/mcp/server.bundle.js
make check-bundle   # verify it is current and boots in an empty directory
```
