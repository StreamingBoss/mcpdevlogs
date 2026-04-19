/**
 * @file logCollector.test.ts
 * @description Unit tests for the logCollector module.
 *
 * The VS Code API is not available in plain Mocha, so we test only the
 * pure-Node parts: detectLevel() and the console patching logic, verified
 * indirectly via the logStore.
 */

import * as assert    from 'assert';
import * as store     from '../logStore';
import { detectLevel, ingestWebviewLog, startCapture, stopCapture } from '../logCollector';

beforeEach(() => {
  store.clear();
  store.configure(2000);
});

afterEach(() => {
  // Always restore console even if a test fails
  stopCapture();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logCollector — detectLevel', () => {
  const cases: Array<[string, store.LogLevel]> = [
    ['[ERROR] something broke',       'error'],
    ['error: cannot read property',   'error'],
    ['[WARN] disk space low',         'warn'],
    ['warning: deprecated API',       'warn'],
    ['[DEBUG] frame pts=1234',        'debug'],
    ['[INFO] player ready',           'info'],
    ['generic output line',           'log'],
    ['',                              'log'],
  ];

  for (const [input, expected] of cases) {
    it(`"${input.slice(0, 40)}" → ${expected}`, () => {
      assert.strictEqual(detectLevel(input), expected);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logCollector — console patching', () => {
  it('captures console.log after startCapture', () => {
    startCapture({ captureOutput: false, captureExtHost: true });
    console.log('hello from test');
    const entries = store.query({ source: 'extension-host' });
    assert.ok(entries.some((e) => e.message.includes('hello from test')));
  });

  it('captures console.error with correct level', () => {
    startCapture({ captureOutput: false, captureExtHost: true });
    console.error('something failed');
    const entries = store.query({ source: 'extension-host', level: 'error' });
    assert.ok(entries.some((e) => e.message.includes('something failed')));
  });

  it('captures console.warn with correct level', () => {
    startCapture({ captureOutput: false, captureExtHost: true });
    console.warn('low memory');
    const entries = store.query({ source: 'extension-host', level: 'warn' });
    assert.ok(entries.some((e) => e.message.includes('low memory')));
  });

  it('serialises object arguments to JSON', () => {
    startCapture({ captureOutput: false, captureExtHost: true });
    console.log({ key: 'value', n: 42 });
    const entries = store.query({ source: 'extension-host' });
    assert.ok(entries.some((e) => e.message.includes('"key"')));
  });

  it('does NOT capture after stopCapture', () => {
    startCapture({ captureOutput: false, captureExtHost: true });
    stopCapture();
    const before = store.size();
    console.log('should not appear');
    assert.strictEqual(store.size(), before);
  });

  it('is idempotent — calling startCapture twice is safe', () => {
    startCapture({ captureOutput: false, captureExtHost: true });
    startCapture({ captureOutput: false, captureExtHost: true });
    console.log('idempotent');
    // Should appear exactly once, not twice
    const entries = store.query({ filter: 'idempotent' });
    assert.strictEqual(entries.length, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logCollector — ingestWebviewLog', () => {
  it('stores entry with source=webview', () => {
    ingestWebviewLog('dash-panel', 'error', 'Uncaught TypeError');
    const entries = store.query({ source: 'webview' });
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].channel, 'dash-panel');
    assert.strictEqual(entries[0].level,   'error');
    assert.strictEqual(entries[0].message, 'Uncaught TypeError');
  });

  it('stores multiple webview entries independently', () => {
    ingestWebviewLog('panel-a', 'log',  'ready');
    ingestWebviewLog('panel-b', 'warn', 'stall');
    assert.strictEqual(store.query({ source: 'webview' }).length, 2);
    assert.strictEqual(store.query({ channel: 'panel-a' }).length, 1);
    assert.strictEqual(store.query({ channel: 'panel-b' }).length, 1);
  });
});
