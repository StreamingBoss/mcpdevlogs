/**
 * @module logStore
 * @description Central ring-buffer store for all captured log entries.
 *
 * All log sources (Output channels, Extension Host, Webview panels) funnel
 * their entries through {@link push}. Consumers — primarily the MCP server —
 * read via {@link query}, {@link tail}, or {@link summary}.
 *
 * The store is intentionally a plain module-level singleton so it can be
 * imported by both the collector and the MCP server without dependency
 * injection plumbing.
 */

// ─── Public types ─────────────────────────────────────────────────────────────

/** Where a log entry originated. */
export type LogSource = 'output-channel' | 'extension-host' | 'webview';

/** Severity / verbosity of a log entry, mirroring the `console.*` API. */
export type LogLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

/**
 * A single captured log entry.
 * IDs are monotonically increasing integers; timestamps are ISO-8601 strings
 * so they survive JSON serialisation without loss.
 */
export interface LogEntry {
  /** Auto-incrementing, session-scoped identifier. */
  id: number;
  /** ISO-8601 wall-clock time at the moment {@link push} was called. */
  timestamp: string;
  /** Which subsystem produced this entry. */
  source: LogSource;
  /**
   * Human-readable channel / panel name, e.g. "MPEG-DASH", "ExtensionHost".
   * Undefined when the source does not have a named channel.
   */
  channel?: string;
  /** Log severity. */
  level: LogLevel;
  /** The trimmed log message text. */
  message: string;
}

/**
 * Parameters accepted by {@link query}.
 * All fields are optional — omitting a field means "no filter on that dimension".
 */
export interface LogQuery {
  source?: LogSource;
  channel?: string;
  level?: LogLevel;
  filter?: string;
  since?: string;
  limit?: number;
}

// ─── Module state ─────────────────────────────────────────────────────────────

let _counter    = 0;
let _maxEntries = 2000;
const _entries: LogEntry[] = [];

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Configure the store.
 * @param maxEntries - Maximum number of entries retained in memory.
 */
export function configure(maxEntries: number): void {
  _maxEntries = maxEntries;
}

/**
 * Append a new log entry to the buffer.
 * Oldest entry is evicted when buffer is full.
 */
export function push(
  source: LogSource,
  level: LogLevel,
  message: string,
  channel?: string,
): void {
  _entries.push({
    id: ++_counter,
    timestamp: new Date().toISOString(),
    source,
    channel,
    level,
    message: message.trim(),
  });
  if (_entries.length > _maxEntries) {
    _entries.splice(0, _entries.length - _maxEntries);
  }
}

/**
 * Query the log buffer with optional filters.
 * Results are ordered oldest → newest and capped at q.limit (default 200).
 */
export function query(q: LogQuery = {}): LogEntry[] {
  let results = _entries.slice();

  if (q.source)  results = results.filter((e) => e.source  === q.source);
  if (q.channel) results = results.filter((e) => e.channel === q.channel);
  if (q.level)   results = results.filter((e) => e.level   === q.level);

  if (q.since) {
    const since = new Date(q.since).getTime();
    results = results.filter((e) => new Date(e.timestamp).getTime() >= since);
  }

  if (q.filter) {
    try {
      const re = new RegExp(q.filter, 'i');
      results = results.filter((e) => re.test(e.message));
    } catch {
      const lower = q.filter.toLowerCase();
      results = results.filter((e) => e.message.toLowerCase().includes(lower));
    }
  }

  return results.slice(-(q.limit ?? 200));
}

/** Return the n most-recent entries (default 50), oldest → newest. */
export function tail(n = 50): LogEntry[] {
  return _entries.slice(-n);
}

/** Discard all log entries. The ID counter is NOT reset. */
export function clear(): void {
  _entries.length = 0;
}

/** Return the current number of entries in the buffer. */
export function size(): number {
  return _entries.length;
}

/**
 * Build a concise human-readable summary for the AI.
 * @returns Multi-line summary, or "Log buffer is empty."
 */
export function summary(): string {
  const total = _entries.length;
  if (total === 0) return 'Log buffer is empty.';

  const errors   = _entries.filter((e) => e.level === 'error');
  const warns    = _entries.filter((e) => e.level === 'warn');
  const channels = [...new Set(_entries.map((e) => e.channel).filter(Boolean))];
  const oldest   = _entries[0]?.timestamp;
  const newest   = _entries[_entries.length - 1]?.timestamp;

  const lines: string[] = [
    `Total entries: ${total} (from ${oldest} to ${newest})`,
    `Errors: ${errors.length}, Warnings: ${warns.length}`,
    `Active channels/sources: ${channels.join(', ') || 'none'}`,
  ];

  if (errors.length > 0) {
    lines.push('\nLast 5 errors:');
    errors.slice(-5).forEach((e) =>
      lines.push(`  [${e.timestamp}] [${e.channel ?? e.source}] ${e.message.slice(0, 200)}`),
    );
  }
  if (warns.length > 0) {
    lines.push('\nLast 5 warnings:');
    warns.slice(-5).forEach((e) =>
      lines.push(`  [${e.timestamp}] [${e.channel ?? e.source}] ${e.message.slice(0, 200)}`),
    );
  }

  return lines.join('\n');
}
