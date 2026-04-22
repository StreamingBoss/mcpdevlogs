/**
 * @module screenshotter
 * @description Cross-platform screen capture for the MCP server.
 *
 * Uses the `screenshot-desktop` npm package, which shells out to the OS
 * native tool on each platform:
 *   - macOS  → `screencapture`
 *   - Linux  → `scrot`, `maim`, or `gnome-screenshot`
 *   - Windows → PowerShell + .NET `System.Windows.Forms.Screen`
 *
 * This module runs entirely in the MCP server's Node.js process — no Electron,
 * no VS Code API, no browser involved.  It can therefore capture any pixel on
 * the screen, including the VS Code window itself and any webview panels
 * rendered inside it.
 *
 * ## Why not Electron desktopCapturer?
 * VS Code extensions run in a sandboxed Node.js host process that has no
 * access to Electron internals. The VS Code team has explicitly marked a
 * request for `capturePage()` access as out-of-scope. Our MCP server is a
 * plain Node.js HTTP server, so it is free to use any npm package or OS tool.
 *
 * ## macOS permission note
 * macOS 10.15+ requires the "Screen Recording" permission for the process
 * capturing the screen. The first time `captureScreen()` is called, macOS may
 * show a permission prompt. If permission is denied, the capture will fail
 * with a descriptive error message.
 */

import { execFile } from 'child_process';
import * as os      from 'os';
import * as path    from 'path';
import * as fs      from 'fs';

// ─── WSL detection ────────────────────────────────────────────────────────────

/**
 * True when running inside WSL. On WSL the Linux-side screen-capture tools
 * (scrot/gnome-screenshot) cannot see the Windows desktop where VS Code is
 * actually rendered, so we shell out to `powershell.exe` on the Windows host.
 */
function isWsl(): boolean {
  if (process.env.WSL_DISTRO_NAME) return true;
  try {
    return fs.readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ScreenshotResult {
  /** Base64-encoded PNG image data (no data-URI prefix). */
  data: string;
  /** Always 'image/png'. */
  mimeType: 'image/png';
  /** Width in pixels (best-effort; 0 if unavailable). */
  width: number;
  /** Height in pixels (best-effort; 0 if unavailable). */
  height: number;
  /** ISO-8601 timestamp of capture. */
  timestamp: string;
}

export interface ScreenshotOptions {
  /**
   * Display index to capture (0 = primary screen).
   * On platforms that don't support multi-display targeting this is ignored.
   */
  displayIndex?: number;
}

// ─── Platform detection ───────────────────────────────────────────────────────

type Platform = 'darwin' | 'linux' | 'win32';

function platform(): Platform {
  const p = os.platform();
  if (p === 'darwin' || p === 'linux' || p === 'win32') return p;
  throw new Error(`Unsupported platform: ${p}`);
}

// ─── Temporary file helper ───────────────────────────────────────────────────

function tempPngPath(): string {
  return path.join(os.tmpdir(), `devlogs-mcp-screenshot-${Date.now()}.png`);
}

// ─── Platform capture implementations ────────────────────────────────────────

/**
 * macOS — uses the built-in `screencapture` utility.
 * `-x` suppresses the shutter sound.
 * `-D <n>` selects the display (1-based on macOS).
 */
function captureMacOS(outPath: string, opts: ScreenshotOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const display = (opts.displayIndex ?? 0) + 1;          // macOS is 1-based
    execFile('screencapture', ['-x', `-D${display}`, outPath], (err) => {
      if (err) reject(new Error(`screencapture failed: ${err.message}`));
      else resolve();
    });
  });
}

/**
 * Linux — tries `scrot` first, falls back to `gnome-screenshot`, then `import`
 * (ImageMagick).  All are widely available on major distros.
 */
function captureLinux(outPath: string): Promise<void> {
  const tools: Array<{ cmd: string; args: string[] }> = [
    { cmd: 'scrot',              args: [outPath] },
    { cmd: 'gnome-screenshot',   args: ['-f', outPath] },
    { cmd: 'import',             args: ['-window', 'root', outPath] },  // ImageMagick
  ];

  function tryNext(i: number): Promise<void> {
    if (i >= tools.length) {
      return Promise.reject(
        new Error(
          'No screenshot tool found. Install scrot (`sudo apt install scrot`) ' +
          'or gnome-screenshot and try again.',
        ),
      );
    }
    const { cmd, args } = tools[i];
    return new Promise((resolve, reject) => {
      execFile(cmd, args, (err) => {
        if (!err) resolve();
        else tryNext(i + 1).then(resolve, reject);
      });
    });
  }

  return tryNext(0);
}

/**
 * Build the PowerShell script that captures the virtual screen (all monitors)
 * and saves it to `winPath` (a Windows-formatted path).
 */
function powershellCaptureScript(winPath: string): string {
  const safePath = winPath.replace(/'/g, "''");
  // SetProcessDPIAware() must run before any Forms/Drawing API call, otherwise
  // VirtualScreen returns DPI-scaled bounds (e.g. 2560x1440 instead of 3840x2160
  // on a 4K monitor at 150% scaling) and the capture is blurry / partial.
  return `
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();' -Name DPI -Namespace Win32 -PassThru | Out-Null;
[Win32.DPI]::SetProcessDPIAware() | Out-Null;
Add-Type -AssemblyName System.Windows.Forms;
Add-Type -AssemblyName System.Drawing;
$bounds  = [System.Windows.Forms.SystemInformation]::VirtualScreen;
$bmp     = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height);
$g       = [System.Drawing.Graphics]::FromImage($bmp);
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size);
$bmp.Save('${safePath}', [System.Drawing.Imaging.ImageFormat]::Png);
$g.Dispose(); $bmp.Dispose();
`.trim();
}

/**
 * Windows — uses PowerShell with .NET System.Windows.Forms to capture the
 * primary screen.  No third-party tools required.
 */
function captureWindows(outPath: string): Promise<void> {
  const script = powershellCaptureScript(outPath);
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      ['-NonInteractive', '-NoProfile', '-Command', script],
      (err: Error | null) => {
        if (err) reject(new Error(`PowerShell screenshot failed: ${err.message}`));
        else resolve();
      },
    );
  });
}

/**
 * WSL — invoke `powershell.exe` on the Windows host to capture the real
 * desktop, then read the PNG back from the Linux side. The output path is
 * translated with `wslpath -w` so PowerShell can write to it via \\wsl.localhost.
 */
function captureWsl(outPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('wslpath', ['-w', outPath], (err: Error | null, stdout: string) => {
      if (err) {
        reject(new Error(`wslpath failed: ${err.message}`));
        return;
      }
      const winPath = stdout.trim();
      const script  = powershellCaptureScript(winPath);
      execFile(
        'powershell.exe',
        ['-NonInteractive', '-NoProfile', '-Command', script],
        (err2: Error | null) => {
          if (err2) reject(new Error(`powershell.exe screenshot failed: ${err2.message}`));
          else resolve();
        },
      );
    });
  });
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Capture the screen and return a base64-encoded PNG.
 *
 * @param opts - Optional capture parameters.
 * @returns A {@link ScreenshotResult} ready to embed in an MCP image content block.
 * @throws If the OS tool is missing or permission is denied.
 *
 * @example
 * const shot = await captureScreen();
 * // Use in an MCP tool response:
 * return { content: [{ type: 'image', data: shot.data, mimeType: shot.mimeType }] };
 */
export async function captureScreen(opts: ScreenshotOptions = {}): Promise<ScreenshotResult> {
  const outPath = tempPngPath();

  try {
    const p = platform();
    if      (p === 'darwin')         await captureMacOS(outPath, opts);
    else if (p === 'linux' && isWsl()) await captureWsl(outPath);
    else if (p === 'linux')          await captureLinux(outPath);
    else                             await captureWindows(outPath);

    const buffer = fs.readFileSync(outPath);
    const data   = buffer.toString('base64');

    // Best-effort PNG dimension parsing (bytes 16-23 of a valid PNG are W + H)
    let width  = 0;
    let height = 0;
    if (buffer.length > 24 && buffer.slice(1, 4).toString() === 'PNG') {
      width  = buffer.readUInt32BE(16);
      height = buffer.readUInt32BE(20);
    }

    return { data, mimeType: 'image/png', width, height, timestamp: new Date().toISOString() };
  } finally {
    // Always clean up the temp file
    try { fs.unlinkSync(outPath); } catch { /* ignore */ }
  }
}

/**
 * Check whether a screen capture is likely to succeed on this platform.
 * Returns `{ available: true }` or `{ available: false, reason: '…' }`.
 *
 * Useful for the `get_screenshot_info` MCP tool so the AI knows in advance
 * whether to attempt a capture.
 */
export async function checkAvailability(): Promise<{ available: boolean; reason?: string }> {
  try {
    const p = platform();
    if (p === 'win32') {
      // PowerShell is always available on Windows
      return { available: true };
    }
    if (p === 'darwin') {
      // screencapture is always available on macOS
      return { available: true };
    }
    if (p === 'linux' && isWsl()) {
      // WSL: we shell out to powershell.exe on the Windows host
      const found = await new Promise<boolean>((res) => {
        execFile('which', ['powershell.exe'], (err: Error | null) => res(!err));
      });
      return found
        ? { available: true }
        : { available: false, reason: 'powershell.exe not found on PATH inside WSL' };
    }
    // Linux: check for at least one tool
    const tools = ['scrot', 'gnome-screenshot', 'import'];
    for (const tool of tools) {
      const found = await new Promise<boolean>((res) => {
        execFile('which', [tool], (err) => res(!err));
      });
      if (found) return { available: true };
    }
    return {
      available: false,
      reason: 'No screenshot tool found. Install scrot: sudo apt install scrot',
    };
  } catch (err) {
    return { available: false, reason: String(err) };
  }
}
