import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  ClientFrame,
  LIMITS,
  WS_CLOSE,
  WS_IDLE_TIMEOUT_MS,
  WS_PATH,
  type Alert,
  type PactoEvent,
  type RadarReport,
  type ServerFrame,
} from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import { HttpError } from '../errors.js';
import { touchAgent } from '../services/agents.js';
import { authenticate } from '../services/rooms.js';
import { eventsAfter, headSeq } from '../services/snapshot.js';

export type RadarHandler = (auth: AuthCtx, report: RadarReport) => Promise<Alert[]>;

export interface HubOptions {
  core: Core;
  /** Handles `radar.report` frames. Without it, those frames get an error. */
  onRadarReport?: RadarHandler;
  authTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** How often idle connections are checked. */
  sweepMs?: number;
}

interface Conn {
  ws: WebSocket;
  auth: AuthCtx | null;
  live: boolean;
  buffer: PactoEvent[];
  lastSent: number;
  lastActivity: number;
  unsubscribe: (() => void) | null;
  queue: Promise<void>;
}

/**
 * WebSocket hub: authenticates, replays the event log from the client's last
 * seq, then streams live events. The replay/live handoff is gap-free: live
 * events are buffered while the replay runs and flushed after it, skipping
 * anything the replay already sent.
 */
export class Hub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private readonly conns = new Set<Conn>();
  private readonly timer: NodeJS.Timeout;
  private readonly authTimeoutMs: number;
  private readonly idleTimeoutMs: number;

  constructor(private readonly options: HubOptions) {
    this.authTimeoutMs = options.authTimeoutMs ?? 10_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? WS_IDLE_TIMEOUT_MS;
    this.timer = setInterval(() => this.closeIdle(), options.sweepMs ?? 15_000);
    this.timer.unref();
  }

  get size(): number {
    return this.conns.size;
  }

  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const path = (req.url ?? '').split('?')[0];
      if (path !== WS_PATH) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
  }

  private send(conn: Conn, frame: ServerFrame): void {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(frame));
  }

  private onConnection(ws: WebSocket): void {
    const conn: Conn = {
      ws,
      auth: null,
      live: false,
      buffer: [],
      lastSent: 0,
      lastActivity: Date.now(),
      unsubscribe: null,
      queue: Promise.resolve(),
    };
    this.conns.add(conn);
    const authTimer = setTimeout(() => {
      if (!conn.auth) ws.close(WS_CLOSE.unauthorized, 'auth timeout');
    }, this.authTimeoutMs);
    authTimer.unref();

    ws.on('message', (data: RawData) => {
      conn.lastActivity = Date.now();
      // Frames are handled one at a time, in order.
      conn.queue = conn.queue
        .then(() => this.onFrame(conn, data))
        .catch((err: unknown) => {
          console.error('[pacto] ws frame failed', err);
          this.send(conn, { type: 'error', code: 'internal', message: 'internal error' });
        });
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      conn.unsubscribe?.();
      this.conns.delete(conn);
    });
    ws.on('error', () => ws.terminate());
  }

  private async onFrame(conn: Conn, data: RawData): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(data.toString());
    } catch {
      conn.ws.close(WS_CLOSE.badMessage, 'frames must be JSON');
      return;
    }
    const parsed = ClientFrame.safeParse(json);
    if (!parsed.success) {
      this.send(conn, { type: 'error', code: 'bad_request', message: 'invalid frame' });
      if (!conn.auth) conn.ws.close(WS_CLOSE.badMessage, 'invalid frame');
      return;
    }
    const frame = parsed.data;
    if (frame.type === 'auth') return this.onAuth(conn, frame);
    if (!conn.auth) {
      conn.ws.close(WS_CLOSE.unauthorized, 'auth first');
      return;
    }
    const auth = conn.auth;
    switch (frame.type) {
      case 'ping':
        this.send(conn, { type: 'pong', t: frame.t });
        return;
      case 'agent.heartbeat':
        if (auth.agent?.id === frame.agentId) await touchAgent(this.options.core, auth.agent);
        return;
      case 'radar.report': {
        if (!this.options.onRadarReport) {
          this.send(conn, {
            type: 'error',
            code: 'unsupported',
            message: 'radar is not enabled',
            ref: frame.ref,
          });
          return;
        }
        try {
          const alerts = await this.options.onRadarReport(auth, frame.report);
          this.send(conn, { type: 'radar.ack', ref: frame.ref, alerts });
        } catch (err) {
          const e = err instanceof HttpError ? err : null;
          this.send(conn, {
            type: 'error',
            code: e?.code ?? 'internal',
            message: e?.message ?? 'radar report failed',
            ref: frame.ref,
          });
        }
        return;
      }
    }
  }

  private async onAuth(conn: Conn, frame: Extract<ClientFrame, { type: 'auth' }>): Promise<void> {
    if (conn.auth) {
      this.send(conn, { type: 'error', code: 'bad_request', message: 'already authenticated' });
      return;
    }
    const { core } = this.options;
    let auth: AuthCtx;
    try {
      auth = await authenticate(core, frame.token);
    } catch {
      conn.ws.close(WS_CLOSE.unauthorized, 'invalid token');
      return;
    }
    conn.auth = auth;
    // Subscribe before reading the head so nothing committed in between is lost.
    conn.unsubscribe = core.bus.subscribe(auth.room.id, (e) => {
      if (conn.live) this.deliver(conn, e);
      else conn.buffer.push(e);
    });
    if (auth.agent) await touchAgent(core, auth.agent);
    const head = await headSeq(core, auth.room.id);
    this.send(conn, {
      type: 'ready',
      room: auth.room,
      member: auth.member,
      agent: auth.agent,
      headSeq: head,
    });

    if (frame.replay === false) {
      conn.lastSent = head;
    } else {
      let after = frame.lastSeq ?? 0;
      for (;;) {
        const page = await eventsAfter(core, auth.room.id, after, LIMITS.eventPage);
        for (const e of page) this.deliver(conn, e);
        if (page.length < LIMITS.eventPage) break;
        after = page[page.length - 1]!.seq;
      }
      if (conn.lastSent < after) conn.lastSent = after;
    }
    for (const e of conn.buffer) this.deliver(conn, e);
    conn.buffer = [];
    conn.live = true;
  }

  private deliver(conn: Conn, e: PactoEvent): void {
    if (e.seq <= conn.lastSent) return;
    conn.lastSent = e.seq;
    this.send(conn, { type: 'event', event: e });
  }

  private closeIdle(): void {
    const now = Date.now();
    for (const c of this.conns) {
      if (now - c.lastActivity > this.idleTimeoutMs) c.ws.close(WS_CLOSE.idle, 'idle');
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    for (const c of this.conns) c.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
