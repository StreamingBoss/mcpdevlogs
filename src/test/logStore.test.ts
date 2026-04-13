/**
 * @file logStore.test.ts
 * @description Unit tests for the logStore module.
 *
 * These tests run under plain Mocha (no VS Code Extension Test Runner needed)
 * because logStore has zero VS Code API dependencies.
 *
 * Run:  npm test
 */

import * as assert from 'assert';
import * as store  from '../logStore';

// Helper: push N entries at a defined cadence so timestamps are predictable
function pushN(n: number, level: store.LogLevel = 'log', channel = 'test'): void {
  for (let i = 0; i < n; i++) {
    store.push('output-channel', level, `message ${i}`, channel);
  }
}

// Reset store state between every test
beforeEach(() => {
  store.clear();
  store.configure(2000);
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logStore — push & size', () => {
  it('starts empty', () => {
    assert.strictEqual(store.size(), 0);
  });

  it('increments size on each push', () => {
    store.push('output-channel', 'log', 'hello');
    store.push('extension-host', 'error', 'oops');
    assert.strictEqual(store.size(), 2);
  });

  it('trims leading entries when buffer is full', () => {
    store.configure(5);
    pushN(10);
    assert.strictEqual(store.size(), 5);
  });

  it('trims the message (removes surrounding whitespace)', () => {
    store.push('output-channel', 'log', '  spaces  ');
    const entries = store.query();
    assert.strictEqual(entries[0].message, 'spaces');
  });

  it('assigns unique, monotonically increasing IDs', () => {
    pushN(3);
    const ids = store.query().map((e) => e.id);
    assert.ok(ids[0] < ids[1] && ids[1] < ids[2]);
  });

  it('does NOT reset the ID counter after clear()', () => {
    store.push('output-channel', 'log', 'first');
    const id1 = store.query()[0].id;
    store.clear();
    store.push('output-channel', 'log', 'second');
    const id2 = store.query()[0].id;
    assert.ok(id2 > id1, 'IDs must keep growing across clear()');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logStore — clear', () => {
  it('empties the buffer', () => {
    pushN(5);
    store.clear();
    assert.strictEqual(store.size(), 0);
  });

  it('allows new entries after clear', () => {
    pushN(5);
    store.clear();
    store.push('webview', 'info', 'after clear');
    assert.strictEqual(store.size(), 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logStore — query filters', () => {
  beforeEach(() => {
    store.push('output-channel', 'error', 'DASH segment download failed', 'MPEG-DASH');
    store.push('output-channel', 'warn',  'Buffer low',                   'MPEG-DASH');
    store.push('extension-host','log',   'Extension activated',           'ExtensionHost');
    store.push('webview',        'error', 'Uncaught TypeError',            'dash-panel');
    store.push('webview',        'info',  'Player ready',                  'dash-panel');
  });

  it('returns all entries when no filter is given', () => {
    assert.strictEqual(store.query().length, 5);
  });

  it('filters by source', () => {
    const results = store.query({ source: 'webview' });
    assert.strictEqual(results.length, 2);
    assert.ok(results.every((e) => e.source === 'webview'));
  });

  it('filters by channel', () => {
    const results = store.query({ channel: 'MPEG-DASH' });
    assert.strictEqual(results.length, 2);
  });

  it('filters by level', () => {
    const errors = store.query({ level: 'error' });
    assert.strictEqual(errors.length, 2);
    assert.ok(errors.every((e) => e.level === 'error'));
  });

  it('combines source + level filters', () => {
    const results = store.query({ source: 'webview', level: 'error' });
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].message, 'Uncaught TypeError');
  });

  it('filters by substring (case-insensitive)', () => {
    const results = store.query({ filter: 'segment' });
    assert.strictEqual(results.length, 1);
  });

  it('filters by regex', () => {
    const results = store.query({ filter: 'Buffer|Player' });
    assert.strictEqual(results.length, 2);
  });

  it('falls back to substring on invalid regex', () => {
    // "[invalid" is an invalid regex — should fall back to literal match
    store.push('output-channel', 'log', '[invalid regex test]', 'ch');
    const results = store.query({ filter: '[invalid' });
    assert.strictEqual(results.length, 1);
  });

  it('honours the limit parameter', () => {
    store.clear();
    pushN(20);
    const results = store.query({ limit: 5 });
    assert.strictEqual(results.length, 5);
  });

  it('returns the most-recent entries when limited', () => {
    store.clear();
    pushN(10);
    const all    = store.query({ limit: 1000 });
    const last3  = store.query({ limit: 3 });
    const allIds = all.map((e) => e.id);
    const lastIds = last3.map((e) => e.id);
    assert.deepStrictEqual(lastIds, allIds.slice(-3));
  });

  it('filters by since timestamp', (done) => {
    const before = new Date().toISOString();
    setTimeout(() => {
      store.push('output-channel', 'log', 'after-marker', 'ch');
      const results = store.query({ since: before });
      assert.ok(results.some((e) => e.message === 'after-marker'));
      // Entries pushed before the marker must not appear
      assert.ok(!results.some((e) => e.message === 'Extension activated'));
      done();
    }, 5);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logStore — tail', () => {
  it('returns an empty array on an empty buffer', () => {
    assert.deepStrictEqual(store.tail(), []);
  });

  it('returns at most n entries', () => {
    pushN(100);
    assert.strictEqual(store.tail(10).length, 10);
  });

  it('returns all entries when buffer is smaller than n', () => {
    pushN(3);
    assert.strictEqual(store.tail(50).length, 3);
  });

  it('default n is 50', () => {
    pushN(100);
    assert.strictEqual(store.tail().length, 50);
  });

  it('returns the most-recent entries', () => {
    pushN(10);
    const all  = store.query({ limit: 10000 });
    const last = store.tail(3);
    assert.deepStrictEqual(last.map((e) => e.id), all.slice(-3).map((e) => e.id));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('logStore — summary', () => {
  it('returns "Log buffer is empty." when there are no entries', () => {
    assert.strictEqual(store.summary(), 'Log buffer is empty.');
  });

  it('includes total entry count', () => {
    pushN(7);
    assert.ok(store.summary().includes('Total entries: 7'));
  });

  it('reports correct error and warning counts', () => {
    store.push('output-channel', 'error', 'e1');
    store.push('output-channel', 'error', 'e2');
    store.push('output-channel', 'warn',  'w1');
    const s = store.summary();
    assert.ok(s.includes('Errors: 2'));
    assert.ok(s.includes('Warnings: 1'));
  });

  it('lists active channels', () => {
    store.push('output-channel', 'log', 'x', 'MPEG-DASH');
    assert.ok(store.summary().includes('MPEG-DASH'));
  });

  it('shows last 5 errors', () => {
    for (let i = 0; i < 8; i++) {
      store.push('output-channel', 'error', `error ${i}`);
    }
    const s = store.summary();
    // Only last 5 should appear
    assert.ok(s.includes('error 7'));
    assert.ok(!s.includes('error 0'));
  });

  it('omits error section when there are no errors', () => {
    store.push('output-channel', 'log', 'ok');
    assert.ok(!store.summary().includes('Last 5 errors'));
  });
});
