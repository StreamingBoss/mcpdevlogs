# Changelog

All notable changes to **DevLogs MCP** are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/).

---

## [Unreleased]

### Added
- **OAuth 2.0 server** built into `mcpServer` so that Claude Code (VS Code extension) can authenticate against the local server without external infrastructure. The flow uses dynamic client registration (RFC 7591) and immediately issues tokens — no real user login required for a local dev tool.
  - `GET /.well-known/oauth-protected-resource` — RFC 9728 resource metadata (also matches the `/sse` sub-path the client probes).
  - `GET /.well-known/oauth-authorization-server` — RFC 8414 authorization server metadata.
  - `POST /oauth/register` — dynamic client registration; echoes `redirect_uris` back as required by the MCP SDK validator.
  - `GET /oauth/authorize` — immediately redirects with an auth code (no login UI needed for localhost).
  - `POST /oauth/token` — exchanges the code for a bearer token.
- **Streamable HTTP transport** (`POST /mcp` and `POST /sse`) — supports the MCP 2025-03-26 streamable-HTTP transport used by the Claude Code VS Code extension. Responds with plain JSON or `text/event-stream` depending on the client's `Accept` header.
- Debug file logger (`/tmp/devlogs-mcp-debug.log`) active during development to surface incoming requests without requiring the VS Code Developer Tools console.

### Fixed
- `sendSseEvent` was JSON-stringifying the `endpoint` URL string, producing a double-quoted value (e.g. `"/message?clientId=1"`). The MCP SSE spec requires the raw URI; clients were literally POSTing to `%22/message%22`. Now plain strings are written without extra quoting.
- 404 responses now return `application/json` instead of plain text, preventing JSON parse errors in clients that expect an RFC 6749-style error body.

### Added
- **`get_screen_screenshot`** MCP tool — captures the full screen (or a specific
  display) as a PNG image using the OS native tool. Works on macOS, Linux, and
  Windows with zero additional runtime dependencies beyond `screenshot-desktop`.
- **`get_screenshot_info`** MCP tool — reports platform, which OS tool will be
  used, and whether capture is available (useful for headless Linux CI detection).
- **`.github/copilot-instructions.md`** — persistent Copilot Agent instructions
  describing all MCP tools and when to invoke them automatically, so Copilot
  reaches for logs and screenshots without being explicitly asked.
- `McpContentBlock` union type in `mcpServer.ts` enabling mixed text + image
  responses from a single tool call.
- `src/test/screenshotter.test.ts` — test suite for platform detection,
  availability check, PNG header validation, temp file cleanup, and MCP
  content block shape. Capture tests are skipped automatically in headless CI.

### Changed
- `executeTool()` is now `async` and returns `McpContentBlock[]` instead of
  `string`, enabling image responses alongside text.
- `handleRpc()` is now `async` to await `executeTool()`.
- Test timeout raised to 15 s to accommodate screen capture on slow machines.

---

## [0.1.0] — 2026-04-13

### Added
- **`logStore`** — in-memory ring-buffer storing up to 2000 log entries
  (configurable).  Supports filtering by source, channel, level, substring /
  regex, and time range.
- **`logCollector`** — monkey-patches `vscode.window.createOutputChannel`
  and the Node.js `console` object to capture logs with zero changes to
  calling code.
- **`mcpServer`** — HTTP/SSE server implementing the MCP 2024-11-05
  protocol.  Exposes five tools: `get_logs`, `get_log_tail`,
  `get_log_summary`, `clear_logs`, `list_channels`.
- **`webviewBridge`** — browser-side injection script that forwards
  `console.*` calls and unhandled errors from webview panels to the store
  via `postMessage`.
- Status bar item showing server state with one-click start/stop control;
  Claude Desktop config snippet remains available from the command palette.
- Commands: `Start Server`, `Stop Server`, `Show Claude Desktop Config`,
  `Clear Log Buffer`.
- Settings: `port`, `maxLogEntries`, `captureOutputChannels`,
  `captureExtensionHost`, `autoStart`.
- Unit test suite (Mocha) covering `logStore`, `logCollector`, and
  `mcpServer` without requiring a VS Code instance.
- VS Code integration test suite (`vscode-test`) covering activation,
  command registration, and Output channel interception.
- `docs/ARCHITECTURE.md` — internal design documentation.
- `docs/CONTRIBUTING.md` — contributor guide.
