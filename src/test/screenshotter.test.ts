/**
 * @file screenshotter.test.ts
 * @description Unit and integration tests for the screenshotter module.
 *
 * The actual screen capture test is skipped in headless / CI environments
 * (detected via the DISPLAY env var on Linux and a CI env var).
 * All other tests (platform detection, availability check, error handling)
 * run unconditionally.
 */

import * as assert from 'assert';
import * as os     from 'os';
import { captureScreen, checkAvailability } from '../screenshotter';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** True when running in a headless CI environment. */
const isCI = !!process.env.CI || !!process.env.GITHUB_ACTIONS;

/** True when running inside WSL2 (Linux kernel with Microsoft signature). */
const isWsl = os.platform() === 'linux' &&
  (!!process.env.WSL_DISTRO_NAME ||
   (() => { try { return require('fs').readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft'); } catch { return false; } })());

/** True on Linux without a display server (no DISPLAY or WAYLAND_DISPLAY). */
const isHeadlessLinux =
  os.platform() === 'linux' &&
  !isWsl &&
  !process.env.DISPLAY &&
  !process.env.WAYLAND_DISPLAY;

const skipCapture = isCI || isHeadlessLinux;

// ─────────────────────────────────────────────────────────────────────────────
describe('screenshotter — checkAvailability', () => {
  it('returns an object with an "available" boolean', async () => {
    const result = await checkAvailability();
    assert.ok(typeof result.available === 'boolean');
  });

  it('includes a reason string when not available', async () => {
    const result = await checkAvailability();
    if (!result.available) {
      assert.ok(typeof result.reason === 'string' && result.reason.length > 0,
        'Should include a reason when not available');
    }
  });

  it('reports available on macOS (screencapture always present)', async function() {
    if (os.platform() !== 'darwin') return this.skip();
    const result = await checkAvailability();
    assert.strictEqual(result.available, true);
  });

  it('reports available on Windows (PowerShell always present)', async function() {
    if (os.platform() !== 'win32') return this.skip();
    const result = await checkAvailability();
    assert.strictEqual(result.available, true);
  });

  it('reports available on WSL when powershell.exe is on PATH', async function() {
    if (!isWsl) return this.skip();
    const result = await checkAvailability();
    // powershell.exe is on PATH in a standard WSL2 install
    assert.strictEqual(result.available, true,
      `Expected available on WSL but got: ${result.reason ?? 'no reason'}`);
  });

  it('does not report "no tool found" on WSL (powershell.exe path is taken)', async function() {
    if (!isWsl) return this.skip();
    const result = await checkAvailability();
    // The WSL branch checks for powershell.exe, not scrot/gnome-screenshot.
    // If powershell.exe is on PATH the result must be available=true, not the
    // "no screenshot tool found" Linux fallback message.
    if (!result.available) {
      assert.fail(`checkAvailability returned unavailable on WSL: ${result.reason}`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('screenshotter — captureScreen', () => {
  it('resolves with a ScreenshotResult shape on a display-connected machine', async function() {
    if (skipCapture) return this.skip();

    const result = await captureScreen();

    assert.strictEqual(result.mimeType, 'image/png');
    assert.ok(typeof result.data === 'string' && result.data.length > 0,
      'data should be a non-empty base64 string');
    assert.ok(typeof result.timestamp === 'string',
      'timestamp should be a string');
    assert.ok(!isNaN(Date.parse(result.timestamp)),
      'timestamp should be a valid ISO-8601 date');
  });

  it('base64 data decodes to a valid PNG header', async function() {
    if (skipCapture) return this.skip();

    const result = await captureScreen();
    const buf    = Buffer.from(result.data, 'base64');

    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    assert.strictEqual(buf[0], 0x89);
    assert.strictEqual(buf[1], 0x50); // 'P'
    assert.strictEqual(buf[2], 0x4E); // 'N'
    assert.strictEqual(buf[3], 0x47); // 'G'
  });

  it('reports non-zero dimensions on a display-connected machine', async function() {
    if (skipCapture) return this.skip();

    const result = await captureScreen();
    assert.ok(result.width  > 0, `width should be > 0, got ${result.width}`);
    assert.ok(result.height > 0, `height should be > 0, got ${result.height}`);
  });

  it('accepts displayIndex option without throwing', async function() {
    if (skipCapture) return this.skip();

    // displayIndex: 0 should always work (primary screen)
    const result = await captureScreen({ displayIndex: 0 });
    assert.ok(result.data.length > 0);
  });

  it('does not leave a temp file behind after capture', async function() {
    if (skipCapture) return this.skip();

    const fs       = await import('fs');
    const tmpBefore = fs.readdirSync(require('os').tmpdir())
      .filter((f: string) => f.startsWith('devlogs-mcp-screenshot-'));

    await captureScreen();

    const tmpAfter = fs.readdirSync(require('os').tmpdir())
      .filter((f: string) => f.startsWith('devlogs-mcp-screenshot-'));

    assert.strictEqual(
      tmpAfter.length - tmpBefore.length, 0,
      'No temp screenshot files should remain after capture',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('screenshotter — MCP content block shape', () => {
  it('result fits the MCP image content block spec', async function() {
    if (skipCapture) return this.skip();

    const result = await captureScreen();

    // Verify it can be embedded directly as an MCP image block
    const block = { type: 'image' as const, data: result.data, mimeType: result.mimeType };
    assert.strictEqual(block.type,     'image');
    assert.strictEqual(block.mimeType, 'image/png');
    assert.ok(block.data.length > 0);

    // Must NOT include the data-URI prefix (raw base64 only)
    assert.ok(!block.data.startsWith('data:'),
      'MCP image blocks must be raw base64, not a data-URI');
  });
});
