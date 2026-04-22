/**
 * @module extension
 * @description VS Code extension entry point for DevLogs MCP.
 *
 * Responsible for:
 * - Reading workspace configuration and applying it to logStore + logCollector
 * - Registering all VS Code commands
 * - Managing the status bar item
 * - Starting/stopping the MCP server
 * - Exposing `queryLogs` on the extension's exports for integration tests
 */

import { execSync } from 'child_process';
import * as vscode from 'vscode';
import * as store from './logStore';
import type { LogQuery, LogEntry } from './logStore';
import * as collector from './logCollector';
import * as mcp from './mcpServer';

/**
 * Resolve the routable host for the MCP server.
 * On WSL2, `127.0.0.1` is unreachable from the Windows-side renderer/Claude Desktop.
 * We substitute the WSL VM's IP (from `hostname -I`) so clients on Windows can connect.
 */
async function resolveServerHost(port: number): Promise<string> {
  try {
    const uri = vscode.Uri.parse(`http://127.0.0.1:${port}`);
    const external = await vscode.env.asExternalUri(uri);
    let host = external.authority; // "127.0.0.1:PORT" or "localhost:PORT"
    if (host.includes('127.0.0.1') || host.includes('localhost')) {
      try {
        const ip = execSync('hostname -I', { timeout: 2000 }).toString().trim().split(' ')[0];
        if (ip) { host = host.replace(/127\.0\.0\.1|localhost/, ip); }
      } catch { /* non-WSL, keep original */ }
    }
    return host;
  } catch {
    return `127.0.0.1:${port}`;
  }
}

/** Public API surface exposed via extension.exports (used by integration tests). */
export interface DevLogsMcpApi {
  /** Query the live log buffer directly from another extension or test. */
  queryLogs(q: LogQuery): LogEntry[];
  /** Return the current number of buffered log entries. */
  logCount(): number;
}

let _statusBar: vscode.StatusBarItem;
let _serverHost = '127.0.0.1:3939'; // updated after activation resolves WSL IP

export async function activate(context: vscode.ExtensionContext) {
  const cfg = vscode.workspace.getConfiguration('devlogsMcp');

  // Configure store
  store.configure(cfg.get<number>('maxLogEntries') ?? 2000);

  // Start capturing logs
  collector.startCapture({
    captureOutput:  cfg.get<boolean>('captureOutputChannels') ?? true,
    captureExtHost: cfg.get<boolean>('captureExtensionHost')  ?? true,
  });

  // Status bar item
  _statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  _statusBar.command = 'devlogs-mcp.showConfig';
  context.subscriptions.push(_statusBar);
  setStatus('stopped');

  // ── Commands ──────────────────────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand('devlogs-mcp.start', () => startServer(cfg)),
    vscode.commands.registerCommand('devlogs-mcp.stop',  stopServer),
    vscode.commands.registerCommand('devlogs-mcp.showConfig', showClaudeConfig),
    vscode.commands.registerCommand('devlogs-mcp.clearLogs', () => {
      store.clear();
      vscode.window.showInformationMessage('DevLogs MCP: log buffer cleared.');
    })
  );

  // Auto-start
  if (cfg.get<boolean>('autoStart') ?? true) {
    await startServer(cfg);
  }

  // Resolve routable host (WSL2: substitutes VM IP for 127.0.0.1)
  const port = cfg.get<number>('port') ?? 3939;
  resolveServerHost(port).then(h => { _serverHost = h; }).catch(() => {});

  // Return the public API so integration tests and other extensions can call
  // queryLogs() without going through the MCP server.
  const api: DevLogsMcpApi = {
    queryLogs: (q: LogQuery) => store.query(q),
    logCount:  ()            => store.size(),
  };
  return api;
}

export async function deactivate() {
  collector.stopCapture();
  await mcp.stopServer();
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function startServer(cfg: vscode.WorkspaceConfiguration) {
  const port = cfg.get<number>('port') ?? 3939;
  try {
    if (mcp.isRunning()) {
      vscode.window.showInformationMessage(`DevLogs MCP: already running on port ${port}.`);
      return;
    }
    await mcp.startServer(port);
    setStatus('running', port);
    vscode.window.showInformationMessage(
      `DevLogs MCP: server started on port ${port}.`,
      'Show Claude Config'
    ).then((choice) => {
      if (choice === 'Show Claude Config') showClaudeConfig();
    });
  } catch (err) {
    setStatus('error');
    vscode.window.showErrorMessage(`DevLogs MCP: failed to start — ${err}`);
  }
}

async function stopServer() {
  await mcp.stopServer();
  setStatus('stopped');
  vscode.window.showInformationMessage('DevLogs MCP: server stopped.');
}

function setStatus(state: 'running' | 'stopped' | 'error', port?: number) {
  switch (state) {
    case 'running':
      _statusBar.text    = `$(radio-tower) MCP :${port}`;
      _statusBar.tooltip = `DevLogs MCP running on port ${port} — click for Claude config`;
      _statusBar.backgroundColor = undefined;
      break;
    case 'stopped':
      _statusBar.text    = `$(circle-slash) MCP off`;
      _statusBar.tooltip = 'DevLogs MCP stopped — click to see config';
      break;
    case 'error':
      _statusBar.text    = `$(error) MCP error`;
      _statusBar.tooltip = 'DevLogs MCP failed to start';
      _statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      break;
  }
  _statusBar.show();
}

function showClaudeConfig() {
  const config = {
    mcpServers: {
      'devlogs-mcp': {
        url: `http://${_serverHost}/sse`,
      },
    },
  };

  const panel = vscode.window.createWebviewPanel(
    'devlogsMcpConfig',
    'DevLogs MCP — Claude Desktop Config',
    vscode.ViewColumn.One,
    { enableScripts: false }
  );

  panel.webview.html = getConfigWebviewHtml(config, _serverHost);
}

function getConfigWebviewHtml(config: object, serverHost: string): string {
  const json = JSON.stringify(config, null, 2);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    body { font-family: var(--vscode-font-family); padding: 24px; color: var(--vscode-foreground); }
    h1   { font-size: 1.3em; margin-bottom: 4px; }
    p    { color: var(--vscode-descriptionForeground); margin-top: 0; }
    pre  { background: var(--vscode-textBlockQuote-background); padding: 16px;
           border-radius: 6px; overflow: auto; font-size: 0.9em; line-height: 1.5; }
    .path { font-family: monospace; background: var(--vscode-textBlockQuote-background);
            padding: 2px 6px; border-radius: 3px; }
    ol { line-height: 2; }
  </style>
</head>
<body>
  <h1>🔌 DevLogs MCP — Claude Desktop Setup</h1>
  <p>Add the following to your Claude Desktop config file, then restart Claude Desktop.</p>

  <h3>Config file location</h3>
  <ul>
    <li><strong>macOS:</strong> <span class="path">~/Library/Application Support/Claude/claude_desktop_config.json</span></li>
    <li><strong>Windows:</strong> <span class="path">%APPDATA%\\Claude\\claude_desktop_config.json</span></li>
  </ul>

  <h3>Add this to your config</h3>
  <pre>${json}</pre>

  <h3>Available MCP tools</h3>
  <ol>
    <li><strong>get_logs</strong> — query logs by source, channel, level, filter, time range</li>
    <li><strong>get_log_tail</strong> — get the N most recent log entries</li>
    <li><strong>get_log_summary</strong> — AI-friendly digest: counts, errors, active channels</li>
    <li><strong>clear_logs</strong> — reset the log buffer</li>
    <li><strong>list_channels</strong> — see what channels are actively producing logs</li>
  </ol>

  <h3>Webview log forwarding (optional)</h3>
  <p>To capture browser-side logs from your webview panels, inject this at the top of your webview HTML:</p>
  <pre>import { getInjectionScript } from 'devlogs-mcp/webviewBridge';
// In your webview HTML provider:
const html = \`&lt;!DOCTYPE html&gt;
&lt;html&gt;&lt;head&gt;
&lt;script&gt;\${getInjectionScript()}&lt;/script&gt;
&lt;/head&gt;...
\`;</pre>

  <p>Server is running at <strong>http://${serverHost}</strong> — health check: <a>http://${serverHost}/health</a></p>
</body>
</html>`;
}
