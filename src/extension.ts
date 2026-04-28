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
  _statusBar.command = 'devlogs-mcp.toggleServer';
  context.subscriptions.push(_statusBar);
  setStatus('stopped');

  // ── Commands ──────────────────────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand('devlogs-mcp.start', () => startServer(cfg)),
    vscode.commands.registerCommand('devlogs-mcp.stop',  stopServer),
    vscode.commands.registerCommand('devlogs-mcp.toggleServer', () => toggleServer(cfg)),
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

async function toggleServer(cfg: vscode.WorkspaceConfiguration) {
  if (mcp.isRunning()) {
    await stopServer();
    return;
  }
  await startServer(cfg);
}

function setStatus(state: 'running' | 'stopped' | 'error', port?: number) {
  switch (state) {
    case 'running':
      _statusBar.text    = `$(radio-tower) Dev MCP :${port}`;
      _statusBar.tooltip = `DevLogs MCP running on port ${port} — click to stop the server`;
      _statusBar.backgroundColor = undefined;
      break;
    case 'stopped':
      _statusBar.text    = `$(circle-slash) Dev MCP off`;
      _statusBar.tooltip = 'DevLogs MCP stopped — click to start the server';
      break;
    case 'error':
      _statusBar.text    = `$(error) Dev MCP error`;
      _statusBar.tooltip = 'DevLogs MCP failed to start — click to try again';
      _statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      break;
  }
  _statusBar.show();
}

function showClaudeConfig() {
  const panel = vscode.window.createWebviewPanel(
    'devlogsMcpConfig',
    'DevLogs MCP — Setup',
    vscode.ViewColumn.One,
    { enableScripts: false }
  );

  panel.webview.html = getConfigWebviewHtml(_serverHost);
}

function getConfigWebviewHtml(serverHost: string): string {
  const claudeDesktop = JSON.stringify({ mcpServers: { 'devlogs-mcp': { url: `http://${serverHost}/sse` } } }, null, 2);
  const claudeCode    = JSON.stringify({ mcpServers: { 'devlogs-mcp': { type: 'sse', url: `http://${serverHost}/sse` } } }, null, 2);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    body { font-family: var(--vscode-font-family); padding: 24px; color: var(--vscode-foreground); }
    h1   { font-size: 1.3em; margin-bottom: 4px; }
    h3   { margin-top: 20px; margin-bottom: 4px; }
    p    { color: var(--vscode-descriptionForeground); margin-top: 0; }
    pre  { background: var(--vscode-textBlockQuote-background); padding: 16px;
           border-radius: 6px; overflow: auto; font-size: 0.9em; line-height: 1.5; }
    .path { font-family: monospace; background: var(--vscode-textBlockQuote-background);
            padding: 2px 6px; border-radius: 3px; }
    ol { line-height: 2; }
  </style>
</head>
<body>
  <h1>DevLogs MCP — Setup</h1>
  <p>Server running at <strong>http://${serverHost}</strong></p>

  <h3>Claude Code (VS Code extension) — <span class="path">.mcp.json</span> in workspace root</h3>
  <pre>${claudeCode}</pre>
  <p>On first connection Claude Code will open a browser window for OAuth — click <strong>Authenticate</strong>. No credentials required.</p>

  <h3>Claude Desktop</h3>
  <ul>
    <li><strong>macOS:</strong> <span class="path">~/Library/Application Support/Claude/claude_desktop_config.json</span></li>
    <li><strong>Windows:</strong> <span class="path">%APPDATA%\\Claude\\claude_desktop_config.json</span></li>
  </ul>
  <pre>${claudeDesktop}</pre>
  <p>Restart Claude Desktop after saving.</p>

  <h3>GitHub Copilot — VS Code <span class="path">.vscode/mcp.json</span></h3>
  <pre>{
  "servers": {
    "devlogs-mcp": { "type": "sse", "url": "http://${serverHost}/sse" }
  }
}</pre>

  <h3>Available tools</h3>
  <ol>
    <li><strong>get_logs</strong> — query by source, channel, level, filter, time range</li>
    <li><strong>get_log_tail</strong> — N most recent entries</li>
    <li><strong>get_log_summary</strong> — digest: counts, errors, active channels</li>
    <li><strong>clear_logs</strong> — reset the buffer</li>
    <li><strong>list_channels</strong> — active channels</li>
    <li><strong>get_screen_screenshot</strong> — capture the screen</li>
    <li><strong>get_screenshot_info</strong> — check capture availability</li>
  </ol>
</body>
</html>`;
}
