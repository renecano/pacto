import {
  PactoApiError,
  PactoClient,
  ServerFrame,
  WS_CLOSE,
  WS_HEARTBEAT_MS,
  WS_PATH,
  applyEvent,
  type Agent,
  type ClientFrame,
  type Member,
  type PactoEvent,
  type Room,
  type RoomSnapshot,
} from '@pacto/protocol';
import { DEFAULT_BACKOFF, backoffDelay, type BackoffOptions } from './backoff';
import { wsUrlFor } from './session';

/**
 * Framework-agnostic live room store.
 *
 * It loads `GET /api/state`, opens the WebSocket, authenticates with
 * `lastSeq = snapshot.headSeq` and folds every event with the protocol's
 * `applyEvent`. A `gap` refetches the snapshot; a dropped connection
 * reconnects with exponential backoff and jitter and resumes from the last
 * applied seq, so no event is lost or applied twice. React consumes it with
 * `useSyncExternalStore`; tests drive it with a fake WebSocket and timers.
 */

export type ConnectionStatus =
  /** First load in progress. */
  | 'connecting'
  /** Snapshot loaded and WebSocket authenticated. */
  | 'live'
  /** Lost the connection; retrying soon. */
  | 'reconnecting'
  /** Browser offline, or several retries failed; still retrying with longer delays. */
  | 'offline'
  /** The server rejected the token: a new one is needed. */
  | 'unauthorized'
  /** `stop()` was called. */
  | 'stopped';

export interface Identity {
  room: Room;
  member: Member;
  agent: Agent | null;
}

export interface RoomState {
  status: ConnectionStatus;
  snapshot: RoomSnapshot | null;
  identity: Identity | null;
  /** Recent events (oldest first, unique by seq) for activity feeds. */
  recent: readonly PactoEvent[];
  /** Last connection or protocol problem, in Spanish, for the UI. */
  error: string | null;
  /** Consecutive failed attempts since the last successful connection. */
  attempt: number;
  /** When the next retry is scheduled (epoch ms), if any. */
  nextRetryAt: number | null;
  /** Arrival time of the last server frame. */
  lastFrameAt: number | null;
  online: boolean;
}

/** The subset of the browser WebSocket the store relies on. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

export interface RoomStoreOptions {
  serverUrl: string;
  token: string;
  createWebSocket?: WebSocketFactory;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  timers?: Timers;
  backoff?: BackoffOptions;
  /** How many recent events to keep for activity feeds. */
  historySize?: number;
  /** Close and reconnect if no frame arrives for this long (default 2.5 heartbeats). */
  staleAfterMs?: number;
  /** Attempts after which the indicator says "offline" instead of "reconnecting". */
  offlineAfterAttempts?: number;
}

export interface RoomStore {
  getState(): RoomState;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  /** Skip the pending backoff and retry now (e.g. the browser came back online). */
  retryNow(): void;
  setOnline(online: boolean): void;
  /** Typed REST client bound to the same server and token, for actions. */
  readonly client: PactoClient;
}

const WS_OPEN = 1;

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
};

function describeError(err: unknown): string {
  if (err instanceof PactoApiError) {
    if (err.code === 'network') return 'No se pudo contactar al servidor.';
    if (err.code === 'invalid_response')
      return 'El servidor respondió algo que no cumple el protocolo.';
    return `Error del servidor (${err.code}): ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function isAuthError(err: unknown): boolean {
  return err instanceof PactoApiError && (err.code === 'unauthorized' || err.status === 401);
}

export function createRoomStore(options: RoomStoreOptions): RoomStore {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const timers = options.timers ?? defaultTimers;
  const backoff = options.backoff ?? DEFAULT_BACKOFF;
  const historySize = options.historySize ?? 300;
  const staleAfterMs = options.staleAfterMs ?? WS_HEARTBEAT_MS * 2.5;
  const offlineAfter = options.offlineAfterAttempts ?? 4;
  const createWebSocket: WebSocketFactory =
    options.createWebSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
  const client = new PactoClient({
    baseUrl: options.serverUrl,
    token: options.token,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const wsUrl = wsUrlFor(options.serverUrl, WS_PATH);

  let state: RoomState = {
    status: 'connecting',
    snapshot: null,
    identity: null,
    recent: [],
    error: null,
    attempt: 0,
    nextRetryAt: null,
    lastFrameAt: null,
    online: true,
  };
  const listeners = new Set<() => void>();
  let started = false;
  let stopped = false;
  let ws: WebSocketLike | null = null;
  let retryTimer: unknown = null;
  let heartbeat: unknown = null;
  /** Bumped on every (re)connection; callbacks from older ones are ignored. */
  let generation = 0;
  /** While a gap-triggered snapshot refetch runs, live events wait here. */
  let resyncBuffer: PactoEvent[] | null = null;

  function set(patch: Partial<RoomState>): void {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  }

  function remember(events: readonly PactoEvent[]): readonly PactoEvent[] {
    if (events.length === 0) return state.recent;
    const bySeq = new Map<number, PactoEvent>();
    for (const e of state.recent) bySeq.set(e.seq, e);
    for (const e of events) bySeq.set(e.seq, e);
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-historySize);
  }

  function clearRetry(): void {
    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    retryTimer = null;
  }

  function stopHeartbeat(): void {
    if (heartbeat !== null) timers.clearInterval(heartbeat);
    heartbeat = null;
  }

  function dropSocket(code = 1000, reason = 'client closing'): void {
    stopHeartbeat();
    const s = ws;
    ws = null;
    if (!s) return;
    s.onopen = null;
    s.onmessage = null;
    s.onclose = null;
    // Keep a no-op error handler: closing a socket that is still connecting may
    // still report an error, which must not surface as an uncaught exception.
    s.onerror = () => {};
    try {
      s.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  function becomeUnauthorized(): void {
    generation++;
    clearRetry();
    dropSocket();
    resyncBuffer = null;
    set({
      status: 'unauthorized',
      error: 'El servidor no reconoce este token. Pide uno nuevo o vuelve a unirte a la room.',
      nextRetryAt: null,
    });
  }

  function scheduleReconnect(reason: string): void {
    if (stopped) return;
    generation++;
    dropSocket();
    resyncBuffer = null;
    clearRetry();
    const attempt = state.attempt + 1;
    const delay = backoffDelay(attempt, random(), backoff);
    set({
      status: !state.online || attempt >= offlineAfter ? 'offline' : 'reconnecting',
      attempt,
      error: reason,
      nextRetryAt: now() + delay,
    });
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      reconnect();
    }, delay);
  }

  function reconnect(): void {
    if (stopped) return;
    // With a snapshot in hand, the WebSocket replay from its headSeq is enough.
    if (state.snapshot) openSocket();
    else void loadSnapshot();
  }

  async function loadSnapshot(): Promise<void> {
    const gen = ++generation;
    try {
      const [me, snapshot] = await Promise.all([client.call('me'), client.call('state')]);
      if (gen !== generation || stopped) return;
      set({ snapshot, identity: me, error: null });
      void backfill(snapshot.headSeq);
      openSocket();
    } catch (err) {
      if (gen !== generation || stopped) return;
      if (isAuthError(err)) becomeUnauthorized();
      else scheduleReconnect(describeError(err));
    }
  }

  /** Recent history for the activity feeds (the snapshot itself has none). */
  async function backfill(headSeq: number): Promise<void> {
    if (headSeq === 0) return;
    const limit = Math.min(historySize, 500);
    try {
      const res = await client.call('events', {
        query: { after: Math.max(0, headSeq - limit), limit },
      });
      if (stopped) return;
      const upTo = state.snapshot?.headSeq ?? headSeq;
      set({ recent: remember(res.events.filter((e) => e.seq <= upTo)) });
    } catch {
      // Activity history is a nicety; the live state does not depend on it.
    }
  }

  function send(frame: ClientFrame): void {
    if (ws && ws.readyState === WS_OPEN) ws.send(JSON.stringify(frame));
  }

  function openSocket(): void {
    if (stopped) return;
    const gen = ++generation;
    dropSocket();
    let socket: WebSocketLike;
    try {
      socket = createWebSocket(wsUrl);
    } catch (err) {
      scheduleReconnect(describeError(err));
      return;
    }
    ws = socket;
    let opened = false;
    socket.onopen = () => {
      if (gen !== generation) return;
      opened = true;
      send({ type: 'auth', token: options.token, lastSeq: state.snapshot?.headSeq ?? 0 });
    };
    socket.onmessage = (ev) => {
      if (gen !== generation) return;
      onFrame(ev.data);
    };
    socket.onerror = () => {
      // `onclose` always follows and decides what to do.
    };
    socket.onclose = (ev) => {
      if (gen !== generation) return;
      ws = null;
      stopHeartbeat();
      if (ev.code === WS_CLOSE.unauthorized) {
        becomeUnauthorized();
        return;
      }
      scheduleReconnect(
        opened
          ? 'Se perdió la conexión en vivo con el servidor.'
          : 'No se pudo abrir la conexión en vivo (WebSocket).',
      );
    };
  }

  function onFrame(data: unknown): void {
    set({ lastFrameAt: now() });
    let json: unknown;
    try {
      json = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      set({ error: 'El servidor envió un frame que no es JSON.' });
      return;
    }
    const parsed = ServerFrame.safeParse(json);
    if (!parsed.success) {
      set({ error: 'El servidor envió un frame que no cumple el protocolo; se ignoró.' });
      return;
    }
    const frame = parsed.data;
    switch (frame.type) {
      case 'ready': {
        const snap = state.snapshot;
        // A different room or a log that went backwards (server reset): start over.
        if (!snap || frame.room.id !== snap.room.id || frame.headSeq < snap.headSeq) {
          set({ snapshot: null, recent: [] });
          dropSocket();
          void loadSnapshot();
          return;
        }
        set({
          status: 'live',
          attempt: 0,
          nextRetryAt: null,
          error: null,
          identity: { room: frame.room, member: frame.member, agent: frame.agent },
        });
        startHeartbeat();
        return;
      }
      case 'event':
        onEvent(frame.event);
        return;
      case 'error':
        set({ error: `El servidor informó un error: ${frame.message}` });
        return;
      case 'pong':
      case 'radar.ack':
        return;
    }
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    heartbeat = timers.setInterval(() => {
      const last = state.lastFrameAt ?? 0;
      if (now() - last > staleAfterMs) {
        // The socket looks alive but nothing arrives: treat it as dropped.
        scheduleReconnect('El servidor dejó de responder.');
        return;
      }
      send({ type: 'ping', t: now() });
    }, WS_HEARTBEAT_MS);
  }

  function onEvent(event: PactoEvent): void {
    if (resyncBuffer) {
      resyncBuffer.push(event);
      return;
    }
    const snap = state.snapshot;
    if (!snap) return;
    const result = applyEvent(snap, event);
    if (result.status === 'applied') {
      set({ snapshot: result.state, recent: remember([event]) });
    } else if (result.status === 'gap') {
      void resync(event);
    }
  }

  async function resync(trigger: PactoEvent): Promise<void> {
    resyncBuffer = [trigger];
    const gen = generation;
    try {
      const fresh = await client.call('state');
      if (gen !== generation || stopped) return;
      const buffered = resyncBuffer ?? [];
      resyncBuffer = null;
      let snap = fresh;
      const applied: PactoEvent[] = [];
      for (const e of buffered.sort((a, b) => a.seq - b.seq)) {
        const r = applyEvent(snap, e);
        if (r.status === 'gap') {
          // Still missing events after a fresh snapshot: reconnect cleanly.
          set({ snapshot: snap, recent: remember(applied) });
          scheduleReconnect('Se detectó un hueco en los eventos; resincronizando.');
          return;
        }
        if (r.status === 'applied') applied.push(e);
        snap = r.state;
      }
      set({ snapshot: snap, recent: remember(applied) });
    } catch (err) {
      if (gen !== generation || stopped) return;
      resyncBuffer = null;
      if (isAuthError(err)) becomeUnauthorized();
      else scheduleReconnect(describeError(err));
    }
  }

  return {
    client,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      // Restartable: React StrictMode mounts, unmounts and mounts again.
      if (started && !stopped) return;
      started = true;
      stopped = false;
      set({ status: 'connecting', attempt: 0, nextRetryAt: null, error: null });
      if (state.snapshot) openSocket();
      else void loadSnapshot();
    },
    stop() {
      stopped = true;
      generation++;
      clearRetry();
      dropSocket();
      resyncBuffer = null;
      set({ status: 'stopped', nextRetryAt: null });
    },
    retryNow() {
      if (stopped || retryTimer === null) return;
      clearRetry();
      set({ nextRetryAt: null, status: state.online ? 'reconnecting' : state.status });
      reconnect();
    },
    setOnline(online) {
      if (online === state.online) return;
      if (!online) {
        set({
          online,
          status: state.status === 'reconnecting' ? 'offline' : state.status,
        });
        return;
      }
      set({ online });
      if (retryTimer !== null) {
        clearRetry();
        set({ status: 'reconnecting', nextRetryAt: null });
        reconnect();
      }
    },
  };
}
