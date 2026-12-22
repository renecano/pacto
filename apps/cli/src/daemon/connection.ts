import WebSocket from 'ws';
import {
  ServerFrame,
  WS_CLOSE,
  WS_HEARTBEAT_MS,
  WS_PATH,
  type ClientFrame,
  type ServerFrame as Frame,
} from '@pacto/protocol';

export interface ConnectionOptions {
  server: string;
  token: string;
  /** Called for every valid frame from the server. */
  onFrame: (frame: Frame) => void;
  /** Called after each successful authentication (first connect and reconnects). */
  onReady?: (frame: Extract<Frame, { type: 'ready' }>, reconnect: boolean) => void;
  /** Connection state changes, for logging. */
  onState?: (state: 'connecting' | 'open' | 'closed', info?: string) => void;
  /** The server rejected the token: reconnecting is pointless. */
  onFatal?: (reason: string) => void;
  heartbeatMs?: number;
  backoff?: { baseMs: number; capMs: number };
  /** For tests: random source for jitter. */
  random?: () => number;
}

/**
 * WebSocket client with automatic reconnection (exponential backoff with
 * jitter, capped), a `ping` heartbeat, dead-connection detection and replay
 * from the last seen event seq on reconnect, so no event is missed.
 */
export class PactoConnection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = false;
  private ready = false;
  private everReady = false;
  private lastSeq = 0;
  private lastHeard = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly heartbeatMs: number;
  private readonly backoff: { baseMs: number; capMs: number };
  private readonly random: () => number;

  constructor(private readonly opts: ConnectionOptions) {
    this.heartbeatMs = opts.heartbeatMs ?? WS_HEARTBEAT_MS;
    this.backoff = opts.backoff ?? { baseMs: 500, capMs: 30_000 };
    this.random = opts.random ?? Math.random;
  }

  get isReady(): boolean {
    return this.ready;
  }

  get seq(): number {
    return this.lastSeq;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  /** Delay before reconnect attempt `n` (0-based): equal jitter on an exponential curve. */
  delayFor(n: number): number {
    const exp = Math.min(this.backoff.capMs, this.backoff.baseMs * 2 ** n);
    return Math.round(exp / 2 + (this.random() * exp) / 2);
  }

  /** Send a frame if authenticated. Returns false when it could not be sent. */
  send(frame: ClientFrame): boolean {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.clearHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        ws.terminate();
        resolve();
      }, 1_000);
      ws.once('close', () => {
        clearTimeout(t);
        resolve();
      });
      ws.close(1000, 'bye');
    });
  }

  private url(): string {
    return `${this.opts.server.replace(/^http/, 'ws').replace(/\/+$/, '')}${WS_PATH}`;
  }

  private connect(): void {
    if (this.stopped) return;
    this.opts.onState?.('connecting');
    const ws = new WebSocket(this.url(), { handshakeTimeout: 10_000, maxPayload: 8 * 1024 * 1024 });
    this.ws = ws;
    ws.on('open', () => {
      this.lastHeard = Date.now();
      const auth: ClientFrame =
        this.everReady && this.lastSeq > 0
          ? { type: 'auth', token: this.opts.token, lastSeq: this.lastSeq, replay: true }
          : { type: 'auth', token: this.opts.token, replay: false };
      ws.send(JSON.stringify(auth));
      this.startHeartbeat(ws);
    });
    ws.on('message', (data) => {
      this.lastHeard = Date.now();
      let frame: Frame;
      try {
        const parsed = ServerFrame.safeParse(JSON.parse(data.toString()));
        if (!parsed.success) return;
        frame = parsed.data;
      } catch {
        return;
      }
      if (frame.type === 'ready') {
        const reconnect = this.everReady;
        this.ready = true;
        this.everReady = true;
        this.attempt = 0;
        if (!reconnect || this.lastSeq === 0) this.lastSeq = frame.headSeq;
        this.opts.onState?.('open');
        this.opts.onReady?.(frame, reconnect);
      } else if (frame.type === 'event') {
        if (frame.event.seq <= this.lastSeq) return; // duplicate from replay overlap
        this.lastSeq = frame.event.seq;
      }
      this.opts.onFrame(frame);
    });
    ws.on('close', (code, reason) => {
      this.clearHeartbeat();
      if (this.ws === ws) this.ws = null;
      const wasReady = this.ready;
      this.ready = false;
      if (this.stopped) return;
      if (code === WS_CLOSE.unauthorized) {
        this.stopped = true;
        this.opts.onFatal?.(reason.toString() || 'unauthorized');
        return;
      }
      this.opts.onState?.('closed', `${code}${wasReady ? '' : ' (sin conectar)'}`);
      this.scheduleReconnect();
    });
    ws.on('error', () => {
      // 'close' follows and drives the reconnection.
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.delayFor(this.attempt++);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private startHeartbeat(ws: WebSocket): void {
    this.clearHeartbeat();
    this.heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // Nothing heard for 2.5 heartbeats: the link is dead even if TCP has not noticed.
      if (Date.now() - this.lastHeard > this.heartbeatMs * 2.5) {
        ws.terminate();
        return;
      }
      ws.send(JSON.stringify({ type: 'ping', t: Date.now() } satisfies ClientFrame));
    }, this.heartbeatMs);
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }
}
