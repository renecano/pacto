import {
  ClientFrame,
  LIMITS,
  PROTOCOL_VERSION,
  ServerFrame,
  WS_CLOSE,
  WS_IDLE_TIMEOUT_MS,
  routes,
  type PactoEvent,
  type RouteDef,
  type RouteName,
} from '@pacto/protocol';
import { MockError, type MockRoom, type Auth } from './engine';

/**
 * The Pacto protocol over a `MockRoom`, without a transport. `server.ts` puts
 * it behind real HTTP and WebSockets; `browser.ts` runs it inside the page for
 * the public demo.
 *
 * Routes come from the protocol's route table; bodies and queries are
 * validated with its schemas, and every response and every WebSocket frame is
 * validated against the protocol before it is sent. A response that would not
 * validate is a bug in the mock and fails loudly with a 500.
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

export interface ApiRequest {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  /** Value of the `Authorization` header, if any. */
  authorization: string | null;
  /** Reads the raw body; only called when the route has one. */
  body(): Promise<string>;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

/** Server end of a live connection. */
export interface FrameSink {
  send(data: string): void;
  close(code: number, reason: string): void;
}

export interface LiveConnection {
  /** A frame arrived from the client. */
  receive(data: string): void;
  /** The connection ended, whoever closed it. */
  closed(): void;
}

export interface MockProtocol {
  request(req: ApiRequest): Promise<ApiResponse>;
  connect(sink: FrameSink): LiveConnection;
}

function failure(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ApiResponse {
  return { status, body: { error: { code, message, ...(details && { details }) } } };
}

export function createMockProtocol(
  room: MockRoom,
  onInvalid: (what: string, error: unknown) => void = (what, err) =>
    console.error(`[mock] ${what} does not match the protocol`, err),
): MockProtocol {
  const table = compile();
  const impl = handlers(room);

  async function request(req: ApiRequest): Promise<ApiResponse> {
    const matched = table
      .map((r) => ({ r, m: r.regex.exec(req.pathname) }))
      .find(({ r, m }) => m && r.def.method === req.method);
    if (!matched?.m) return failure(404, 'not_found', `no route ${req.method} ${req.pathname}`);
    const { r, m } = matched;
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));

    try {
      let auth: Auth | null = null;
      if (r.def.auth !== 'none') {
        const header = req.authorization ?? '';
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
          raw = JSON.parse(await req.body());
        } catch (err) {
          if (err instanceof MockError) throw err;
          throw new MockError(400, 'bad_request', 'body must be JSON');
        }
        const parsed = r.def.body.safeParse(raw);
        if (!parsed.success) {
          return failure(400, 'bad_request', 'invalid body', {
            issues: parsed.error.issues,
          });
        }
        body = parsed.data;
      }
      let query: unknown;
      if (r.def.query) {
        const parsed = r.def.query.safeParse(Object.fromEntries(req.searchParams));
        if (!parsed.success) {
          return failure(400, 'bad_request', 'invalid query', {
            issues: parsed.error.issues,
          });
        }
        query = parsed.data;
      }
      const handler = impl[r.name];
      if (!handler) return failure(404, 'not_found', `route ${r.name} is not served by the mock`);
      const result = handler({ auth, params, body: body as never, query: query as never });
      const out = r.def.response.safeParse(result);
      if (!out.success) {
        onInvalid(`response of ${r.name}`, out.error);
        return failure(500, 'internal', `mock response of ${r.name} does not match the protocol`);
      }
      return { status: 200, body: out.data };
    } catch (err) {
      if (err instanceof MockError) return failure(err.status, err.code, err.message, err.details);
      throw err;
    }
  }

  function sendFrame(sink: FrameSink, frame: unknown): void {
    const parsed = ServerFrame.safeParse(frame);
    if (!parsed.success) {
      onInvalid('websocket frame', parsed.error);
      return;
    }
    sink.send(JSON.stringify(parsed.data));
  }

  function connect(sink: FrameSink): LiveConnection {
    let auth: Auth | null = null;
    let lastSent = 0;
    let unsubscribe: (() => void) | null = null;
    let lastActivity = Date.now();
    const authTimer = setTimeout(() => {
      if (!auth) sink.close(WS_CLOSE.unauthorized, 'auth timeout');
    }, 10_000);
    const idleTimer = setInterval(() => {
      if (Date.now() - lastActivity > WS_IDLE_TIMEOUT_MS) sink.close(WS_CLOSE.idle, 'idle');
    }, 15_000);

    const deliver = (e: PactoEvent) => {
      if (e.seq <= lastSent) return;
      lastSent = e.seq;
      sendFrame(sink, { type: 'event', event: e });
    };

    const receive = (data: string) => {
      lastActivity = Date.now();
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        sink.close(WS_CLOSE.badMessage, 'frames must be JSON');
        return;
      }
      const parsed = ClientFrame.safeParse(json);
      if (!parsed.success) {
        sendFrame(sink, { type: 'error', code: 'bad_request', message: 'invalid frame' });
        if (!auth) sink.close(WS_CLOSE.badMessage, 'invalid frame');
        return;
      }
      const frame = parsed.data;
      if (frame.type === 'auth') {
        if (auth) {
          sendFrame(sink, { type: 'error', code: 'bad_request', message: 'already authenticated' });
          return;
        }
        try {
          auth = room.authenticate(frame.token);
        } catch {
          sink.close(WS_CLOSE.unauthorized, 'invalid token');
          return;
        }
        if (auth.agent) room.touch(auth.agent.id);
        sendFrame(sink, {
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
        sink.close(WS_CLOSE.unauthorized, 'auth first');
        return;
      }
      switch (frame.type) {
        case 'ping':
          sendFrame(sink, { type: 'pong', t: frame.t });
          return;
        case 'agent.heartbeat':
          if (auth.agent?.id === frame.agentId) room.touch(frame.agentId);
          return;
        case 'radar.report':
          try {
            const { alerts } = room.radarReport(auth, frame.report);
            sendFrame(sink, { type: 'radar.ack', ref: frame.ref, alerts });
          } catch (err) {
            const e = err instanceof MockError ? err : null;
            sendFrame(sink, {
              type: 'error',
              code: e?.code ?? 'internal',
              message: e?.message ?? 'radar report failed',
              ref: frame.ref,
            });
          }
          return;
      }
    };
    const closed = () => {
      clearTimeout(authTimer);
      clearInterval(idleTimer);
      unsubscribe?.();
    };
    return { receive, closed };
  }

  return { request, connect };
}
