# GitHub Copilot Instructions

## DevLogs MCP server

This workspace runs a local MCP server on **http://127.0.0.1:3939/sse** that
gives you direct access to VS Code logs and screen state.  You have the
following tools available — use them proactively rather than asking the
developer to copy-paste information manually.

### When to call each tool automatically

| Situation | Tool to call |
|-----------|-------------|
| Developer mentions an error, crash, or unexpected behaviour | `get_log_summary` first, then `get_logs` with `level: "error"` |
| Developer asks "what's in the logs" or "did anything happen" | `get_log_tail` |
| Developer asks about a specific channel (e.g. "MPEG-DASH output") | `get_logs` with `channel: "MPEG-DASH"` |
| Developer says "look at what I have open" or "can you see my screen" | `get_screen_screenshot` |
| You need visual context to understand a layout or UI bug | `get_screen_screenshot` |
| Developer asks "what warnings appeared recently" | `get_logs` with `level: "warn"` and a recent `since` timestamp |
| Starting a new debugging session | `get_log_summary` to orient yourself |

### Tool reference

**`get_logs`** — query the log buffer with optional filters:
- `source`: `"output-channel"` | `"extension-host"` | `"webview"`
- `channel`: exact channel name, e.g. `"MPEG-DASH"`
- `level`: `"log"` | `"info"` | `"warn"` | `"error"` | `"debug"`
- `filter`: substring or regex, e.g. `"segment|manifest"`
- `since`: ISO-8601 timestamp
- `limit`: max entries (default 200)

**`get_log_tail`** — last N entries across all sources (`n` defaults to 50)

**`get_log_summary`** — concise digest: total count, error/warning counts,
active channels, last 5 errors and warnings

**`clear_logs`** — reset the buffer (use before a repro run to get a clean view)

**`list_channels`** — see all channels that have produced log entries

**`get_screen_screenshot`** — capture the full screen as a PNG image.
Optional `displayIndex` (0 = primary).  Returns the image directly — you can
analyse it visually to understand the current UI state.

**`get_screenshot_info`** — check whether screen capture is available and
which OS tool will be used (useful before attempting a capture on Linux CI).

### Workflow example

When a developer says *"my DASH player stalled, what happened?"*:
1. Call `get_log_summary` — get the overview
2. Call `get_logs` with `channel: "MPEG-DASH"`, `level: "error"` — get specifics
3. Call `get_screen_screenshot` — see the current player state visually
4. Synthesise all three into a diagnosis

Do **not** ask the developer to open DevTools and paste logs.  The tools above
give you everything you need.
