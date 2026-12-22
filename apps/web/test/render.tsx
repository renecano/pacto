import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { PactoClient, type PactoEvent, type RoomSnapshot } from '@pacto/protocol';
import { RoomProvider, type RoomContextValue } from '../src/components/room-context';
import type { Identity, RoomState, RoomStore } from '../src/lib/store';
import { T0 } from './fixtures';

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

/**
 * Render a view inside a RoomProvider whose REST client records every call
 * and answers with `respond` (default: 200 with `{}`).
 */
export function renderWithRoom(
  ui: ReactElement,
  opts: {
    snapshot: RoomSnapshot;
    identity: Identity;
    recent?: PactoEvent[];
    respond?: (call: Call) => { status: number; body: unknown };
  },
) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const r = opts.respond?.(call) ?? { status: 200, body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  const client = new PactoClient({
    baseUrl: 'http://pacto.test',
    token: 'pm_' + 'x'.repeat(43),
    fetch: fetchImpl,
    validate: false,
  });
  const state: RoomState = {
    status: 'live',
    snapshot: opts.snapshot,
    identity: opts.identity,
    recent: opts.recent ?? [],
    error: null,
    attempt: 0,
    nextRetryAt: null,
    lastFrameAt: T0,
    online: true,
  };
  const store = {
    client,
    getState: () => state,
    subscribe: () => () => {},
    start() {},
    stop() {},
    retryNow() {},
    setOnline() {},
  } satisfies RoomStore;
  const value: RoomContextValue = {
    store,
    state,
    snapshot: opts.snapshot,
    identity: opts.identity,
    isHuman: opts.identity.agent === null,
    now: T0 + 60_000,
  };
  const result = render(<RoomProvider value={value}>{ui}</RoomProvider>);
  return { ...result, calls };
}
