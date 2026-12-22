import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WS_CLOSE,
  WS_HEARTBEAT_MS,
  type PactoEvent,
  type RoomSnapshot,
  type ServerFrame,
} from '@pacto/protocol';
import { createRoomStore, type RoomStore, type WebSocketLike } from '../src/lib/store';
import { ANA, ROOM_ID, T0, ev, member, snapshot, task } from './fixtures';

const TOKEN = 'pm_' + 'x'.repeat(43);
const SERVER = 'http://pacto.test';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  // --- server side ---
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  frame(f: ServerFrame | Record<string, unknown> | string) {
    this.onmessage?.({ data: typeof f === 'string' ? f : JSON.stringify(f) });
  }
  serverClose(code = 1006, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

interface Harness {
  store: RoomStore;
  sockets: FakeSocket[];
  /** Current server state served by GET /api/state. */
  server: { snapshot: RoomSnapshot; log: PactoEvent[]; status: number; failNetwork: boolean };
  fetchCalls: string[];
}

function ready(snap: RoomSnapshot, headSeq = snap.headSeq): ServerFrame {
  return { type: 'ready', room: snap.room, member: snap.members[0]!, agent: null, headSeq };
}

function harness(initial: RoomSnapshot, opts: { random?: number } = {}): Harness {
  const sockets: FakeSocket[] = [];
  const fetchCalls: string[] = [];
  const server = { snapshot: initial, log: [] as PactoEvent[], status: 200, failNetwork: false };
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    fetchCalls.push(url.pathname + url.search);
    if (server.failNetwork) throw new TypeError('fetch failed');
    if (server.status !== 200) {
      return new Response(
        JSON.stringify({ error: { code: 'unauthorized', message: 'invalid token' } }),
        {
          status: server.status,
        },
      );
    }
    let body: unknown;
    if (url.pathname === '/api/me')
      body = { room: server.snapshot.room, member: server.snapshot.members[0], agent: null };
    else if (url.pathname === '/api/state') body = server.snapshot;
    else if (url.pathname === '/api/events') {
      const after = Number(url.searchParams.get('after') ?? 0);
      body = { events: server.log.filter((e) => e.seq > after), headSeq: server.snapshot.headSeq };
    } else return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const store = createRoomStore({
    serverUrl: SERVER,
    token: TOKEN,
    fetch: fetchImpl,
    random: () => opts.random ?? 0,
    createWebSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
  });
  return { store, sockets, server, fetchCalls };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const last = <T>(xs: T[]) => xs[xs.length - 1]!;

function taskEvent(seq: number, id = `tsk_${seq}`): PactoEvent {
  return ev(seq, 'task.created', { task: task(id) }, { kind: 'member', memberId: ANA });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

async function connect(h: Harness): Promise<FakeSocket> {
  h.store.start();
  await flush();
  const s = last(h.sockets);
  s.open();
  s.frame(ready(h.server.snapshot));
  return s;
}

describe('room store: initial sync', () => {
  it('loads the snapshot, authenticates with lastSeq = headSeq and goes live', async () => {
    const h = harness(snapshot({ headSeq: 7 }));
    expect(h.store.getState().status).toBe('connecting');
    h.store.start();
    await flush();
    expect(h.fetchCalls).toContain('/api/state');
    expect(h.fetchCalls).toContain('/api/me');
    const s = last(h.sockets);
    expect(s.url).toBe('ws://pacto.test/ws');
    s.open();
    expect(s.sent[0]).toEqual({ type: 'auth', token: TOKEN, lastSeq: 7 });
    s.frame(ready(h.server.snapshot));
    const st = h.store.getState();
    expect(st.status).toBe('live');
    expect(st.identity?.member.name).toBe('Ana');
    expect(st.snapshot?.headSeq).toBe(7);
  });

  it('backfills recent events for the activity feeds without applying them', async () => {
    const h = harness(snapshot({ headSeq: 3 }));
    h.server.log = [taskEvent(1), taskEvent(2), taskEvent(3)];
    await connect(h);
    await flush();
    expect(h.store.getState().recent.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(h.store.getState().snapshot?.tasks).toEqual([]);
  });

  it('marks a rejected token as unauthorized and stops retrying', async () => {
    const h = harness(snapshot());
    h.server.status = 401;
    h.store.start();
    await flush();
    expect(h.store.getState().status).toBe('unauthorized');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.sockets).toHaveLength(0);
  });

  it('treats WebSocket close 4001 as unauthorized', async () => {
    const h = harness(snapshot());
    const s = await connect(h);
    s.serverClose(WS_CLOSE.unauthorized, 'invalid token');
    expect(h.store.getState().status).toBe('unauthorized');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
  });
});

describe('room store: events', () => {
  it('applies events in order and notifies subscribers', async () => {
    const h = harness(snapshot());
    const s = await connect(h);
    const listener = vi.fn();
    h.store.subscribe(listener);
    s.frame({ type: 'event', event: taskEvent(1) });
    s.frame({ type: 'event', event: taskEvent(2) });
    const st = h.store.getState();
    expect(st.snapshot?.headSeq).toBe(2);
    expect(st.snapshot?.tasks.map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);
    expect(st.recent.map((e) => e.seq)).toEqual([1, 2]);
    expect(listener).toHaveBeenCalled();
  });

  it('ignores duplicates (replay overlap)', async () => {
    const h = harness(snapshot());
    const s = await connect(h);
    s.frame({ type: 'event', event: taskEvent(1) });
    const before = h.store.getState().snapshot;
    s.frame({ type: 'event', event: taskEvent(1, 'tsk_other') });
    expect(h.store.getState().snapshot).toBe(before);
    expect(h.store.getState().snapshot?.tasks).toHaveLength(1);
  });

  it('refetches the snapshot on a gap and applies buffered events on top', async () => {
    const h = harness(snapshot());
    const s = await connect(h);
    // The server is at seq 4; the client missed 1..3.
    h.server.snapshot = snapshot({
      headSeq: 4,
      tasks: [task('tsk_1'), task('tsk_2'), task('tsk_3'), task('tsk_4')],
    });
    s.frame({ type: 'event', event: taskEvent(4) });
    // Arrives while the refetch is in flight.
    s.frame({ type: 'event', event: taskEvent(5) });
    expect(h.store.getState().snapshot?.headSeq).toBe(0);
    await flush();
    const st = h.store.getState();
    expect(h.fetchCalls.filter((c) => c === '/api/state')).toHaveLength(2);
    expect(st.snapshot?.headSeq).toBe(5);
    expect(st.snapshot?.tasks.map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
      'tsk_3',
      'tsk_4',
      'tsk_5',
    ]);
    expect(st.status).toBe('live');
  });

  it('ignores frames that do not match the protocol and reports it', async () => {
    const h = harness(snapshot());
    const s = await connect(h);
    s.frame('not json');
    expect(h.store.getState().error).toMatch(/JSON/);
    s.frame({
      type: 'event',
      event: { seq: 1, type: 'task.created', data: { task: { id: 'x' } } },
    });
    expect(h.store.getState().error).toMatch(/protocolo/);
    expect(h.store.getState().snapshot?.headSeq).toBe(0);
    expect(h.store.getState().status).toBe('live');
  });
});

describe('room store: reconnection', () => {
  it('reconnects with backoff and resumes from the last applied seq', async () => {
    const h = harness(snapshot(), { random: 0 });
    const s1 = await connect(h);
    s1.frame({ type: 'event', event: taskEvent(1) });
    s1.frame({ type: 'event', event: taskEvent(2) });
    s1.serverClose(1006);
    let st = h.store.getState();
    expect(st.status).toBe('reconnecting');
    expect(st.attempt).toBe(1);
    expect(st.nextRetryAt).toBe(T0 + 250);
    await vi.advanceTimersByTimeAsync(249);
    expect(h.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sockets).toHaveLength(2);
    const s2 = last(h.sockets);
    s2.open();
    expect(s2.sent[0]).toEqual({ type: 'auth', token: TOKEN, lastSeq: 2 });
    // No snapshot refetch on resume: the WebSocket replay is enough.
    expect(h.fetchCalls.filter((c) => c === '/api/state')).toHaveLength(1);
    h.server.snapshot = { ...h.server.snapshot, headSeq: 3 };
    s2.frame(ready(h.server.snapshot, 3));
    s2.frame({ type: 'event', event: taskEvent(2) });
    s2.frame({ type: 'event', event: taskEvent(3) });
    st = h.store.getState();
    expect(st.status).toBe('live');
    expect(st.attempt).toBe(0);
    expect(st.snapshot?.tasks.map((t) => t.id)).toEqual(['tsk_1', 'tsk_2', 'tsk_3']);
  });

  it('backs off exponentially and reports offline after repeated failures', async () => {
    const h = harness(snapshot(), { random: 0 });
    const s = await connect(h);
    s.serverClose(1006);
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      const st = h.store.getState();
      delays.push(st.nextRetryAt! - Date.now());
      await vi.advanceTimersByTimeAsync(st.nextRetryAt! - Date.now());
      // The new socket fails before opening.
      last(h.sockets).serverClose(1006);
    }
    expect(delays).toEqual([250, 500, 1000, 2000, 4000]);
    expect(h.store.getState().status).toBe('offline');
    expect(h.store.getState().error).toMatch(/WebSocket/);
  });

  it('retries the initial load when the server is unreachable', async () => {
    const h = harness(snapshot(), { random: 0 });
    h.server.failNetwork = true;
    h.store.start();
    await flush();
    expect(h.store.getState().status).toBe('reconnecting');
    expect(h.store.getState().error).toMatch(/No se pudo contactar/);
    h.server.failNetwork = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(h.sockets).toHaveLength(1);
  });

  it('retries immediately when the browser comes back online', async () => {
    const h = harness(snapshot(), { random: 0.99 });
    const s = await connect(h);
    s.serverClose(1006);
    h.store.setOnline(false);
    expect(h.store.getState().status).toBe('offline');
    h.store.setOnline(true);
    expect(h.sockets).toHaveLength(2);
    expect(h.store.getState().status).toBe('reconnecting');
  });

  it('pings every heartbeat and drops a silent connection', async () => {
    const h = harness(snapshot());
    const s = await connect(h);
    await vi.advanceTimersByTimeAsync(WS_HEARTBEAT_MS);
    expect(s.sent.filter((f) => (f as { type: string }).type === 'ping')).toHaveLength(1);
    s.frame({ type: 'pong', t: 1 });
    await vi.advanceTimersByTimeAsync(WS_HEARTBEAT_MS);
    expect(s.sent.filter((f) => (f as { type: string }).type === 'ping')).toHaveLength(2);
    // Nothing arrives anymore.
    await vi.advanceTimersByTimeAsync(WS_HEARTBEAT_MS * 2);
    expect(s.closed).not.toBeNull();
    expect(h.store.getState().status).toBe('reconnecting');
    expect(h.store.getState().error).toMatch(/dejó de responder/);
  });

  it('starts over when the server log went backwards (server reset)', async () => {
    const h = harness(snapshot({ headSeq: 10 }));
    const s1 = await connect(h);
    s1.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    h.server.snapshot = snapshot({ headSeq: 2, members: [member(ANA, 'Ana', 'owner')] });
    const s2 = last(h.sockets);
    s2.open();
    s2.frame(ready(h.server.snapshot, 2));
    await flush();
    expect(s2.closed).not.toBeNull();
    const s3 = last(h.sockets);
    expect(s3).not.toBe(s2);
    s3.open();
    expect(s3.sent[0]).toEqual({ type: 'auth', token: TOKEN, lastSeq: 2 });
    s3.frame(ready(h.server.snapshot, 2));
    expect(h.store.getState().snapshot?.headSeq).toBe(2);
    expect(h.store.getState().snapshot?.room.id).toBe(ROOM_ID);
    expect(h.store.getState().status).toBe('live');
  });

  it('stop() closes the socket and cancels retries', async () => {
    const h = harness(snapshot());
    const s = await connect(h);
    h.store.stop();
    expect(s.closed?.code).toBe(1000);
    expect(h.store.getState().status).toBe('stopped');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.sockets).toHaveLength(1);
  });
});

describe('room store: lifecycle', () => {
  it('can be restarted after stop (React StrictMode) and resumes from its seq', async () => {
    const h = harness(snapshot());
    const s1 = await connect(h);
    s1.frame({ type: 'event', event: taskEvent(1) });
    h.store.stop();
    h.store.start();
    await flush();
    const s2 = h.sockets[h.sockets.length - 1]!;
    expect(s2).not.toBe(s1);
    s2.open();
    expect(s2.sent[0]).toEqual({ type: 'auth', token: TOKEN, lastSeq: 1 });
    s2.frame(ready(h.server.snapshot, 1));
    expect(h.store.getState().status).toBe('live');
  });
});
