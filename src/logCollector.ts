/**
 * @module logCollector
 * @description Intercepts VS Code Output channels and the Extension Host
 * console to funnel log output into {@link logStore} without requiring
 * callers to change their logging code.
 *
 * ## How Output channel interception works
 * VS Code does not emit events when an OutputChannel is written to, so we
 * monkey-patch `vscode.window.createOutputChannel` to wrap every channel
 * that is created after {@link startCapture} is called.  Channels created
 * before activation are not captured (this is a known limitation).
 *
 * ## How Extension Host interception works
 * `console.log / .info / .warn / .error / .debug` are replaced with thin
 * wrappers that forward to the store and then call the original function so
 * that normal DevTools output is preserved.
 */

import * as vscode from 'vscode';
import * as store from './logStore';

// ─── Internal state ───────────────────────────────────────────────────────────

const _disposables: vscode.Disposable[] = [];
let _originalConsole: Partial<Record<string, Function>> = {};
let _active = false;

// ─── Output Channel interception ─────────────────────────────────────────────

/**
 * Wrap an existing OutputChannel so that every `append` / `appendLine` call
 * is also forwarded to the log store.
 *
 * @param channel - The channel to wrap (mutated in-place).
 * @returns The same channel reference (for chaining).
 */
function wrapChannel(channel: vscode.OutputChannel): vscode.OutputChannel {
  const name = channel.name;
  const origAppend     = channel.append.bind(channel)     as (v: string) => void;
  const origAppendLine = channel.appendLine.bind(channel) as (v: string) => void;

  channel.append = (value: string) => {
    store.push('output-channel', detectLevel(value), value, name);
    origAppend(value);
  };
  channel.appendLine = (value: string) => {
    store.push('output-channel', detectLevel(value), value, name);
    origAppendLine(value);
  };

  return channel;
}

function patchCreateOutputChannel(): void {
  const orig = (vscode.window.createOutputChannel as Function).bind(vscode.window);
  // @ts-ignore — intentional monkey-patch of the VS Code API
  vscode.window.createOutputChannel = (...args: unknown[]) => {
    const channel = orig(...args) as vscode.OutputChannel;
    return wrapChannel(channel);
  };
}

// ─── Extension Host console interception ─────────────────────────────────────

const CONSOLE_LEVELS: Array<[string, store.LogLevel]> = [
  ['log',   'log'],
  ['info',  'info'],
  ['warn',  'warn'],
  ['error', 'error'],
  ['debug', 'debug'],
];

function patchConsole(): void {
  for (const [method, level] of CONSOLE_LEVELS) {
    _originalConsole[method] = (console as unknown as Record<string, Function>)[method];
    (console as unknown as Record<string, Function>)[method] = (...args: unknown[]) => {
      const message = args.map(formatArg).join(' ');
      store.push('extension-host', level, message, 'ExtensionHost');
      _originalConsole[method]!(...args);
    };
  }
}

function restoreConsole(): void {
  for (const [method] of CONSOLE_LEVELS) {
    if (_originalConsole[method]) {
      (console as unknown as Record<string, Function>)[method] = _originalConsole[method] as Function;
    }
  }
  _originalConsole = {};
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Heuristically derive a log level from a raw message string.
 * Looks for common bracketed prefixes like `[ERROR]`, `warning:`, etc.
 *
 * @param text - Raw message to inspect.
 * @returns Best-guess {@link LogLevel}.
 */
export function detectLevel(text: string): store.LogLevel {
  const t = text.toLowerCase();
  if (t.includes('[error]') || t.includes('error:'))   return 'error';
  if (t.includes('[warn]')  || t.includes('warning:')) return 'warn';
  if (t.includes('[debug]'))                            return 'debug';
  if (t.includes('[info]'))                             return 'info';
  return 'log';
}

/**
 * Serialise a single `console.*` argument to a string.
 * Objects are JSON-stringified; primitives are coerced via `String()`.
 */
function formatArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  try { return JSON.stringify(arg); } catch { return String(arg); }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Begin intercepting log sources.
 * Safe to call multiple times — subsequent calls are no-ops.
 *
 * @param config.captureOutput   - Patch `vscode.window.createOutputChannel`.
 * @param config.captureExtHost  - Patch the Node.js `console` object.
 */
export function startCapture(config: {
  captureOutput: boolean;
  captureExtHost: boolean;
}): void {
  if (_active) return;
  _active = true;
  if (config.captureOutput)  patchCreateOutputChannel();
  if (config.captureExtHost) patchConsole();
}

/**
 * Stop intercepting and restore all original functions.
 * After calling this, new log entries will no longer be captured.
 */
export function stopCapture(): void {
  restoreConsole();
  _disposables.forEach((d) => d.dispose());
  _disposables.length = 0;
  _active = false;
}

/**
 * Ingest a log entry that originated inside a Webview panel.
 * Called by {@link webviewBridge} when a `__devlogs_mcp__` postMessage arrives.
 *
 * @param panelId - Identifier of the originating webview panel.
 * @param level   - Severity as reported by the injected browser-side script.
 * @param message - Serialised message text.
 */
export function ingestWebviewLog(
  panelId: string,
  level: store.LogLevel,
  message: string,
): void {
  store.push('webview', level, message, panelId);
}
