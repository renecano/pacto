import type { RoomStoreOptions, WebSocketLike } from '../src/lib/store';
import type { Session } from '../src/lib/session';
import { MockRoom } from './engine';
import { createMockProtocol, type LiveConnection } from './protocol';
import { runScenario, seedScenario, type RunningScenario, type ScenarioOptions } from './scenario';

/**
 * The scripted room running inside the page, for the public demo: the
 * dashboard talks to it through its usual `fetch` and `WebSocket` seams, so
 * everything above the transport is the real dashboard code. Nothing leaves
 * the browser, and each visitor gets their own room.
 */

/** Never requested: every call to it is answered in the page. */
export const DEMO_SERVER_URL = 'https://demo.invalid';

export type DemoRole = 'ana' | 'beto' | 'front';

export interface DemoRoom {
  room: MockRoom;
  sessions: Record<DemoRole, Session>;
  transport: Pick<RoomStoreOptions, 'fetch' | 'createWebSocket'>;
  /** Plays the script; the returned handle stops it. */
  play(options?: ScenarioOptions): RunningScenario;
}

export function createDemoRoom(): DemoRoom {
  const room = new MockRoom();
  const cast = seedScenario(room);
  const api = createMockProtocol(room);

  const demoFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const { status, body } = await api.request({
      method: req.method,
      pathname: url.pathname,
      searchParams: url.searchParams,
      authorization: req.headers.get('authorization'),
      body: () => req.text(),
    });
    return Response.json(body, { status });
  };

  const session = (token: string): Session => ({ serverUrl: DEMO_SERVER_URL, token });
  return {
    room,
    sessions: {
      ana: session(cast.tokens.ana),
      beto: session(cast.tokens.beto),
      front: session(cast.tokens.front),
    },
    transport: { fetch: demoFetch, createWebSocket: () => new PageSocket(api.connect) },
    play: (options) => runScenario(room, cast, options),
  };
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** A WebSocket whose other end is in the page. Like a real one, it is always asynchronous. */
class PageSocket implements WebSocketLike {
  readyState = CONNECTING;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  private peer: LiveConnection | null = null;

  constructor(connect: ReturnType<typeof createMockProtocol>['connect']) {
    queueMicrotask(() => {
      if (this.readyState !== CONNECTING) return;
      this.readyState = OPEN;
      this.peer = connect({
        send: (data) =>
          queueMicrotask(() => {
            if (this.readyState === OPEN) this.onmessage?.({ data });
          }),
        close: (code, reason) => this.close(code, reason),
      });
      this.onopen?.({});
    });
  }

  send(data: string): void {
    queueMicrotask(() => {
      if (this.readyState === OPEN) this.peer?.receive(data);
    });
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.peer?.closed();
    this.peer = null;
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }
}
