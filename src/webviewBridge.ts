/**
 * @module webviewBridge
 * @description Bridges browser-side console output from VS Code Webview panels
 * into the {@link logStore}.
 *
 * VS Code Webview panels run in a sandboxed browser context isolated from the
 * Extension Host. console.log calls inside a webview only appear in the
 * Webview DevTools — invisible to the MCP server and therefore to the AI.
 *
 * This module solves that with two pieces:
 *   1. {@link getInjectionScript} — a JS string to embed as the first <script>
 *      in your webview HTML. It patches console.* in the browser and forwards
 *      every call to the Extension Host via vscode.postMessage.
 *   2. {@link registerWebviewPanel} — attaches onDidReceiveMessage and routes
 *      __devlogs_mcp__ messages into logCollector.ingestWebviewLog.
 *
 * @example
 * ```typescript
 * import { getInjectionScript, registerWebviewPanel } from './webviewBridge';
 *
 * panel.webview.html = `<!DOCTYPE html><html><head>
 *   <script>${getInjectionScript()}</script>
 * </head><body>...</body></html>`;
 *
 * context.subscriptions.push(registerWebviewPanel(panel, 'mpeg-dash'));
 * ```
 */

import * as vscode from 'vscode';
import { ingestWebviewLog } from './logCollector';
import type { LogLevel } from './logStore';

// ─── Injection script ─────────────────────────────────────────────────────────

/**
 * Return a self-executing JavaScript snippet that patches console.* and
 * unhandled error listeners inside a webview, forwarding everything to the
 * Extension Host via vscode.postMessage.
 *
 * The script is ES5-compatible so it works in any VS Code webview regardless
 * of the frontend framework used (plain HTML, React, Angular, etc.).
 *
 * **Important:** Embed this as the FIRST <script> tag in your webview HTML so
 * it patches console before any other code runs.
 *
 * Message payload shape sent to the host:
 * ```json
 * { "type": "__devlogs_mcp__", "level": "error", "message": "…" }
 * ```
 *
 * @returns A string of JavaScript safe to inline in a <script> tag.
 */
export function getInjectionScript(): string {
  return `
(function() {
  var vscode = acquireVsCodeApi();
  var _levels = ['log', 'info', 'warn', 'error', 'debug'];

  _levels.forEach(function(level) {
    var orig = console[level].bind(console);
    console[level] = function() {
      orig.apply(console, arguments);
      var args = Array.prototype.slice.call(arguments);
      vscode.postMessage({
        type: '__devlogs_mcp__',
        level: level,
        message: args.map(function(a) {
          if (typeof a === 'string') return a;
          try { return JSON.stringify(a); } catch(e) { return String(a); }
        }).join(' ')
      });
    };
  });

  window.addEventListener('error', function(e) {
    vscode.postMessage({
      type: '__devlogs_mcp__',
      level: 'error',
      message: '[Unhandled Error] ' + e.message +
        (e.filename ? ' @ ' + e.filename + ':' + e.lineno : '')
    });
  });

  window.addEventListener('unhandledrejection', function(e) {
    vscode.postMessage({
      type: '__devlogs_mcp__',
      level: 'error',
      message: '[Unhandled Promise Rejection] ' + String(e.reason)
    });
  });
})();
`;
}

// ─── Panel registration ───────────────────────────────────────────────────────

/**
 * Register a WebviewPanel or WebviewView to forward its __devlogs_mcp__
 * postMessages into the log store.
 *
 * Add the returned Disposable to context.subscriptions so the listener is
 * cleaned up when the extension deactivates.
 *
 * @param panel   - The webview panel or view to monitor.
 * @param panelId - Short identifier used as the channel field in log entries,
 *                  e.g. "mpeg-dash". Used for filtering in Claude queries.
 * @returns A Disposable that removes the message listener when disposed.
 */
export function registerWebviewPanel(
  panel: vscode.WebviewPanel | vscode.WebviewView,
  panelId: string,
): vscode.Disposable {
  const webview = (panel as vscode.WebviewPanel).webview;

  return webview.onDidReceiveMessage((message: unknown) => {
    if (
      message !== null &&
      typeof message === 'object' &&
      (message as Record<string, unknown>)['type'] === '__devlogs_mcp__'
    ) {
      const m = message as { level?: string; message?: string };
      ingestWebviewLog(
        panelId,
        ((m.level ?? 'log') as LogLevel),
        m.message ?? '',
      );
    }
    // All other messages are ignored — we must not interfere with the host
    // extension's own postMessage protocol.
  });
}
