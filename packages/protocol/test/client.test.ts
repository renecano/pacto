import { describe, expect, it } from 'vitest';
import { PactoApiError, PactoClient, buildPath, routes } from '../src/index.js';
import { ana, room, task } from './fixtures.js';

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const r = handler(url, init ?? {});
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { f, calls };
}

describe('routes', () => {
  it('has unique method+path pairs', () => {
    const keys = Object.values(routes).map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it('requires a human for every approval route', () => {
    for (const name of [
      'answerQuestion',
      'decideTaskChange',
      'reviewProposal',
      'resolveAlert',
      'registerAgent',
    ] as const) {
      expect(routes[name].auth).toBe('member');
    }
  });
  it('builds paths with encoded params', () => {
    expect(buildPath('/api/tasks/:id', { id: 'tsk_1' })).toBe('/api/tasks/tsk_1');
    expect(buildPath('/api/x/:id', { id: 'a/b' })).toBe('/api/x/a%2Fb');
    expect(() => buildPath('/api/tasks/:id')).toThrow(/missing path param/);
  });
});

describe('PactoClient', () => {
  it('sends the bearer token, body and params, and validates the response', async () => {
    const { f, calls } = fakeFetch(() => ({
      status: 200,
      body: { task: task({ status: 'done', version: 2 }) },
    }));
    const c = new PactoClient({ baseUrl: 'http://x/', token: 'pm_abc', fetch: f });
    const out = await c.call('updateTask', { params: { id: 'tsk_1' }, body: { status: 'done' } });
    expect(out.task.status).toBe('done');
    expect(calls[0]?.url).toBe('http://x/api/tasks/tsk_1');
    expect(calls[0]?.init.method).toBe('PATCH');
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe('Bearer pm_abc');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ status: 'done' });
  });

  it('encodes query strings', async () => {
    const { f, calls } = fakeFetch(() => ({ status: 200, body: { events: [], headSeq: 0 } }));
    const c = new PactoClient({ baseUrl: 'http://x', token: 'pm_abc', fetch: f });
    await c.call('events', { query: { after: 7, limit: 50 } });
    expect(calls[0]?.url).toBe('http://x/api/events?after=7&limit=50');
  });

  it('maps API errors to PactoApiError', async () => {
    const { f } = fakeFetch(() => ({
      status: 403,
      body: {
        error: {
          code: 'human_required',
          message: 'needs a human',
          details: { requestId: 'tcr_1' },
        },
      },
    }));
    const c = new PactoClient({ baseUrl: 'http://x', token: 'pa_abc', fetch: f });
    const err = await c.call('me').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PactoApiError);
    expect(err).toMatchObject({
      status: 403,
      code: 'human_required',
      details: { requestId: 'tcr_1' },
    });
  });

  it('rejects responses that break the protocol', async () => {
    const { f } = fakeFetch(() => ({
      status: 200,
      body: { room, member: { ...ana, role: 'god' }, agent: null },
    }));
    const c = new PactoClient({ baseUrl: 'http://x', token: 'pm_abc', fetch: f });
    await expect(c.call('me')).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('refuses to call authenticated routes without a token', async () => {
    const { f, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    const c = new PactoClient({ baseUrl: 'http://x', fetch: f });
    await expect(c.call('me')).rejects.toMatchObject({ code: 'unauthorized' });
    expect(calls).toHaveLength(0);
  });

  it('reports network failures', async () => {
    const f = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    const c = new PactoClient({ baseUrl: 'http://x', token: 'pm_a', fetch: f });
    await expect(c.call('me')).rejects.toMatchObject({ code: 'network', status: 0 });
  });

  it('keeps the transport cause that fetch hides behind "fetch failed"', async () => {
    const f = (async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    }) as typeof fetch;
    const c = new PactoClient({ baseUrl: 'http://x', token: 'pm_a', fetch: f });
    await expect(c.call('me')).rejects.toThrow('cannot reach http://x: fetch failed (ECONNRESET)');
  });
});
