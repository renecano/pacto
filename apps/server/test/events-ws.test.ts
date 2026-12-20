import { createClient } from '@libsql/client';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyEvent, PactoEvent, WS_CLOSE, type RoomSnapshot } from '@pacto/protocol';
import { sweep } from '../src/services/presence.js';
import { setupTeam, startTestServer, WsClient, type Team, type TestServer } from './helpers.js';

let s: TestServer;
let t: Team;
beforeEach(async () => {
  s = await startTestServer();
  t = await setupTeam(s);
});
afterEach(() => s.stop());

async function busyRoom() {
  const a = (await t.anaAgent.call('createTask', { body: { title: 'Front', assignToSelf: true } }))
    .task;
  const b = (
    await t.betoAgent.call('createTask', {
      body: { title: 'Back', assignToSelf: true, dependsOn: [] },
    })
  ).task;
  await t.anaAgent.call('createClaim', { body: { kind: 'path', pattern: 'web/**' } });
  const c = (await t.betoAgent.call('createClaim', { body: { kind: 'path', pattern: 'api/**' } }))
    .claim;
  await t.betoAgent.call('releaseClaim', { params: { id: c.id } });
  await t.anaAgent.call('sendMessage', { body: { to: { kind: 'broadcast' }, body: 'hola' } });
  const q = (
    await t.anaAgent.call('askQuestion', {
      body: { taskId: a.id, toMemberId: t.betoId, body: '?' },
    })
  ).question;
  await t.beto.call('answerQuestion', { params: { id: q.id }, body: { answer: 'ok' } });
  const r = (
    await t.anaAgent.call('requestTaskChange', {
      body: { taskId: b.id, change: { title: 'Back v2' }, reason: 'r' },
    })
  ).request;
  await t.beto.call('decideTaskChange', { params: { id: r.id }, body: { decision: 'approve' } });
  const h = (
    await t.anaAgent.call('handoffTask', {
      params: { id: a.id },
      body: { toAgentId: t.betoAgentId, context: 'ctx' },
    })
  ).handoff;
  await t.betoAgent.call('acceptHandoff', { params: { id: h.id } });
  await t.betoAgent.call('reportEdit', {
    params: { id: t.betoAgentId },
    body: { path: 'api/users.ts', tool: 'Edit' },
  });
  await t.betoAgent.call('reportProgress', {
    params: { id: t.betoAgentId },
    body: { summary: 'API lista' },
  });
}

describe('event log', () => {
  it('records every change with gap-free seqs, all valid against the protocol', async () => {
    await busyRoom();
    const { events, headSeq } = await t.ana.call('events', { query: { limit: 500 } });
    expect(events.length).toBe(headSeq);
    events.forEach((e, i) => {
      expect(e.seq).toBe(i + 1);
      expect(PactoEvent.safeParse(e).success).toBe(true);
    });
    const types = new Set(events.map((e) => e.type));
    for (const type of [
      'room.created',
      'member.joined',
      'agent.registered',
      'agent.updated',
      'task.created',
      'task.updated',
      'claim.created',
      'claim.released',
      'message.sent',
      'question.asked',
      'question.answered',
      'task_change.requested',
      'task_change.resolved',
      'task.handoff',
      'handoff.accepted',
      'agent.edit',
      'agent.progress',
    ])
      expect(types, type).toContain(type);
  });

  it('folding the log with applyEvent rebuilds exactly the snapshot', async () => {
    await busyRoom();
    const snap = await t.ana.call('state');
    const { events } = await t.ana.call('events', { query: { limit: 500 } });
    let state: RoomSnapshot = {
      ...snap,
      members: [],
      agents: [],
      tasks: [],
      handoffs: [],
      questions: [],
      taskChangeRequests: [],
      claims: [],
      contracts: [],
      proposals: [],
      alerts: [],
      workingSets: [],
      messages: [],
      headSeq: 0,
    };
    for (const e of events) {
      const r = applyEvent(state, e);
      expect(r.status).toBe('applied');
      state = r.state;
    }
    const byId = <T extends { id: string }>(xs: T[]) =>
      [...xs].sort((a, b) => a.id.localeCompare(b.id));
    expect(state.headSeq).toBe(snap.headSeq);
    expect(byId(state.tasks)).toEqual(byId(snap.tasks));
    expect(byId(state.claims)).toEqual(byId(snap.claims));
    expect(byId(state.questions)).toEqual(byId(snap.questions));
    expect(byId(state.handoffs)).toEqual(byId(snap.handoffs));
    expect(byId(state.taskChangeRequests)).toEqual(byId(snap.taskChangeRequests));
    expect(byId(state.members)).toEqual(byId(snap.members));
    expect(state.messages).toEqual(snap.messages);
    // Agents' lastSeenAt is refreshed without events; everything else matches.
    const strip = (xs: typeof snap.agents) => byId(xs).map(({ lastSeenAt: _l, ...a }) => a);
    expect(strip(state.agents)).toEqual(strip(snap.agents));
  });

  it('is immutable at the database level', async () => {
    const db = createClient({ url: pathToFileURL(join(s.dir, 'test.db')).href });
    try {
      await expect(db.execute("update events set type = 'x'")).rejects.toThrow(/immutable/);
      await expect(db.execute('delete from events')).rejects.toThrow(/immutable/);
    } finally {
      db.close();
    }
  });

  it('keeps seqs unique and ordered under concurrent writes', async () => {
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        (i % 2 ? t.anaAgent : t.betoAgent).call('createTask', { body: { title: `t${i}` } }),
      ),
    );
    const { events } = await t.ana.call('events', { query: { limit: 500 } });
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  });

  it('pages events', async () => {
    const { events } = await t.ana.call('events', { query: { after: 2, limit: 3 } });
    expect(events.map((e) => e.seq)).toEqual([3, 4, 5]);
  });
});

describe('websocket', () => {
  it('replays history after lastSeq, then streams live events in order', async () => {
    const ws = await WsClient.connect(s.url);
    ws.send({ type: 'auth', token: t.tokens.ana, lastSeq: 2 });
    const ready = await ws.waitFor(() => ws.frames.find((f) => f.type === 'ready'));
    expect(ready).toMatchObject({ member: { id: t.anaId }, agent: null });
    const head = ready.type === 'ready' ? ready.headSeq : 0;
    await ws.waitFor(() => ws.events.length === head - 2);
    expect(ws.events[0]?.seq).toBe(3);

    await t.betoAgent.call('createTask', { body: { title: 'en vivo' } });
    const live = await ws.waitFor(() => ws.events.find((e) => e.type === 'task.created'));
    expect(live.seq).toBe(head + 1);
    ws.close();
  });

  it('never loses or duplicates events written during the replay', async () => {
    for (let i = 0; i < 30; i++) await t.ana.call('createTask', { body: { title: `pre${i}` } });
    const ws = await WsClient.connect(s.url);
    ws.send({ type: 'auth', token: t.tokens.anaAgent, lastSeq: 0 });
    const writes = Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        t.beto.call('createTask', { body: { title: `during${i}` } }),
      ),
    );
    await writes;
    const { headSeq } = await t.ana.call('events', { query: { limit: 1 } });
    await ws.waitFor(() => ws.events.length >= headSeq);
    expect(ws.events.map((e) => e.seq)).toEqual(Array.from({ length: headSeq }, (_, i) => i + 1));
    ws.close();
  });

  it('skips history when replay is false', async () => {
    const ws = await WsClient.connect(s.url);
    ws.send({ type: 'auth', token: t.tokens.ana, replay: false });
    await ws.waitFor(() => ws.frames.find((f) => f.type === 'ready'));
    await t.ana.call('createTask', { body: { title: 'x' } });
    await ws.waitFor(() => ws.events.length === 1);
    expect(ws.events[0]?.type).toBe('task.created');
    ws.close();
  });

  it('closes unauthenticated or malformed connections', async () => {
    const bad = await WsClient.connect(s.url);
    bad.send({ type: 'auth', token: 'pm_definitely-not-valid' });
    await bad.waitFor(() => bad.closeCode !== null);
    expect(bad.closeCode).toBe(WS_CLOSE.unauthorized);

    const early = await WsClient.connect(s.url);
    early.send({ type: 'ping', t: 1 });
    await early.waitFor(() => early.closeCode !== null);
    expect(early.closeCode).toBe(WS_CLOSE.unauthorized);

    const junk = await WsClient.connect(s.url);
    junk.ws.send('not json');
    await junk.waitFor(() => junk.closeCode !== null);
    expect(junk.closeCode).toBe(WS_CLOSE.badMessage);
  });

  it('answers pings and refuses radar reports when the radar is not enabled', async () => {
    const ws = await WsClient.connect(s.url);
    ws.send({ type: 'auth', token: t.tokens.anaAgent, replay: false });
    await ws.waitFor(() => ws.frames.find((f) => f.type === 'ready'));
    ws.send({ type: 'ping', t: 42 });
    expect(await ws.waitFor(() => ws.frames.find((f) => f.type === 'pong'))).toEqual({
      type: 'pong',
      t: 42,
    });
    ws.send({
      type: 'radar.report',
      ref: 'r1',
      report: { clientId: 'client-123456', files: [], generatedAt: 1 },
    });
    const err = await ws.waitFor(() => ws.frames.find((f) => f.type === 'error'));
    expect(err).toMatchObject({ code: 'unsupported', ref: 'r1' });
    ws.close();
  });

  it('rejects upgrades on other paths', async () => {
    const WebSocket = (await import('ws')).default;
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}/nope`);
    const err = await new Promise<Error>((resolve) => ws.once('error', resolve));
    expect(err.message).toMatch(/404/);
  });

  it('drops idle connections', async () => {
    const quick = await startTestServer({ wsIdleTimeoutMs: 50 });
    try {
      const team = await setupTeam(quick);
      // Sweep runs every 15s by default; force one with a tiny idle window instead.
      const ws = await WsClient.connect(quick.url);
      ws.send({ type: 'auth', token: team.tokens.ana, replay: false });
      await ws.waitFor(() => ws.frames.find((f) => f.type === 'ready'));
      await new Promise((r) => setTimeout(r, 80));
      (quick.hub as unknown as { closeIdle(): void }).closeIdle();
      await ws.waitFor(() => ws.closeCode !== null);
      expect(ws.closeCode).toBe(WS_CLOSE.idle);
    } finally {
      await quick.stop();
    }
  });
});

describe('presence', () => {
  it('agents fade to idle and offline, and come back when they act', async () => {
    s.now.value += 6 * 60_000;
    expect((await sweep(s.core)).agents).toBe(2);
    let agents = (await t.ana.call('state')).agents;
    expect(agents.map((a) => a.status)).toEqual(['idle', 'idle']);

    s.now.value += 30 * 60_000;
    await sweep(s.core);
    agents = (await t.ana.call('state')).agents;
    expect(agents.map((a) => a.status)).toEqual(['offline', 'offline']);

    await t.anaAgent.call('me');
    agents = (await t.ana.call('state')).agents;
    expect(agents.find((a) => a.id === t.anaAgentId)?.status).toBe('active');
    expect(agents.find((a) => a.id === t.betoAgentId)?.status).toBe('offline');
    expect(await sweep(s.core)).toEqual({ agents: 0, claims: 0 });
  });

  it('a websocket heartbeat keeps an agent active', async () => {
    const ws = await WsClient.connect(s.url);
    ws.send({ type: 'auth', token: t.tokens.betoAgent, replay: false });
    await ws.waitFor(() => ws.frames.find((f) => f.type === 'ready'));
    s.now.value += 4 * 60_000;
    ws.send({ type: 'agent.heartbeat', agentId: t.betoAgentId });
    ws.send({ type: 'ping', t: 1 });
    await ws.waitFor(() => ws.frames.find((f) => f.type === 'pong'));
    s.now.value += 2 * 60_000;
    await sweep(s.core);
    const agents = (await t.ana.call('state')).agents;
    expect(agents.find((a) => a.id === t.betoAgentId)?.status).toBe('active');
    expect(agents.find((a) => a.id === t.anaAgentId)?.status).toBe('idle');
    ws.close();
  });
});
