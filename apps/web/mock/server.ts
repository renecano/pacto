import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  ClientFrame,
  LIMITS,
  PROTOCOL_VERSION,
  ServerFrame,
  WS_CLOSE,
  WS_IDLE_TIMEOUT_MS,
  WS_PATH,
  routes,
  type PactoEvent,
  type RouteDef,
  type RouteName,
} from '@pacto/protocol';
import { MockError, type MockRoom, type Auth } from './engine';

/**
 * Protocol-faithful HTTP + WebSocket server over a `MockRoom`. Routes come
 * from the protocol's route table; bodies and queries are validated with its
 * schemas, and every response and every WebSocket frame is validated against
 * the protocol before it is sent. A response that would not validate is a
 * bug in the mock and fails loudly with a 500.
 */

type Handler = (ctx: {
  auth: Auth | null;
  params: Record<string, string>;
  body: never;
  query: never;
}) => unknown;

function handlers(room: MockRoom): Partial<Record<RouteName, Handler>> {
  const h = {
    health: () => ({ ok: true, version: 'mock', protocol: PROTOCOL_VERSION }),
    createRoom: () => {
      throw new MockError(
        403,
        'forbidden',
        'the mock server hosts a single scripted room; join it instead',
      );
    },
    joinRoom: ({ body }: { body: { inviteCode: string; name: string } }) => {
      const { member, token } = room.join(body.inviteCode, body.name);
      return { room: room.state.room, member, memberToken: token };
    },
    getInvite: () => ({ inviteCode: room.inviteCode }),
    me: ({ auth }: { auth: Auth }) => ({
      room: room.state.room,
      member: auth.member,
      agent: auth.agent,
    }),
    state: () => room.snapshot(),
    events: ({ query }: { query: { after: number; limit: number } }) => ({
      events: room.eventsAfter(query.after, query.limit),
      headSeq: room.headSeq,
    }),
    registerAgent: ({
      auth,
      body,
    }: {
      auth: Auth;
      body: Parameters<MockRoom['registerAgent']>[1];
    }) => room.registerAgent(auth, body),
    updateAgent: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: Parameters<MockRoom['updateAgent']>[2];
    }) => ({
      agent: room.updateAgent(auth, params.id, body),
    }),
    reportEdit: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: { path: string; tool: string };
    }) => {
      room.reportEdit(auth, params.id, body.path, body.tool);
      return { ok: true };
    },
    reportProgress: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: { taskId?: string | null; summary: string };
    }) => {
      room.reportProgress(auth, params.id, body.taskId ?? null, body.summary);
      return { ok: true };
    },
    createTask: ({ auth, body }: { auth: Auth; body: Parameters<MockRoom['createTask']>[1] }) => ({
      task: room.createTask(auth, body),
    }),
    updateTask: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: Parameters<MockRoom['updateTask']>[2];
    }) => ({
      task: room.updateTask(auth, params.id, body),
    }),
    claimTask: ({ auth, params }: { auth: Auth; params: { id: string } }) => ({
      task: room.claimTask(auth, params.id),
    }),
    handoffTask: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: Parameters<MockRoom['handoff']>[2];
    }) => room.handoff(auth, params.id, body),
    acceptHandoff: ({ auth, params }: { auth: Auth; params: { id: string } }) =>
      room.acceptHandoff(auth, params.id),
    askQuestion: ({
      auth,
      body,
    }: {
      auth: Auth;
      body: Parameters<MockRoom['askQuestion']>[1];
    }) => ({
      question: room.askQuestion(auth, body),
    }),
    answerQuestion: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: { answer: string };
    }) => ({
      question: room.answerQuestion(auth, params.id, body.answer),
    }),
    requestTaskChange: ({
      auth,
      body,
    }: {
      auth: Auth;
      body: Parameters<MockRoom['requestTaskChange']>[1];
    }) => ({
      request: room.requestTaskChange(auth, body),
      task: null,
    }),
    decideTaskChange: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: { decision: 'approve' | 'reject' };
    }) => room.decideTaskChange(auth, params.id, body.decision),
    createClaim: ({ auth, body }: { auth: Auth; body: Parameters<MockRoom['createClaim']>[1] }) =>
      room.createClaim(auth, body),
    releaseClaim: ({ auth, params }: { auth: Auth; params: { id: string } }) => ({
      claim: room.releaseClaim(auth, params.id),
    }),
    sendMessage: ({
      auth,
      body,
    }: {
      auth: Auth;
      body: Parameters<MockRoom['sendMessage']>[1];
    }) => ({
      message: room.sendMessage(auth, body),
    }),
    inbox: ({ auth, query }: { auth: Auth; query: { after: number } }) =>
      room.inbox(auth, query.after),
    createContract: ({
      auth,
      body,
    }: {
      auth: Auth;
      body: Parameters<MockRoom['createContract']>[1];
    }) => ({
      contract: room.createContract(auth, body),
    }),
    getContract: ({ params }: { params: { id: string } }) => room.contractDetail(params.id),
    updateConsumers: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: { consumers: Parameters<MockRoom['updateConsumers']>[2] };
    }) => ({
      contract: room.updateConsumers(auth, params.id, body.consumers),
    }),
    proposeChange: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: Parameters<MockRoom['proposeChange']>[2];
    }) => room.proposeChange(auth, params.id, body),
    reviewProposal: ({
      auth,
      params,
      body,
    }: {
      auth: Auth;
      params: { id: string };
      body: { decision: 'approve' | 'reject'; comment?: string | null };
    }) => room.reviewProposal(auth, params.id, body.decision, body.comment ?? null),
    withdrawProposal: ({ auth, params }: { auth: Auth; params: { id: string } }) =>
      room.withdrawProposal(auth, params.id),
    radarReport: ({ auth, body }: { auth: Auth; body: Parameters<MockRoom['radarReport']>[1] }) =>
      room.radarReport(auth, body),
    checkEdit: ({ auth, body }: { auth: Auth; body: Parameters<MockRoom['checkEdit']>[1] }) =>
      room.checkEdit(auth, body),
    resolveAlert: ({ auth, params }: { auth: Auth; params: { id: string } }) => ({
      alert: room.resolveAlert(auth, params.id),
    }),
  };
  return h as unknown as Partial<Record<RouteName, Handler>>;
}

interface CompiledRoute {
  name: RouteName;
  def: RouteDef;
  regex: RegExp;
  keys: string[];
}

function compile(): CompiledRoute[] {
  return (Object.keys(routes) as RouteName[]).map((name) => {
    const def = routes[name] as RouteDef;
    const keys: string[] = [];
    const pattern = def.path.replace(/:([a-zA-Z]+)/g, (_, k: string) => {
      keys.push(k);
      return '([^/]+)';
    });
    return { name, def, regex: new RegExp(`^${pattern}$`), keys };
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(body));
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
) {
  sendJson(res, status, { error: { code, message, ...(details && { details }) } });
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
  const { room } = options;
  const table = compile();
  const impl = handlers(room);
  const onInvalid =
    options.onInvalid ??
    ((what, err) => console.error(`[mock] ${what} does not match the protocol`, err));

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      console.error('[mock] unhandled error', err);
      if (!res.headersSent) sendError(res, 500, 'internal', 'internal error');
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
    const matched = table
      .map((r) => ({ r, m: r.regex.exec(url.pathname) }))
      .find(({ r, m }) => m && r.def.method === req.method);
    if (!matched?.m)
      return sendError(res, 404, 'not_found', `no route ${req.method} ${url.pathname}`);
    const { r, m } = matched;
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));

    try {
      let auth: Auth | null = null;
      if (r.def.auth !== 'none') {
        const header = req.headers.authorization ?? '';
        const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? null;
        auth = room.authenticate(token);
        if (r.def.auth === 'member' && auth.agent) {
          throw new MockError(
            403,
            'human_required',
            `${r.name} requires a human member's token, not an agent's`,
          );
        }
        if (auth.agent) room.touch(auth.agent.id);
      }
      let body: unknown;
      if (r.def.body) {
        let raw: unknown;
        try {
          raw = JSON.parse(await readBody(req));
        } catch (err) {
          if (err instanceof MockError) throw err;
          throw new MockError(400, 'bad_request', 'body must be JSON');
        }
        const parsed = r.def.body.safeParse(raw);
        if (!parsed.success) {
          return sendError(res, 400, 'bad_request', 'invalid body', {
            issues: parsed.error.issues,
          });
        }
        body = parsed.data;
      }
      let query: unknown;
      if (r.def.query) {
        const parsed = r.def.query.safeParse(Object.fromEntries(url.searchParams));
        if (!parsed.success) {
          return sendError(res, 400, 'bad_request', 'invalid query', {
            issues: parsed.error.issues,
          });
        }
        query = parsed.data;
      }
      const handler = impl[r.name];
      if (!handler)
        return sendError(res, 404, 'not_found', `route ${r.name} is not served by the mock`);
      const result = handler({ auth, params, body: body as never, query: query as never });
      const out = r.def.response.safeParse(result);
      if (!out.success) {
        onInvalid(`response of ${r.name}`, out.error);
        return sendError(
          res,
          500,
          'internal',
          `mock response of ${r.name} does not match the protocol`,
        );
      }
      sendJson(res, 200, out.data);
    } catch (err) {
      if (err instanceof MockError)
        return sendError(res, err.status, err.code, err.message, err.details);
      throw err;
    }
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

  function sendFrame(ws: WebSocket, frame: unknown): void {
    const parsed = ServerFrame.safeParse(frame);
    if (!parsed.success) {
      onInvalid('websocket frame', parsed.error);
      return;
    }
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(parsed.data));
  }

  function onConnection(ws: WebSocket): void {
    let auth: Auth | null = null;
    let lastSent = 0;
    let unsubscribe: (() => void) | null = null;
    let lastActivity = Date.now();
    const authTimer = setTimeout(() => {
      if (!auth) ws.close(WS_CLOSE.unauthorized, 'auth timeout');
    }, 10_000);
    const idleTimer = setInterval(() => {
      if (Date.now() - lastActivity > WS_IDLE_TIMEOUT_MS) ws.close(WS_CLOSE.idle, 'idle');
    }, 15_000);

    const deliver = (e: PactoEvent) => {
      if (e.seq <= lastSent) return;
      lastSent = e.seq;
      sendFrame(ws, { type: 'event', event: e });
    };

    ws.on('message', (data: RawData) => {
      lastActivity = Date.now();
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        ws.close(WS_CLOSE.badMessage, 'frames must be JSON');
        return;
      }
      const parsed = ClientFrame.safeParse(json);
      if (!parsed.success) {
        sendFrame(ws, { type: 'error', code: 'bad_request', message: 'invalid frame' });
        if (!auth) ws.close(WS_CLOSE.badMessage, 'invalid frame');
        return;
      }
      const frame = parsed.data;
      if (frame.type === 'auth') {
        if (auth) {
          sendFrame(ws, { type: 'error', code: 'bad_request', message: 'already authenticated' });
          return;
        }
        try {
          auth = room.authenticate(frame.token);
        } catch {
          ws.close(WS_CLOSE.unauthorized, 'invalid token');
          return;
        }
        if (auth.agent) room.touch(auth.agent.id);
        sendFrame(ws, {
          type: 'ready',
          room: room.state.room,
          member: auth.member,
          agent: auth.agent ? room.agent(auth.agent.id) : null,
          headSeq: room.headSeq,
        });
        if (frame.replay === false) lastSent = room.headSeq;
        else {
          let after = frame.lastSeq ?? 0;
          for (;;) {
            const page = room.eventsAfter(after, LIMITS.eventPage);
            for (const e of page) deliver(e);
            if (page.length < LIMITS.eventPage) break;
            after = page[page.length - 1]!.seq;
          }
        }
        unsubscribe = room.subscribe(deliver);
        return;
      }
      if (!auth) {
        ws.close(WS_CLOSE.unauthorized, 'auth first');
        return;
      }
      switch (frame.type) {
        case 'ping':
          sendFrame(ws, { type: 'pong', t: frame.t });
          return;
        case 'agent.heartbeat':
          if (auth.agent?.id === frame.agentId) room.touch(frame.agentId);
          return;
        case 'radar.report':
          try {
            const { alerts } = room.radarReport(auth, frame.report);
            sendFrame(ws, { type: 'radar.ack', ref: frame.ref, alerts });
          } catch (err) {
            const e = err instanceof MockError ? err : null;
            sendFrame(ws, {
              type: 'error',
              code: e?.code ?? 'internal',
              message: e?.message ?? 'radar report failed',
              ref: frame.ref,
            });
          }
          return;
      }
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(idleTimer);
      unsubscribe?.();
    });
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
