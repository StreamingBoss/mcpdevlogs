// src/mcpServer.ts
// Implements the MCP protocol over HTTP + SSE.
// Claude Desktop connects to this as an MCP server.
//
// MCP spec: https://modelcontextprotocol.io/specification

import * as http from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as store from './logStore';
import { captureScreen, checkAvailability } from './screenshotter';

const DEBUG_LOG = '/tmp/devlogs-mcp-debug.log';
function dlog(msg: string) {
  try { fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`); } catch {}
}

// ─── MCP Types (minimal subset) ──────────────────────────────────────────────

interface McpTool {
  name: string;
  description: string;
  inputSchema: object;
}

interface McpRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface McpResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

/** A single item in an MCP tool result content array. */
type McpContentBlock =
  | { type: 'text';  text: string }
  | { type: 'image'; data: string; mimeType: string };

// ─── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS: McpTool[] = [
  {
    name: 'get_logs',
    description:
      'Query the VS Code log buffer. Returns log entries from Output channels, ' +
      'Extension Host console, and Webview panels. Supports filtering by source, ' +
      'channel name, log level, substring/regex, and time range.',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          enum: ['output-channel', 'extension-host', 'webview'],
          description: 'Filter by log origin. Omit for all sources.',
        },
        channel: {
          type: 'string',
          description: 'Filter by channel/panel name (e.g. "MPEG-DASH", "ExtensionHost").',
        },
        level: {
          type: 'string',
          enum: ['log', 'info', 'warn', 'error', 'debug'],
          description: 'Filter by log level.',
        },
        filter: {
          type: 'string',
          description: 'Substring or regex to match against log messages.',
        },
        since: {
          type: 'string',
          description: 'ISO-8601 timestamp. Only return entries after this time.',
        },
        limit: {
          type: 'number',
          description: 'Max entries to return (default: 200, max: 1000).',
        },
      },
    },
  },
  {
    name: 'get_log_tail',
    description: 'Return the N most recent log entries across all sources, newest last.',
    inputSchema: {
      type: 'object',
      properties: {
        n: {
          type: 'number',
          description: 'Number of entries to return (default: 50).',
        },
      },
    },
  },
  {
    name: 'get_log_summary',
    description:
      'Return a concise human-readable summary of the log buffer: total count, ' +
      'error/warning counts, active channels, and the most recent errors.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'clear_logs',
    description: 'Clear the in-memory log buffer.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_channels',
    description: 'List all distinct log channels/sources that have produced entries.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_screen_screenshot',
    description:
      'Capture a screenshot of the entire screen (or a specific display) and return it ' +
      'as an image. Use this to see what the developer is currently looking at — the ' +
      'VS Code window, the running MPEG-DASH player, browser DevTools, or anything else ' +
      'visible on screen. Pair with get_logs for full context: visual state + log output.',
    inputSchema: {
      type: 'object',
      properties: {
        displayIndex: {
          type: 'number',
          description: 'Which display to capture. 0 = primary screen (default). ' +
                       'Use get_screenshot_info to see how many displays are available.',
        },
      },
    },
  },
  {
    name: 'get_screenshot_info',
    description:
      'Check whether screen capture is available on this machine and which OS tool ' +
      'will be used. Call this before get_screen_screenshot if you are unsure whether ' +
      'capture will succeed (e.g. on a headless Linux CI machine it may not be available).',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ─── Tool execution ───────────────────────────────────────────────────────────

/**
 * Execute a named MCP tool and return an array of MCP content blocks.
 * Text-only tools return a single `{ type: 'text' }` block.
 * The screenshot tool returns an `{ type: 'image' }` block plus a text caption.
 *
 * Declared `async` because screenshot capture is asynchronous.
 */
async function executeTool(
  name: string,
  args: Record<string, unknown>,
): Promise<McpContentBlock[]> {
  const text = (t: string): McpContentBlock[] => [{ type: 'text', text: t }];

  switch (name) {
    case 'get_logs': {
      const entries = store.query({
        source:  args.source  as store.LogSource | undefined,
        channel: args.channel as string | undefined,
        level:   args.level   as store.LogLevel | undefined,
        filter:  args.filter  as string | undefined,
        since:   args.since   as string | undefined,
        limit:   Math.min((args.limit as number | undefined) ?? 200, 1000),
      });
      if (entries.length === 0) return text('No log entries match the query.');
      return text(entries
        .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] [${e.channel ?? e.source}] ${e.message}`)
        .join('\n'));
    }

    case 'get_log_tail': {
      const n = (args.n as number | undefined) ?? 50;
      const entries = store.tail(n);
      if (entries.length === 0) return text('Log buffer is empty.');
      return text(entries
        .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] [${e.channel ?? e.source}] ${e.message}`)
        .join('\n'));
    }

    case 'get_log_summary':
      return text(store.summary());

    case 'clear_logs':
      store.clear();
      return text('Log buffer cleared.');

    case 'list_channels': {
      const entries = store.query({ limit: 10000 });
      const channels = [...new Set(entries.map((e) => `${e.source}/${e.channel ?? '—'}`))];
      return text(channels.length > 0
        ? 'Available channels:\n' + channels.map((c) => `  • ${c}`).join('\n')
        : 'No channels have produced log entries yet.');
    }

    case 'get_screen_screenshot': {
      const displayIndex = (args.displayIndex as number | undefined) ?? 0;
      const shot = await captureScreen({ displayIndex });
      const caption =
        `Screen captured at ${shot.timestamp}` +
        (shot.width ? ` — ${shot.width}×${shot.height}px` : '');
      return [
        { type: 'image', data: shot.data, mimeType: shot.mimeType },
        { type: 'text',  text: caption },
      ];
    }

    case 'get_screenshot_info': {
      const info = await checkAvailability();
      const platform = process.platform;
      const toolMap: Record<string, string> = {
        darwin: 'screencapture (built-in macOS utility)',
        linux:  'scrot / gnome-screenshot / ImageMagick import',
        win32:  'PowerShell + .NET System.Windows.Forms',
      };
      const lines = [
        `Platform: ${platform}`,
        `Tool: ${toolMap[platform] ?? 'unknown'}`,
        `Available: ${info.available ? 'yes' : 'no'}`,
      ];
      if (!info.available && info.reason) lines.push(`Reason: ${info.reason}`);
      return text(lines.join('\n'));
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ─── JSON-RPC handler ─────────────────────────────────────────────────────────

async function handleRpc(req: McpRequest): Promise<McpResponse> {
  const base = { jsonrpc: '2.0' as const, id: req.id };

  try {
    switch (req.method) {
      case 'initialize':
        return {
          ...base,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'devlogs-mcp', version: '0.1.0' },
          },
        };

      case 'tools/list':
        return { ...base, result: { tools: TOOLS } };

      case 'tools/call': {
        const params = req.params as { name: string; arguments?: Record<string, unknown> };
        const content = await executeTool(params.name, params.arguments ?? {});
        return { ...base, result: { content } };
      }

      case 'notifications/initialized':
        return { ...base, result: {} };

      default:
        return { ...base, error: { code: -32601, message: `Method not found: ${req.method}` } };
    }
  } catch (err) {
    return { ...base, error: { code: -32000, message: String(err) } };
  }
}

// ─── OAuth state (local-only, no real auth) ───────────────────────────────────

const _oauthCodes:  Map<string, string> = new Map(); // code → clientId
const _oauthTokens: Set<string>         = new Set();

// ─── SSE client management ────────────────────────────────────────────────────

interface SseClient {
  id: string;
  res: http.ServerResponse;
}

const _clients: Map<string, SseClient> = new Map();
let _clientCounter = 0;

function sendSseEvent(client: SseClient, event: string, data: unknown) {
  try {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    client.res.write(`event: ${event}\ndata: ${payload}\n\n`);
  } catch {
    _clients.delete(client.id);
  }
}

// ─── HTTP server ──────────────────────────────────────────────────────────────

let _server: http.Server | null = null;

export function startServer(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    _server = http.createServer((req, res) => {
      // CORS — Claude Desktop connects from a different origin
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', `http://localhost:${port}`);
      dlog(`${req.method} ${url.pathname}${url.search} accept=${req.headers['accept'] ?? ''} ct=${req.headers['content-type'] ?? ''} auth=${req.headers['authorization'] ? 'yes' : 'no'}`);

      // ── Streamable HTTP transport (MCP 2025-03-26) ───────────────────────
      // Claude Code VSCode uses POST /mcp (or POST /sse) with Accept: text/event-stream
      if (req.method === 'POST' && (url.pathname === '/mcp' || url.pathname === '/sse')) {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', async () => {
          try {
            const rpcReq: McpRequest = JSON.parse(body);
            const rpcRes = await handleRpc(rpcReq);
            const accept = req.headers['accept'] ?? '';
            if (accept.includes('text/event-stream')) {
              res.writeHead(200, {
                'Content-Type':  'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection':    'keep-alive',
              });
              res.write(`event: message\ndata: ${JSON.stringify(rpcRes)}\n\n`);
              res.end();
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(rpcRes));
            }
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(err) }));
          }
        });
        return;
      }

      // ── Webview log ingestion — POSTed by the devBridge injection script ────
      if (req.method === 'POST' && url.pathname === '/webview-log') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          try {
            const entry = JSON.parse(body) as {
              level: string; channel: string; message: string; timestamp: string;
            };
            store.push(
              'webview',
              (entry.level as store.LogLevel) ?? 'log',
              entry.message,
              entry.channel ?? 'unknown',
            );
          } catch { /* malformed — ignore */ }
          res.writeHead(204);
          res.end();
        });
        return;
      }

      // ── SSE endpoint: Claude Desktop subscribes here ──────────────────────
      if (req.method === 'GET' && url.pathname === '/sse') {
        const clientId = String(++_clientCounter);
        res.writeHead(200, {
          'Content-Type':  'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection':    'keep-alive',
        });

        const client: SseClient = { id: clientId, res };
        _clients.set(clientId, client);

        // Send the endpoint URL so Claude knows where to POST messages
        sendSseEvent(client, 'endpoint', `/message?clientId=${clientId}`);

        req.on('close', () => _clients.delete(clientId));
        return;
      }

      // ── Message endpoint: Claude Desktop POSTs JSON-RPC here ─────────────
      if (req.method === 'POST' && url.pathname === '/message') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          try {
            const rpcReq: McpRequest = JSON.parse(body);
            handleRpc(rpcReq).then((rpcRes) => {
              const clientId = url.searchParams.get('clientId');
              if (clientId) {
                const client = _clients.get(clientId);
                if (client) sendSseEvent(client, 'message', rpcRes);
              }
              res.writeHead(202);
              res.end();
            }).catch((err) => {
              res.writeHead(500);
              res.end(String(err));
            });
          } catch (err) {
            res.writeHead(400);
            res.end(String(err));
          }
        });
        return;
      }

      // ── Health check ──────────────────────────────────────────────────────
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status:      'ok',
          clients:     _clients.size,
          logEntries:  store.size(),
          uptime:      process.uptime(),
          version:     '0.1.0',
        }));
        return;
      }

      // ── OAuth protected resource metadata (RFC 9728) ─────────────────────
      if (req.method === 'GET' && url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        const base = `http://127.0.0.1:${port}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          resource:              base,
          authorization_servers: [base],
        }));
        return;
      }

      // ── OAuth discovery ───────────────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        const base = `http://127.0.0.1:${port}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer:                                base,
          authorization_endpoint:                `${base}/oauth/authorize`,
          token_endpoint:                        `${base}/oauth/token`,
          registration_endpoint:                 `${base}/oauth/register`,
          response_types_supported:              ['code'],
          grant_types_supported:                 ['authorization_code'],
          code_challenge_methods_supported:      ['S256'],
        }));
        return;
      }

      // ── OAuth dynamic client registration ────────────────────────────────
      if (req.method === 'POST' && url.pathname === '/oauth/register') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          let parsed: Record<string, unknown> = {};
          try { parsed = JSON.parse(body); } catch {}
          const redirectUris = Array.isArray(parsed.redirect_uris) ? parsed.redirect_uris : [];
          const clientId = crypto.randomUUID();
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            client_id:     clientId,
            client_secret: 'local',
            redirect_uris: redirectUris,
            grant_types:   ['authorization_code'],
            response_types: ['code'],
          }));
        });
        return;
      }

      // ── OAuth authorize — immediately redirect with a code ────────────────
      if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state       = url.searchParams.get('state') ?? '';
        const clientId    = url.searchParams.get('client_id') ?? '';
        const code        = crypto.randomUUID();
        _oauthCodes.set(code, clientId);
        const dest = new URL(redirectUri);
        dest.searchParams.set('code', code);
        if (state) dest.searchParams.set('state', state);
        res.writeHead(302, { Location: dest.toString() });
        res.end();
        return;
      }

      // ── OAuth token exchange ──────────────────────────────────────────────
      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const params = new URLSearchParams(body);
          const code   = params.get('code') ?? '';
          if (!_oauthCodes.has(code)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          _oauthCodes.delete(code);
          const token = crypto.randomUUID();
          _oauthTokens.add(token);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token:  token,
            token_type:    'Bearer',
            expires_in:    86400,
          }));
        });
        return;
      }

      dlog(`→ 404 for ${req.method} ${url.pathname}`);
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found', path: url.pathname, method: req.method }));
    });

    _server.listen(port, '0.0.0.0', () => resolve());
    _server.on('error', reject);
  });
}

export function stopServer(): Promise<void> {
  return new Promise((resolve) => {
    _clients.forEach((c) => { try { c.res.end(); } catch {} });
    _clients.clear();
    if (_server) {
      _server.close(() => resolve());
      _server = null;
    } else {
      resolve();
    }
  });
}

export function isRunning(): boolean {
  return _server !== null;
}
