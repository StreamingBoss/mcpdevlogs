# Architecture

This document describes how DevLogs MCP is structured internally.
It is aimed at contributors and at developers integrating the extension
into their own VS Code extension workflow.

---

## Module overview

```
src/
 ├── extension.ts       VS Code entry point — wires everything together
 ├── logStore.ts        In-memory ring-buffer — the single source of truth
 ├── logCollector.ts    Intercepts Output channels + Extension Host console
 ├── mcpServer.ts       HTTP/SSE MCP server — exposes tools to AI clients
 └── webviewBridge.ts   JS injection script + postMessage handler for webviews
```

---

## Data flow

```
┌─────────────────────────────────────────┐
│  VS Code Extension Host process         │
│                                         │
│  OutputChannel.appendLine()  ──────┐    │
│  console.log/warn/error()    ──────┼──▶ logStore (ring buffer)
│  Webview postMessage         ──────┘    │      │
│                                         │      │
│  mcpServer (HTTP :3939)  ◀─────────────────────┘
│    GET  /sse      ← Claude subscribes   │
│    POST /message  ← Claude calls tools  │
└─────────────────────────────────────────┘
          ▲
          │  MCP over HTTP/SSE
          │
   Claude Desktop / any MCP client
```

---

## logStore

The store is a plain module-level singleton — no class, no dependency
injection.  This keeps import graphs simple and makes it trivial to share
state between the collector and the server without any wiring.

**Ring-buffer eviction:** When `_entries.length > _maxEntries`, the oldest
entries are removed with a single `splice(0, overflow)` call.  This is O(n)
but acceptable because eviction is rare (once every `maxEntries` pushes) and
`maxEntries` is typically 2000.

**ID counter:** The counter is never reset, not even by `clear()`.  This
ensures that IDs remain globally unique within an Extension Host process
lifetime, which makes them safe to use as cursor values in "give me entries
after ID X" queries (a future feature).

---

## logCollector

### Output channel interception

VS Code does not expose events for OutputChannel writes.  The only reliable
interception point is `vscode.window.createOutputChannel` itself.

We replace it with a wrapper that calls the original factory and then
monkey-patches `append` and `appendLine` on the returned object.  The
original functions are preserved via `.bind()` so they continue to write to
the real output panel.

**Limitation:** Channels created _before_ the extension activates are not
captured.  `onStartupFinished` activation minimises this window, but core
VS Code channels (e.g. "Git") will not appear.

### Console interception

`console.log`, `.info`, `.warn`, `.error`, `.debug` are replaced with thin
wrappers.  Each wrapper:
1. Calls `store.push()` with the formatted message.
2. Calls the original function so the Extension Development Host DevTools
   console continues to work normally.

`startCapture` is idempotent — calling it twice skips the patch and returns
immediately.  `stopCapture` restores the originals and sets `_active = false`.

---

## mcpServer

The server implements the [MCP specification](https://modelcontextprotocol.io/specification)
over HTTP + SSE, which is the transport used by Claude Desktop.

### Transport

```
Client (Claude Desktop)
  │
  ├── GET /sse        — opens SSE stream, receives "endpoint" event with
  │                     the POST URL for this client: /message?clientId=N
  │
  └── POST /message?clientId=N  — sends a JSON-RPC 2.0 request body
                                   server routes the response back over SSE
```

Each connected client gets a unique `clientId`.  The server maps client IDs
to their open `ServerResponse` objects in `_clients: Map<string, SseClient>`.

### JSON-RPC dispatch

`handleRpc()` is a pure function: it takes an `McpRequest` and returns an
`McpResponse`.  All tool execution happens synchronously (the log store is
in-memory) so no async plumbing is needed inside the RPC layer.

### Tools

| Tool | Store function called |
|------|-----------------------|
| `get_logs` | `store.query(…)` |
| `get_log_tail` | `store.tail(n)` |
| `get_log_summary` | `store.summary()` |
| `clear_logs` | `store.clear()` |
| `list_channels` | `store.query({ limit: 10000 })` + Set dedup |

---

## webviewBridge

### Injection script

`getInjectionScript()` returns a self-executing JavaScript string that:
- Replaces `console.log/info/warn/error/debug` in the webview's window.
- Adds `window.addEventListener('error', …)` and `unhandledrejection` handlers.
- Calls `acquireVsCodeApi().postMessage({ type: '__devlogs_mcp__', … })` for
  every intercepted call.

Because the script uses only `acquireVsCodeApi` (always available in VS Code
webviews) and no external dependencies, it works in any webview regardless of
the framework used (plain HTML, React, etc.).

### Message routing

`registerWebviewPanel(panel, id)` attaches an `onDidReceiveMessage` listener.
Only messages with `type === '__devlogs_mcp__'` are processed; all other
messages are silently ignored so the bridge does not interfere with the
host extension's own postMessage protocol.

---

## Testing strategy

| Suite | Runner | What it tests |
|-------|--------|---------------|
| `logStore.test.ts` | Plain Mocha | Store logic — pure Node, fast |
| `logCollector.test.ts` | Plain Mocha | Console patching, `detectLevel`, webview ingestion |
| `mcpServer.test.ts` | Plain Mocha | HTTP server lifecycle, SSE handshake, JSON-RPC |
| `extension.test.ts` | vscode-test | Full activation, command registration, VS Code API integration |

The split means the fast unit tests (`npm test`) run without a VS Code
instance and complete in under two seconds, while the slower integration
tests (`npm run test:extension`) run only when you need to verify the full
VS Code integration.
