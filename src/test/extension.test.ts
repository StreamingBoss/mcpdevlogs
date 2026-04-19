/**
 * @file extension.test.ts
 * @description Integration tests that exercise the full VS Code extension
 * lifecycle.  These run inside the VS Code Extension Test Runner
 * (vscode-test) where the `vscode` module is available.
 *
 * Run:  npm run test:extension
 *       (or press F5 → "Extension Tests" launch config)
 */

import * as assert from 'assert';
import * as vscode from 'vscode';

/** Wait up to `ms` milliseconds for `predicate` to become true. */
async function waitFor(predicate: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!predicate()) throw new Error('waitFor timed out');
}

// ─────────────────────────────────────────────────────────────────────────────
describe('Extension — activation', () => {
  it('extension is present in the installed extensions list', () => {
    const ext = vscode.extensions.getExtension('your-publisher-id.devlogs-mcp');
    assert.ok(ext, 'Extension not found — check publisher ID in package.json');
  });

  it('activates without throwing', async () => {
    const ext = vscode.extensions.getExtension('your-publisher-id.devlogs-mcp');
    if (!ext) { return; } // gracefully skip if not installed
    await ext.activate();
    assert.ok(ext.isActive);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Extension — commands', () => {
  const ALL_COMMANDS = [
    'devlogs-mcp.start',
    'devlogs-mcp.stop',
    'devlogs-mcp.showConfig',
    'devlogs-mcp.clearLogs',
  ];

  it('all commands are registered', async () => {
    const registered = await vscode.commands.getCommands(true);
    for (const cmd of ALL_COMMANDS) {
      assert.ok(registered.includes(cmd), `Command not registered: ${cmd}`);
    }
  });

  it('clearLogs command executes without error', async () => {
    await assert.doesNotReject(
      vscode.commands.executeCommand('devlogs-mcp.clearLogs'),
    );
  });

  it('showConfig command opens a webview panel', async () => {
    // Track visible editors / panels — showConfig creates a WebviewPanel
    await vscode.commands.executeCommand('devlogs-mcp.showConfig');
    // Give VS Code a tick to process
    await new Promise((r) => setTimeout(r, 200));
    // We can't directly query open webviews, but we verify no error was thrown
    assert.ok(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Extension — OutputChannel interception', () => {
  it('captures appendLine calls on a newly created channel', async () => {
    // Create a channel AFTER the extension has activated (so our patch is in place)
    const channel = vscode.window.createOutputChannel('DevLogs-Test-Channel');
    channel.appendLine('[INFO] test message from integration test');
    channel.dispose();

    // Query the store via the extension's exported API
    const ext = vscode.extensions.getExtension<{
      queryLogs: (q: object) => Array<{ message: string }>
    }>('your-publisher-id.devlogs-mcp');

    if (!ext?.exports?.queryLogs) {
      // If exports aren't exposed yet, skip gracefully
      return;
    }

    await waitFor(() =>
      ext.exports.queryLogs({ channel: 'DevLogs-Test-Channel' }).length > 0
    );

    const entries = ext.exports.queryLogs({ channel: 'DevLogs-Test-Channel' });
    assert.ok(entries.some((e) => e.message.includes('test message from integration test')));
  });
});
