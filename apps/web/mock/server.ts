import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { WS_PATH } from '@pacto/protocol';
import { MockError, type MockRoom } from './engine';
import { createMockProtocol } from './protocol';

/**
 * The mock protocol (`protocol.ts`) behind a real HTTP + WebSocket server,
 * which also serves the dashboard's static export if there is one.
 */

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new MockError(400, 'bad_request', 'body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** Serves the dashboard's static export (if built), like the real server does. */
async function serveStatic(root: string, urlPath: string, res: ServerResponse): Promise<boolean> {
  const base = resolve(root);
  let path = decodeURIComponent(urlPath);
  if (path.includes('\0')) return false;
  if (path.endsWith('/')) path += 'index.html';
  const candidates = extname(path) ? [path] : [path, `${path}.html`, '/index.html'];
  for (const candidate of candidates) {
    const full = normalize(join(base, candidate));
    if (full !== base && !full.startsWith(base + sep)) return false;
    try {
      const s = await stat(full);
      if (!s.isFile()) continue;
      res.writeHead(200, {
        'content-type': MIME[extname(full)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
      });
      res.end(await readFile(full));
      return true;
    } catch {
      // try the next candidate
    }
  }
  return false;
}

export interface MockServerOptions {
  room: MockRoom;
  port?: number;
  host?: string;
  /** Directory with the dashboard's static export (`apps/web/out`), if any. */
  staticDir?: string | null;
  /** Log every validation failure (they are bugs in the mock). */
  onInvalid?: (what: string, error: unknown) => void;
}

export interface MockServer {
  url: string;
  server: Server;
  close(): Promise<void>;
}

export async function startMockServer(options: MockServerOptions): Promise<MockServer> {
  const api = createMockProtocol(options.room, options.onInvalid);

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      console.error('[mock] unhandled error', err);
      if (!res.headersSent)
        sendJson(res, 500, { error: { code: 'internal', message: 'internal error' } });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mock');
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, PATCH, PUT, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    if (!url.pathname.startsWith('/api/')) {
      if (
        req.method === 'GET' &&
        options.staticDir &&
        (await serveStatic(options.staticDir, url.pathname, res))
      )
        return;
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(
        options.staticDir
          ? 'not found'
          : 'Mock de Pacto: solo API. Corre `pnpm --filter @pacto/web dev` para el dashboard.',
      );
      return;
    }
    const { status, body } = await api.request({
      method: req.method ?? 'GET',
      pathname: url.pathname,
      searchParams: url.searchParams,
      authorization: req.headers.authorization ?? null,
      body: () => readBody(req),
    });
    sendJson(res, status, body);
  }

  // --- WebSocket ------------------------------------------------------------

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if ((req.url ?? '').split('?')[0] !== WS_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
  });

  function onConnection(ws: WebSocket): void {
    const connection = api.connect({
      send: (data) => {
        if (ws.readyState === ws.OPEN) ws.send(data);
      },
      close: (code, reason) => ws.close(code, reason),
    });
    ws.on('message', (data: RawData) => connection.receive(data.toString()));
    ws.on('close', () => connection.closed());
    ws.on('error', () => ws.terminate());
  }

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolveListen());
  });
  const address = server.address() as AddressInfo;
  const host =
    address.address === '::' || address.address === '0.0.0.0' ? 'localhost' : address.address;
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`,
    server,
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
