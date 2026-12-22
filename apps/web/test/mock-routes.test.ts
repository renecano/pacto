import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PactoClient, ServerFrame, routes, type RouteName } from '@pacto/protocol';
import { MockRoom } from '../mock/engine';
import { seedScenario, type ScenarioCast } from '../mock/scenario';
import { startMockServer, type MockServer } from '../mock/server';

/**
 * Every route of the protocol's route table, called through the typed client
 * (which validates each response with the protocol schema) against the mock.
 */

let server: MockServer;
let room: MockRoom;
let cast: ScenarioCast;
const invalid: unknown[] = [];
const called = new Set<RouteName>();

function client(token: string | null): PactoClient {
  const c = new PactoClient({ baseUrl: server.url, token });
  const call = c.call.bind(c);
  c.call = ((name: RouteName, ...args: unknown[]) => {
    called.add(name);
    return (call as (n: RouteName, ...a: unknown[]) => Promise<unknown>)(name, ...args);
  }) as typeof c.call;
  return c;
}

beforeAll(async () => {
  room = new MockRoom();
  cast = seedScenario(room);
  server = await startMockServer({ room, port: 0, onInvalid: (w, e) => invalid.push([w, e]) });
});
afterAll(async () => {
  await server.close();
});

describe('mock server: every protocol route', () => {
  it('answers each route with a protocol-valid response', async () => {
    const anon = client(null);
    const ana = client(cast.tokens.ana);
    const beto = client(cast.tokens.beto);
    const api = client(cast.tokens.api);
    const front = client(cast.tokens.front);

    expect((await anon.call('health')).protocol).toBe('1.0.0');
    await expect(
      anon.call('createRoom', { body: { name: 'otra', ownerName: 'Zoe' } }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const joined = await anon.call('joinRoom', {
      body: { inviteCode: 'pcto mock 2026', name: 'Carla' },
    });
    expect(joined.member.name).toBe('Carla');
    const carla = client(joined.memberToken);
    expect((await carla.call('getInvite')).inviteCode).toBe(room.inviteCode);
    expect((await carla.call('me')).agent).toBeNull();
    await carla.call('state');
    await carla.call('events', { query: { after: 0, limit: 10 } });

    const reg = await carla.call('registerAgent', { body: { label: 'Docs', tool: 'other' } });
    const docs = client(reg.agentToken);
    expect((await docs.call('me')).agent?.id).toBe(reg.agent.id);
    await docs.call('updateAgent', { params: { id: reg.agent.id }, body: { status: 'idle' } });
    await docs.call('reportEdit', {
      params: { id: reg.agent.id },
      body: { path: 'docs/README.md', tool: 'Write' },
    });

    const { task } = await docs.call('createTask', {
      body: { title: 'Documentar la API', assignToSelf: true },
    });
    await docs.call('reportProgress', {
      params: { id: reg.agent.id },
      body: { taskId: task.id, summary: 'Primer borrador' },
    });
    await docs.call('updateTask', {
      params: { id: task.id },
      body: { status: 'in_progress', expectedVersion: task.version },
    });
    await expect(
      docs.call('updateTask', {
        params: { id: task.id },
        body: { status: 'review', expectedVersion: 1 },
      }),
    ).rejects.toMatchObject({ code: 'version_mismatch' });
    const { handoff } = await docs.call('handoffTask', {
      params: { id: task.id },
      body: { toAgentId: cast.api.id, context: 'Falta el endpoint de checkout' },
    });
    await api.call('acceptHandoff', { params: { id: handoff.id } });
    const { task: free } = await carla.call('createTask', { body: { title: 'Libre' } });
    await front.call('claimTask', { params: { id: free.id } });

    const q = await docs.call('askQuestion', {
      body: { toMemberId: cast.ana.id, body: '¿Español o inglés?' },
    });
    await ana.call('answerQuestion', {
      params: { id: q.question.id },
      body: { answer: 'Español' },
    });

    const tcr = await api.call('requestTaskChange', {
      body: { taskId: free.id, change: { title: 'Libre (renombrada)' }, reason: 'Más claro' },
    });
    await ana.call('decideTaskChange', {
      params: { id: tcr.request.id },
      body: { decision: 'approve' },
    });

    const claim = await docs.call('createClaim', {
      body: { kind: 'path', pattern: 'web/src/features/**', ttlMinutes: 30 },
    });
    expect(claim.overlaps.length).toBeGreaterThan(0);
    await docs.call('releaseClaim', { params: { id: claim.claim.id } });

    const msg = await docs.call('sendMessage', {
      body: { to: { kind: 'member', memberId: cast.ana.id }, body: 'Hola' },
    });
    await ana.call('sendMessage', {
      body: {
        to: { kind: 'agent', agentId: reg.agent.id },
        body: 'Hola',
        threadId: msg.message.id,
      },
    });
    expect(
      (await ana.call('inbox', { query: { after: 0 } })).messages.some(
        (m) => m.id === msg.message.id,
      ),
    ).toBe(true);

    const { contract } = await carla.call('createContract', {
      body: {
        name: 'docs-index',
        kind: 'json-schema',
        content: '{"type":"object"}',
        consumers: [{ memberId: cast.beto.id, agentId: null }],
      },
    });
    await carla.call('getContract', { params: { id: contract.id } });
    await carla.call('updateConsumers', {
      params: { id: contract.id },
      body: { consumers: [{ memberId: cast.beto.id, agentId: cast.api.id }] },
    });
    const p1 = await docs.call('proposeChange', {
      params: { id: contract.id },
      body: { baseVersion: 1, content: '{"type":"array"}', summary: 'Lista' },
    });
    await docs.call('withdrawProposal', { params: { id: p1.proposal.id } });
    const p2 = await docs.call('proposeChange', {
      params: { id: contract.id },
      body: { baseVersion: 1, content: '{"type":"string"}', summary: 'Texto' },
    });
    const reviewed = await beto.call('reviewProposal', {
      params: { id: p2.proposal.id },
      body: { decision: 'approve' },
    });
    expect(reviewed.contract.version).toBe(2);

    const report = {
      clientId: 'carla-laptop-1',
      agentId: reg.agent.id,
      files: [
        {
          path: 'web/src/features/profile/ProfilePage.tsx',
          status: 'modified' as const,
          previousPath: null,
          language: 'tsx' as const,
          symbols: [],
          imports: [],
        },
      ],
      generatedAt: Date.now(),
    };
    const radar = await docs.call('radarReport', { body: report });
    expect(radar.alerts.some((a) => a.kind === 'claim_conflict')).toBe(true);
    const verdict = await docs.call('checkEdit', {
      body: { path: 'web/src/features/profile/ProfilePage.tsx', symbols: [] },
    });
    expect(verdict.decision).toBe('warn');
    const alert = radar.alerts.find((a) => a.kind === 'claim_conflict')!;
    await carla.call('resolveAlert', { params: { id: alert.id }, body: { note: 'coordinado' } });

    expect(invalid).toEqual([]);
    const missing = (Object.keys(routes) as RouteName[]).filter((r) => !called.has(r));
    expect(missing).toEqual([]);
  });

  it('accepts radar reports over the WebSocket and acks them', async () => {
    const ws = new WebSocket(server.url.replace('http', 'ws') + '/ws');
    const frames: ServerFrame[] = [];
    ws.on('message', (d) => frames.push(ServerFrame.parse(JSON.parse(d.toString()))));
    await new Promise<void>((r) => ws.on('open', () => r()));
    ws.send(JSON.stringify({ type: 'auth', token: cast.tokens.api, replay: false }));
    ws.send(
      JSON.stringify({
        type: 'radar.report',
        ref: 'r1',
        report: { clientId: 'beto-ws-client', files: [], generatedAt: Date.now() },
      }),
    );
    ws.send(JSON.stringify({ type: 'agent.heartbeat', agentId: cast.api.id }));
    ws.send(JSON.stringify({ type: 'nope' }));
    const until = Date.now() + 5000;
    while (!frames.some((f) => f.type === 'radar.ack') || !frames.some((f) => f.type === 'error')) {
      if (Date.now() > until) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(frames[0]!.type).toBe('ready');
    // replay: false sends no history.
    expect(
      frames
        .filter((f) => f.type === 'event')
        .every((f) => f.type === 'event' && f.event.type === 'radar.updated'),
    ).toBe(true);
    ws.close();
  });
});
