# CLAUDE.md — DevLogs MCP Extension

## Build & Test Commands

```bash
npm run compile        # TypeScript → out/
npm run watch          # incremental build
npm run lint           # ESLint on src/
npm run test           # unit tests (Mocha, no VS Code instance needed)
npm run test:extension # full VS Code integration tests (slower)
npm run test:all       # both suites
npm run package        # build .vsix for distribution
```

**Deployed extension gotcha:** Changes to `src/` only affect `out/` after `npm run compile`. The *installed* extension at `~/.vscode-server/extensions/freetools.devlogs-mcp-0.3.0/out/` is a separate copy. After any change you want live in VS Code, run:

```bash
npm run compile && cp out/mcpServer.js ~/.vscode-server/extensions/freetools.devlogs-mcp-0.3.0/out/mcpServer.js
```

Then reload the VS Code window (`Ctrl+Shift+P` → *Developer: Reload Window*). The MCP server process is started by the extension host on activation, so a window reload is required to pick up the new binary.

---

## Architecture Overview

```
extension.ts       VS Code entry point — wires activation, commands, status bar
logStore.ts        In-memory ring-buffer singleton (2000 entries default)
logCollector.ts    Patches OutputChannel factory + console.* in the same process
mcpServer.ts       HTTP server (:3939) — OAuth, SSE transport, Streamable HTTP transport, /webview-log
screenshotter.ts   Cross-platform screen capture (macOS / Linux / WSL / Windows)
webviewBridge.ts   postMessage-based webview bridge (same-extension use only)
```

Data always flows into `logStore`. The MCP server reads from it on every tool call (in-memory, synchronous).

When editing user-facing documentation, describe the current behavior directly. Do not frame instructions as changes from a previous version unless you are writing the changelog.

---

## HTTP Server (`mcpServer.ts`)

The server binds to **`0.0.0.0`** (not `127.0.0.1`). This is required for the webview renderer on the Windows host to reach the server when running under WSL2. Do not change this back to `127.0.0.1`.

### Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/.well-known/oauth-protected-resource` | RFC 9728 — advertises auth server URL |
| `GET` | `/.well-known/oauth-authorization-server` | RFC 8414 — discovery doc |
| `POST` | `/oauth/register` | Dynamic client registration (RFC 7591) |
| `GET` | `/oauth/authorize` | Auto-redirects to `redirect_uri` with a one-time code |
| `POST` | `/oauth/token` | Exchanges code for bearer token |
| `GET` | `/sse` | Legacy SSE transport (MCP 2024-11-05) — Claude Desktop / Copilot |
| `POST` | `/message` | Legacy JSON-RPC POST for SSE clients |
| `POST` | `/mcp` | Streamable HTTP transport (MCP 2025-03-26) — Claude Code VS Code extension |
| `POST` | `/sse` (alias) | Same as `/mcp` — some clients POST to the configured SSE URL |
| `POST` | `/webview-log` | HTTP log ingestion for third-party extensions and webviews (see below) |

### `/webview-log` — third-party log ingestion

This endpoint lets extensions in *other* Extension Host processes push logs into the DevLogs buffer. It accepts:

```json
{ "level": "log|info|warn|error|debug", "channel": "<string>", "message": "<string>", "timestamp": "<ISO 8601>" }
```

Returns `204`. Malformed bodies are silently ignored.

**Why this exists:** The `logCollector` console patch only affects the process DevLogs MCP activates in. A separate extension's `console.log` calls are invisible to it. The HTTP endpoint is the cross-process bridge. See the README integration guide for copy-paste client code.

### OAuth

The OAuth flow is local-only and issues tokens automatically — no user credentials are involved. Tokens are random UUIDs stored in `_oauthTokens: Set<string>`. They expire after 24 h (`expires_in: 86400`); clients re-authenticate by repeating the full flow.

## Debugging with DevLogs MCP

The **DevLogs MCP** extension (`freetools.devlogs-mcp`) exposes VS Code runtime logs as MCP tools. Use `mcp__devlogs-mcp__*` tools to inspect logs and take screenshots without asking the user to paste output.

Implementation surface:
- `src/extension.ts` wires activation, configuration, the status bar, and MCP server lifecycle.
- `src/logCollector.ts` captures Output channels and the Extension Host console.
- `src/webviewBridge.ts` forwards webview console output back to the extension host.
- `src/mcpServer.ts` serves the MCP tools over HTTP and SSE.
- `src/screenshotter.ts` handles screen capture.
- `src/logStore.ts` stores the in-memory ring buffer.

Workspace registration belongs in `.vscode/mcp.json` with a top-level `servers` object. Do not put MCP server definitions in `settings.json`.

### Two-window setup (required)
DevLogs MCP runs in the **Extension Development Host (EDH)** window (opened with F5), not the main window. The main window should show `Dev MCP off`; the EDH status bar shows `Dev MCP :3939` once the server is running. Clicking the status bar toggles the server; use `DevLogs MCP: Show Claude Config` when you need the setup snippet. If the port is already in use, stop the server in the main window first.

### Log channels

| Source | Captured data | Notes |
|---|---|---|
| `output-channel` | Output channels created after capture starts | The `channel` field is the Output channel name |
| `extension-host` | Node.js `console.*` from the extension host | The `channel` field is `ExtensionHost` |
| `webview` | Browser-side console output from webviews | The `channel` field is the panel id passed to `registerWebviewPanel()` |

The webview bridge injects a script from `getInjectionScript()` as the first `<script>` in the panel HTML. That script forwards console and unhandled error events back to the extension host via `vscode.postMessage`, where `logCollector.ingestWebviewLog()` stores them.

### Proactive debugging workflow
- **Start of session**: call `list_channels` + `get_log_summary` to see what is flowing.
- **After a code change + reload**: call `get_log_tail` to confirm the change took effect and check for new errors.
- **Webview or panel issues**: filter `get_logs` on `source: 'webview'`.
- **Extension host or output channel issues**: filter `get_logs` on `source: 'extension-host'` or `source: 'output-channel'`.
- **"Nothing happened"**: call `get_log_tail` + `get_screen_screenshot` together.

### Non-obvious wiring details
- `logCollector.startCapture()` monkey-patches `vscode.window.createOutputChannel` and `console.*`.
- `webviewBridge.registerWebviewPanel()` listens for `__devlogs_mcp__` messages and writes them to the store.
- The MCP server in `src/mcpServer.ts` exposes `get_logs`, `get_log_tail`, `get_log_summary`, `clear_logs`, `list_channels`, `get_screen_screenshot`, and `get_screenshot_info`.

### Gotchas
- The log buffer defaults to 2000 entries and is capped by `devlogsMcp.maxLogEntries`.
- On WSL/remote, the extension resolves a routable server host automatically so webviews and external clients can connect.

---

## WSL2 Specifics

### Screenshot capture

`screenshotter.ts` detects WSL via `WSL_DISTRO_NAME` env var or `/proc/version` containing "microsoft". On WSL it shells out to `powershell.exe` (the Windows host binary, available at `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe` and usually on PATH in standard WSL2).

**DPI awareness is mandatory.** Before any `System.Windows.Forms` call the PowerShell script runs:

```powershell
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class Win32DPI { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
[Win32DPI]::SetProcessDPIAware()
```

Without it, .NET returns logical coordinates (scaled) and `CopyFromScreen` captures only the top-left fraction of a HiDPI display.

**Path translation.** PowerShell runs on Windows and cannot write to a bare Linux path like `/tmp/foo.png`. `captureWsl()` converts the Linux path to a Windows UNC path with `wslpath -w` (e.g. `\\wsl.localhost\Ubuntu\tmp\foo.png`) before passing it to PowerShell. The PNG is then read back from the original Linux path.

### Webview-to-server networking

In WSL2, VS Code webviews render on the Windows desktop. `127.0.0.1` from Windows points to the Windows loopback, not the WSL server — so the webview cannot POST to `http://127.0.0.1:3939`.

Do **not** use `vscode.env.asExternalUri` to resolve this — it returns `127.0.0.1` unchanged in a local WSL session, which is still wrong.

The correct approach: detect WSL via `WSL_DISTRO_NAME` env var (or `/proc/version` as fallback), then get the VM's routable IP with `execSync('hostname -I')`. Build the URL directly. This is synchronous and runs at activation time. The VM IP changes on WSL restart, so never hardcode it.

Server-side requirement: bind to `0.0.0.0` (not `127.0.0.1`) — devlogs-mcp ≥ 0.3.0 does this.

Client-side requirement: use the `hostname -I` IP in the URL — the reference `devbridge.ts` snippet in the README does this.

---

## logStore

Singleton module. `push(source, level, message, channel?)` appends an entry and evicts the oldest when the buffer exceeds `_maxEntries`. The ID counter never resets (not even on `clear()`), so IDs are safe as cursor values.

Sources: `'ext-host'`, `'output'`, `'webview'`. The `/webview-log` endpoint always uses source `'webview'`.

---

## MCP Tools

| Tool | Implementation |
|------|---------------|
| `get_logs` | `store.query(…)` |
| `get_log_tail` | `store.tail(n)` |
| `get_log_summary` | `store.summary()` |
| `clear_logs` | `store.clear()` |
| `list_channels` | `store.query({ limit: 10000 })` + Set dedup |
| `get_screen_screenshot` | `screenshotter.captureScreen(opts)` |
| `get_screenshot_info` | `screenshotter.checkAvailability()` |

`handleRpc()` is `async` only for the screenshot path; all log tools resolve synchronously.

---

## Testing

Unit tests (`npm test`) run without a VS Code instance and complete in ~2 s. They cover `logStore`, `logCollector`, `mcpServer` HTTP/JSON-RPC, and `screenshotter` platform detection.

Integration tests (`npm run test:extension`) launch a real Extension Host. Run these before publishing.

The `/webview-log` endpoint is tested in `mcpServer.test.ts` — POST a valid body and verify the entry appears in `store.tail(1)`.
