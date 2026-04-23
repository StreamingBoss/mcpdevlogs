# Architecture

This document describes how DevLogs MCP is structured internally.
It is aimed at contributors and at developers integrating the extension
into their own VS Code extension workflow.

---

## Module overview

```mermaid
graph TD
    EXT["extension.ts<br/><i>VS Code entry point</i>"]
    LS["logStore.ts<br/><i>In-memory ring-buffer</i>"]
    LC["logCollector.ts<br/><i>Output channel + console interceptor</i>"]
    MCP["mcpServer.ts<br/><i>HTTP/SSE MCP server</i>"]
    WB["webviewBridge.ts<br/><i>Webview JS injection + postMessage</i>"]
    SS["screenshotter.ts<br/><i>Cross-platform screen capture</i>"]

    EXT --> LC
    EXT --> MCP
    EXT --> WB
    LC --> LS
    WB --> LS
    MCP --> LS
    MCP --> SS
```

---

## Data flow

```mermaid
flowchart LR
    subgraph vscode["VS Code Extension Host"]
        OC["OutputChannel.appendLine()"]
        CON["console.log / warn / error()"]
        WV["Webview postMessage"]
        STORE[("logStore\nring-buffer")]

        OC --> STORE
        CON --> STORE
        WV --> STORE
    end

    subgraph ext["Third-party Extension Host / Webview"]
        EH["extension host fetch()"]
        WVB["webview fetch() (injected bridge)"]
    end

    EH -- "POST /webview-log" --> server
    WVB -- "POST /webview-log" --> server

    subgraph server["mcpServer  :3939"]
        OAUTH["OAuth endpoints\n/oauth/* + /.well-known/*"]
        SSE["GET /sse\nSSE stream (legacy)"]
        POST["POST /message\nJSON-RPC 2.0 (legacy)"]
        MCP["POST /mcp\nStreamable HTTP (2025-03-26)"]
        SCR["screenshotter\nOS screen capture"]
    end

    STORE --> server
    OS["OS screen\n(scrot / screencapture / PowerShell)"] --> SCR
    CLIENT["Claude Desktop\n/ GitHub Copilot"] -- "subscribe" --> SSE
    CLIENT -- "tool call" --> POST
    SSE -- "log/screenshot result" --> CLIENT
    CC["Claude Code\n(VS Code extension)"] -- "OAuth" --> OAUTH
    CC -- "tool call" --> MCP
    MCP -- "JSON-RPC response" --> CC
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

**What extension developers must do to be captured:**

The key rule is: **call `vscode.window.createOutputChannel()` after
DevLogs MCP has activated**.  In practice this means:

1. **Nothing special is needed for most extensions.**  `onStartupFinished`
   fires very early — before the user can interact with VS Code and before
   most extensions create their channels.  If your extension activates on
   `onStartupFinished`, `onCommand`, `workspaceContains:*`, or any other
   event that fires _after_ VS Code finishes loading, your channel will be
   created after DevLogs MCP and will be captured automatically.

2. **Extensions that activate on `*` (star) or very early events are the
   exception.**  Built-in extensions like Git use `*` activation, so their
   channels exist before DevLogs MCP can patch the factory.  There is no
   workaround for these without modifying VS Code itself.

3. **If you own the target extension and need its channel captured, you have
   two options:**
   - Change its `activationEvents` to something later than
     `onStartupFinished` (e.g. `onCommand`, `onLanguage`), so DevLogs MCP
     patches the factory first.
   - Alternatively, instead of using `vscode.window.createOutputChannel`,
     route your log calls through `console.log / .warn / .error` — those
     are intercepted regardless of activation order because the console
     patch happens at the Node.js process level, not per-channel.

4. **If you only need to observe your own extension's output**, the cleanest
   approach is to call `store.push()` (or a thin wrapper around it) directly
   from your logging code, bypassing the OutputChannel interception entirely.
   This is possible if you take DevLogs MCP as a dev dependency or use its
   exported API when it is available.

**Summary table:**

| Channel origin | Captured? | Why |
|----------------|-----------|-----|
| Any extension with `onStartupFinished` or later activation | ✅ Yes | Channel created after factory is patched |
| Built-in channels (`Git`, `TypeScript`, etc.) | ❌ No | Created before `onStartupFinished` fires |
| Your own extension using `console.*` | ✅ Yes | Console is patched at process level, regardless of order |
| Your own extension calling `store.push()` directly | ✅ Yes | Bypasses interception entirely |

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
over two transports and a built-in OAuth 2.0 authorization server.

### OAuth 2.0 (local, no real auth)

Newer MCP clients (Claude Code VS Code extension ≥ 2.1) require OAuth before
connecting. The server satisfies this with a minimal, localhost-only OAuth
implementation — no credentials are ever entered; tokens are random UUIDs
issued automatically.

| Endpoint | Purpose |
|----------|---------|
| `GET /.well-known/oauth-protected-resource[/sse]` | RFC 9728 resource metadata — advertises the auth server URL |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 discovery — lists `authorization_endpoint`, `token_endpoint`, `registration_endpoint` |
| `POST /oauth/register` | RFC 7591 dynamic client registration — echoes `redirect_uris` back (required by MCP SDK) |
| `GET /oauth/authorize` | Immediately redirects to `redirect_uri` with a one-time `code` |
| `POST /oauth/token` | Exchanges the code for a bearer token (`expires_in: 86400`) |

Issued tokens are stored in `_oauthTokens: Set<string>` for the lifetime of
the server process. No refresh tokens are issued; clients simply re-authenticate
when the token expires.

### Transports

#### Legacy SSE (MCP 2024-11-05) — Claude Desktop, GitHub Copilot

```mermaid
sequenceDiagram
    participant C as Claude Desktop
    participant S as mcpServer (:3939)

    C->>S: GET /sse
    S-->>C: SSE event: endpoint → /message?clientId=N

    loop Tool calls
        C->>S: POST /message?clientId=N (JSON-RPC 2.0)
        S-->>C: SSE event: JSON-RPC response
    end
```

Each connected client gets a unique `clientId`.  The server maps client IDs
to their open `ServerResponse` objects in `_clients: Map<string, SseClient>`.

#### Streamable HTTP (MCP 2025-03-26) — Claude Code VS Code extension

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant S as mcpServer (:3939)

    note over C,S: OAuth flow completes first (see above)

    loop Tool calls
        C->>S: POST /mcp (JSON-RPC 2.0, Authorization: Bearer …)
        alt Accept: text/event-stream
            S-->>C: SSE frame: event: message\ndata: JSON-RPC response
        else Accept: application/json
            S-->>C: JSON-RPC response body
        end
    end
```

`POST /sse` is also accepted as an alias for `POST /mcp` because some clients
derive the POST URL from the configured SSE endpoint URL.

### JSON-RPC dispatch

`handleRpc()` is a pure function: it takes an `McpRequest` and returns an
`McpResponse`.  All tool execution happens synchronously (the log store is
in-memory) so no async plumbing is needed inside the RPC layer.

### Tools

| Tool | Backend call |
|------|--------------|
| `get_logs` | `store.query(…)` |
| `get_log_tail` | `store.tail(n)` |
| `get_log_summary` | `store.summary()` |
| `clear_logs` | `store.clear()` |
| `list_channels` | `store.query({ limit: 10000 })` + Set dedup |
| `get_screen_screenshot` | `screenshotter.captureScreen(opts)` |
| `get_screenshot_info` | `screenshotter.checkAvailability()` |

Note: `handleRpc()` is declared `async` to accommodate the screenshot capture path; all log-only tools resolve synchronously.

---

## screenshotter

`screenshotter.ts` provides cross-platform screen capture without touching Electron or any VS Code API — it runs entirely in the MCP server's plain Node.js process.

```mermaid
flowchart TD
    CALL["captureScreen(opts)"] --> PLAT{Platform?}
    PLAT -- macOS --> MAC["screencapture -x -Dn out.png"]
    PLAT -- "Linux + WSL detected" --> WSL["wslpath -w tmpPath\npowershell.exe + .NET Forms.Screen\n(DPI-aware, captures Windows desktop)"]
    PLAT -- "Linux (native)" --> LIN["scrot / gnome-screenshot / import fallback chain"]
    PLAT -- Windows --> WIN["PowerShell + .NET Forms.Screen\n(DPI-aware)"]
    MAC & WSL & LIN & WIN --> READ["fs.readFile → base64 PNG"]
    READ --> RET["ScreenshotResult\n{ data, mimeType, width, height, timestamp }"]
```

**WSL detection:** `isWsl()` checks the `WSL_DISTRO_NAME` environment variable first, then falls back to reading `/proc/version` for "microsoft". When WSL is detected on Linux, `captureWsl()` is used instead of `captureLinux()`.

**Why WSL needs special handling:** VS Code in a WSL remote session renders its UI on the Windows desktop, not on any Linux-side display. Linux tools like `scrot` can only capture a WSL-side X display (via WSLg or a third-party X server), so they would miss the VS Code window entirely. `captureWsl()` shells out to `powershell.exe` — the Windows host binary that is on the PATH in standard WSL2 installs — which captures the real Windows desktop via .NET `System.Windows.Forms`.

**DPI awareness:** Both the WSL and Windows paths call `[Win32.DPI]::SetProcessDPIAware()` (via P/Invoke) before any `System.Windows.Forms` call. Without this, .NET returns DPI-scaled logical coordinates (e.g. 2560×1440 on a 4K display at 150% scaling) and `CopyFromScreen` captures only the top-left quarter of the screen. With it, `VirtualScreen` returns physical pixels and the full desktop is captured.

**Temp file path conversion:** PowerShell runs on the Windows host and cannot write to a bare Linux path like `/tmp/foo.png`. `captureWsl()` translates the Linux path to a Windows UNC path using `wslpath -w` (e.g. `\\wsl.localhost\Ubuntu\tmp\foo.png`) before passing it to PowerShell. The PNG is then read back from the original Linux path on the WSL side.

`checkAvailability()` performs a dry-run (no file written) and returns which OS tool will be used — useful for clients to call before attempting a capture on a headless CI machine. On WSL it checks that `powershell.exe` is on the PATH rather than looking for `scrot`.

---

## HTTP log ingestion — `POST /webview-log`

Third-party VS Code extensions that run in a **separate Extension Host process** cannot rely on the console patch in `logCollector` (which only affects the process DevLogs MCP activates in). For these extensions the server exposes a plain HTTP ingestion endpoint:

```
POST /webview-log
Content-Type: application/json

{ "level": "log"|"info"|"warn"|"error"|"debug",
  "channel": "<string>",
  "message": "<string>",
  "timestamp": "<ISO 8601>" }
```

The endpoint responds `204 No Content`. Malformed bodies are silently discarded.

**Use cases:**

| Caller | Mechanism |
|--------|-----------|
| Extension host (Node.js) | `fetch(endpoint, { method: 'POST', … })` — no dependency on DevLogs MCP source |
| Webview (browser JS) | Same `fetch` call, injected as a `<script>` tag in the webview HTML |

**WSL2 networking:** The server binds to `0.0.0.0` (not `127.0.0.1`) so the Windows-side webview renderer can POST to it. Do not use `vscode.env.asExternalUri` to resolve the URL — it returns `127.0.0.1` unchanged in a local WSL session, which the Windows renderer cannot reach. Instead, detect WSL via `WSL_DISTRO_NAME` (or `/proc/version`) and substitute the VM's routable IP obtained from `hostname -I`. See the README integration guide for copy-paste code.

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
| `screenshotter.test.ts` | Plain Mocha | `checkAvailability()`, platform detection, error paths |
| `extension.test.ts` | vscode-test | Full activation, command registration, VS Code API integration |

The split means the fast unit tests (`npm test`) run without a VS Code
instance and complete in under two seconds, while the slower integration
tests (`npm run test:extension`) run only when you need to verify the full
VS Code integration.
