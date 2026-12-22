import { createClient } from '@libsql/client';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyEvent,
  type Alert,
  type FileChange,
  type PactoEvent,
  type RadarReport,
  type RoomSnapshot,
} from '@pacto/protocol';
import { contractsRadarModule } from '../src/modules/contracts-radar.js';
import { sweep } from '../src/services/presence.js';
import {
  apiError,
  setupTeam,
  startTestServer,
  WsClient,
  type Team,
  type TestServer,
} from './helpers.js';
import { diff, prospective } from './radar-fixtures.js';

let s: TestServer;
let t: Team;
beforeEach(async () => {
  s = await startTestServer({ modules: [contractsRadarModule] });
  t = await setupTeam(s);
});
afterEach(() => s.stop());

const USERS = `
export interface User { id: string; name: string }
export async function getUser(id: string): Promise<User> {
  return db.find(id);
}
export function listUsers(): User[] {
  return db.all();
}
`;
const edit = (from: string, to: string) => USERS.replace(from, to);

let generated = 1_000;
function report(clientId: string, files: FileChange[], o: Partial<RadarReport> = {}): RadarReport {
  generated += 1;
  return { clientId, files, generatedAt: generated, branch: 'main', baseCommit: 'abc1234', ...o };
}

async function events(): Promise<PactoEvent[]> {
  return (await t.ana.call('events', { query: { limit: 500 } })).events;
}
const ofType = (evs: PactoEvent[], type: PactoEvent['type']) => evs.filter((e) => e.type === type);
async function openAlerts(): Promise<Alert[]> {
  return (await t.ana.call('state')).alerts;
}

async function authed(token: string): Promise<WsClient> {
  const ws = await WsClient.connect(s.url);
  ws.send({ type: 'auth', token, lastSeq: 0 });
  await ws.waitFor(() => ws.frames.find((f) => f.type === 'ready'));
  return ws;
}

describe('radar end to end', () => {
  it('two clients collide, alerts stream over WebSocket, and a fix resolves them', async () => {
    const dashboard = await authed(t.tokens.ana);
    const daemon = await authed(t.tokens.anaAgent);

    const anaChange = await diff('src/users.ts', USERS, edit('db.find(id)', 'db.findById(id)'));
    daemon.send({ type: 'radar.report', ref: 'r1', report: report('ana-laptop-1', [anaChange]) });
    const ack1 = await daemon.waitFor(() =>
      daemon.frames.find((f) => f.type === 'radar.ack' && f.ref === 'r1'),
    );
    expect(ack1.type === 'radar.ack' && ack1.alerts).toEqual([]);

    const betoChange = await diff('src/users.ts', USERS, edit('db.find(id)', 'cache.find(id)'));
    const res = await t.betoAgent.call('radarReport', {
      body: report('beto-laptop-1', [betoChange]),
    });
    expect(res.workingSet).toMatchObject({
      memberId: t.betoId,
      agentId: t.betoAgentId,
      clientId: 'beto-laptop-1',
    });
    expect(res.alerts.map((a) => [a.kind, a.severity, a.symbols])).toEqual([
      ['symbol_collision', 'critical', ['getUser']],
    ]);
    const alert = res.alerts[0]!;
    expect(alert.memberIds.sort()).toEqual([t.anaId, t.betoId].sort());
    expect(alert.agentIds.sort()).toEqual([t.anaAgentId, t.betoAgentId].sort());

    const raised = await dashboard.waitFor(() =>
      dashboard.events.find((e) => e.type === 'alert.raised'),
    );
    expect(raised.actor).toEqual({ kind: 'system' });
    expect(raised.type === 'alert.raised' && raised.data.alert.id).toBe(alert.id);

    // Beto moves his change to another function: the collision is gone.
    const betoFix = await diff('src/users.ts', USERS, edit('db.all()', 'db.all().slice()'));
    const fixed = await t.betoAgent.call('radarReport', {
      body: report('beto-laptop-1', [betoFix]),
    });
    expect(fixed.alerts).toEqual([]);
    const resolved = await dashboard.waitFor(() =>
      dashboard.events.find((e) => e.type === 'alert.resolved'),
    );
    expect(resolved.type === 'alert.resolved' && resolved.data.alert).toMatchObject({
      id: alert.id,
      status: 'resolved',
      resolvedBy: 'auto',
    });
    expect(await openAlerts()).toEqual([]);
    dashboard.close();
    daemon.close();
  });

  it('reports over WebSocket fail with an error frame carrying the ref', async () => {
    const daemon = await authed(t.tokens.anaAgent);
    daemon.send({
      type: 'radar.report',
      ref: 'bad',
      report: report('ana-laptop-1', [], { agentId: t.betoAgentId }),
    });
    const err = await daemon.waitFor(() => daemon.frames.find((f) => f.type === 'error'));
    expect(err).toMatchObject({ type: 'error', code: 'forbidden', ref: 'bad' });
    daemon.close();
  });
});

describe('radar reports', () => {
  it('emits radar.updated only when the working set changes', async () => {
    const change = await diff('src/users.ts', USERS, edit('db.find(id)', 'db.findById(id)'));
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [change]) });
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [change]) });
    // Same content listed in another order is the same working set.
    const reordered = { ...change, symbols: [...change.symbols].reverse() };
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [reordered]) });
    expect(ofType(await events(), 'radar.updated')).toHaveLength(1);

    const other = await diff('src/users.ts', USERS, edit('db.all()', 'db.all().slice()'));
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [other]) });
    expect(ofType(await events(), 'radar.updated')).toHaveLength(2);

    const cleared = await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', []) });
    expect(cleared.workingSet.files).toEqual([]);
    const updates = ofType(await events(), 'radar.updated');
    expect(updates).toHaveLength(3);
    expect((await t.ana.call('state')).workingSets).toEqual([]);
  });

  it('ignores an older snapshot arriving late', async () => {
    const a = await diff('src/users.ts', USERS, edit('db.find(id)', 'db.findById(id)'));
    const b = await diff('src/users.ts', USERS, edit('db.all()', 'db.all().slice()'));
    await t.anaAgent.call('radarReport', {
      body: report('ana-laptop-1', [a], { generatedAt: 5_000 }),
    });
    const late = await t.anaAgent.call('radarReport', {
      body: report('ana-laptop-1', [b], { generatedAt: 4_000 }),
    });
    expect(late.workingSet.files[0]!.symbols.map((x) => x.name)).toEqual(['getUser']);
    expect(ofType(await events(), 'radar.updated')).toHaveLength(1);
  });

  it('protects working copies: clientIds and agents belong to their member', async () => {
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', []) });
    const change = await diff('src/users.ts', USERS, edit('db.find(id)', 'x(id)'));
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [change]) });
    const stolen = await apiError(
      t.betoAgent.call('radarReport', { body: report('ana-laptop-1', []) }),
    );
    expect(stolen.status).toBe(403);
    const foreignAgent = await apiError(
      t.ana.call('radarReport', { body: report('ana-desk-01', [], { agentId: t.betoAgentId }) }),
    );
    expect(foreignAgent.status).toBe(403);
    const dup = await apiError(
      t.ana.call('radarReport', { body: report('ana-desk-01', [change, change]) }),
    );
    expect(dup.status).toBe(400);
    // A member token may report for one of its own agents.
    const own = await t.ana.call('radarReport', {
      body: report('ana-desk-01', [change], { agentId: t.anaAgentId }),
    });
    expect(own.workingSet.agentId).toBe(t.anaAgentId);
  });

  it('returns only the alerts that involve the reporting member', async () => {
    const joined = await s
      .client()
      .call('joinRoom', { body: { inviteCode: t.inviteCode, name: 'Carla' } });
    const carla = s.client(joined.memberToken);
    const a = await diff('src/users.ts', USERS, edit('db.find(id)', 'a(id)'));
    const b = await diff('src/users.ts', USERS, edit('db.find(id)', 'b(id)'));
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [a]) });
    await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [b]) });
    const other = await diff('src/other.ts', null, 'export const z = 1;\n');
    const res = await carla.call('radarReport', { body: report('carla-laptop', [other]) });
    expect(res.alerts).toEqual([]);
    expect(await openAlerts()).toHaveLength(1);
  });
});

describe('alert lifecycle', () => {
  async function collide() {
    const a = await diff('src/users.ts', USERS, edit('db.find(id)', 'a(id)'));
    const b = await diff('src/users.ts', USERS, edit('db.find(id)', 'b(id)'));
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [a]) });
    return (await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [b]) }))
      .alerts[0]!;
  }

  it('a human dismissal holds while the situation persists, and lapses once it is gone', async () => {
    const alert = await collide();
    const joined = await s
      .client()
      .call('joinRoom', { body: { inviteCode: t.inviteCode, name: 'Carla' } });
    const carla = s.client(joined.memberToken);
    expect(
      (await apiError(carla.call('resolveAlert', { params: { id: alert.id }, body: {} }))).status,
    ).toBe(403);
    expect(
      (await apiError(t.betoAgent.call('resolveAlert', { params: { id: alert.id }, body: {} })))
        .code,
    ).toBe('human_required');

    const res = await t.beto.call('resolveAlert', {
      params: { id: alert.id },
      body: { note: 'Ya lo hablamos: Ana sigue con getUser' },
    });
    expect(res.alert).toMatchObject({ status: 'resolved', resolvedBy: t.betoId });
    expect(
      (await apiError(t.beto.call('resolveAlert', { params: { id: alert.id }, body: {} }))).status,
    ).toBe(409);
    const note = (await t.anaAgent.call('inbox', { query: {} })).messages.at(-1);
    expect(note).toMatchObject({
      from: { kind: 'member', memberId: t.betoId },
      to: { kind: 'broadcast' },
    });
    expect(note?.body).toContain('Ya lo hablamos');

    // Still colliding: new reports do not raise it again.
    const again = await diff('src/users.ts', USERS, edit('db.find(id)', 'b(id)'));
    const still = await t.betoAgent.call('radarReport', {
      body: report('beto-laptop-1', [again], { branch: 'feature' }),
    });
    expect(still.alerts).toEqual([]);
    expect(ofType(await events(), 'alert.raised')).toHaveLength(1);

    // Beto commits (clean working copy), then later collides the same way: it alerts again.
    await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', []) });
    const back = await collide();
    expect(back.id).not.toBe(alert.id);
    expect(back.fingerprint).toBe(alert.fingerprint);
  });

  it('the room owner may dismiss an alert that does not involve them', async () => {
    const joined = await s
      .client()
      .call('joinRoom', { body: { inviteCode: t.inviteCode, name: 'Carla' } });
    const carla = s.client(joined.memberToken);
    const carlaAgent = s.client(
      (await carla.call('registerAgent', { body: { label: 'C', tool: 'cursor' } })).agentToken,
    );
    const a = await diff('src/users.ts', USERS, edit('db.find(id)', 'a(id)'));
    const b = await diff('src/users.ts', USERS, edit('db.find(id)', 'b(id)'));
    await carlaAgent.call('radarReport', { body: report('carla-laptop', [a]) });
    const [alert] = (await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [b]) }))
      .alerts;
    expect(alert!.memberIds).not.toContain(t.anaId);
    expect(
      (await t.ana.call('resolveAlert', { params: { id: alert!.id }, body: {} })).alert.resolvedBy,
    ).toBe(t.anaId);
  });
});

describe('alerts follow tasks, claims and contracts without a radar report', () => {
  it('task_dependency is raised when work starts and resolved when the dependency is done', async () => {
    const back = (
      await t.betoAgent.call('createTask', {
        body: { title: 'API de usuarios', assignToSelf: true },
      })
    ).task;
    const front = (
      await t.anaAgent.call('createTask', {
        body: { title: 'Pantalla de usuarios', dependsOn: [back.id] },
      })
    ).task;
    expect(await openAlerts()).toEqual([]);
    await t.anaAgent.call('claimTask', { params: { id: front.id } });
    const [a] = await openAlerts();
    expect(a).toMatchObject({ kind: 'task_dependency', severity: 'info', taskId: front.id });
    expect(a!.memberIds.sort()).toEqual([t.anaId, t.betoId].sort());

    await t.betoAgent.call('updateTask', {
      params: { id: back.id },
      body: { status: 'in_progress' },
    });
    expect((await openAlerts())[0]!.id).toBe(a!.id);
    await t.betoAgent.call('updateTask', { params: { id: back.id }, body: { status: 'done' } });
    expect(await openAlerts()).toEqual([]);
    const resolved = ofType(await events(), 'alert.resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.actor).toEqual({ kind: 'system' });
  });

  it('claim_conflict appears when a claim lands on someone’s changes and goes when it expires', async () => {
    const change = await diff('src/api/users.ts', USERS, edit('db.find(id)', 'x(id)'));
    await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [change]) });
    const { claim } = await t.anaAgent.call('createClaim', {
      body: { kind: 'path', pattern: 'src/api/**', ttlMinutes: 10 },
    });
    const [a] = await openAlerts();
    expect(a).toMatchObject({ kind: 'claim_conflict', claimId: claim.id, severity: 'warning' });
    expect(a!.agentIds.sort()).toEqual([t.anaAgentId, t.betoAgentId].sort());

    s.now.value += 11 * 60_000;
    await sweep(s.core);
    expect(await openAlerts()).toEqual([]);
  });

  it('contract_violation tracks contract versions: approving the new shape clears it', async () => {
    const V1 = 'export interface User { id: string; name: string }\n';
    const V2 = 'export interface User { id: string; fullName: string }\n';
    const change = await diff('src/types.ts', V1, V2);
    await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [change]) });

    const { contract } = await t.ana.call('createContract', {
      body: {
        name: 'users-api',
        kind: 'typescript',
        content: V1,
        consumers: [{ memberId: t.betoId, agentId: null }],
      },
    });
    const [violation] = await openAlerts();
    expect(violation).toMatchObject({
      kind: 'contract_violation',
      contractId: contract.id,
      symbols: ['User'],
    });

    const { proposal } = await t.betoAgent.call('proposeChange', {
      params: { id: contract.id },
      body: { baseVersion: 1, content: V2, summary: 'fullName' },
    });
    expect(await openAlerts()).toHaveLength(1);
    await t.ana.call('reviewProposal', {
      params: { id: proposal.id },
      body: { decision: 'approve' },
    });
    expect(await openAlerts()).toEqual([]);
  });
});

describe('checkEdit over HTTP', () => {
  it('denies contract violations and warns on claims, without storing anything', async () => {
    const V1 = 'export interface User { id: string; name: string }\n';
    await t.ana.call('createContract', {
      body: { name: 'users-api', kind: 'typescript', content: V1 },
    });
    await t.anaAgent.call('createClaim', { body: { kind: 'path', pattern: 'src/api/**' } });
    const before = (await events()).length;

    const bad = await prospective('src/types.ts', V1, 'export interface User { id: number }\n');
    const denied = await t.betoAgent.call('checkEdit', { body: bad });
    expect(denied.decision).toBe('deny');

    const fine = await prospective('src/api/x.ts', null, 'export const ok = 1;\n');
    const warned = await t.betoAgent.call('checkEdit', { body: fine });
    expect(warned.decision).toBe('warn');
    expect(warned.reasons[0]!.kind).toBe('claim');

    const mine = await t.anaAgent.call('checkEdit', { body: fine });
    expect(mine).toEqual({ decision: 'allow', reasons: [] });
    expect((await events()).length).toBe(before);
  });
});

describe('privacy and consistency', () => {
  it('stores no source text: only names, kinds, hashes and imports leave the laptop', async () => {
    const SECRET = 'sk_live_51Hx9SECRETTOKENvalue';
    const before = `const KEY = '${SECRET}';\nexport function pay(amount: number) {\n  return charge(KEY, amount);\n}\n`;
    const after = before.replace('charge(KEY, amount)', 'chargeTwice(KEY, amount * 2)');
    const change = await diff('src/pay.ts', before, after);
    const other = await diff('src/pay.ts', before, before.replace('charge(KEY', 'refund(KEY'));
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [change]) });
    await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [other]) });
    expect(await openAlerts()).toHaveLength(1);

    const db = createClient({ url: pathToFileURL(join(s.dir, 'test.db')).href });
    try {
      const tables = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'");
      let dump = '';
      for (const row of tables.rows) {
        const rows = await db.execute(`SELECT * FROM "${String(row.name)}"`);
        dump += JSON.stringify(rows.rows);
      }
      expect(dump).toContain('src/pay.ts');
      for (const fragment of [SECRET, 'chargeTwice', 'amount * 2', 'refund(', 'return charge']) {
        expect(dump).not.toContain(fragment);
      }
    } finally {
      db.close();
    }
  });

  it('folding the event log reproduces GET /api/state, alerts and working sets included', async () => {
    const V1 = 'export interface User { id: string; name: string }\n';
    const { contract } = await t.ana.call('createContract', {
      body: {
        name: 'users-api',
        kind: 'typescript',
        content: V1,
        consumers: [{ memberId: t.betoId, agentId: null }],
      },
    });
    const a = await diff('src/users.ts', USERS, edit('db.find(id)', 'a(id)'));
    const b = await diff('src/users.ts', USERS, edit('db.find(id)', 'b(id)'));
    const c = await diff('src/types.ts', V1, 'export interface User { id: number }\n');
    await t.anaAgent.call('radarReport', { body: report('ana-laptop-1', [a]) });
    await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [b, c]) });
    const { proposal } = await t.anaAgent.call('proposeChange', {
      params: { id: contract.id },
      body: { baseVersion: 1, content: 'export interface User { id: string }\n', summary: 'x' },
    });
    await t.beto.call('reviewProposal', {
      params: { id: proposal.id },
      body: { decision: 'approve' },
    });
    const [first] = await openAlerts();
    await t.ana.call('resolveAlert', { params: { id: first!.id }, body: {} });
    await t.betoAgent.call('radarReport', { body: report('beto-laptop-1', [c]) });

    const state = await t.ana.call('state');
    let folded: RoomSnapshot = {
      room: state.room,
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
    for (const e of await events()) {
      const r = applyEvent(folded, e);
      expect(r.status).toBe('applied');
      folded = r.state;
    }
    const byId = <T extends { id: string }>(xs: T[]) =>
      [...xs].sort((x, y) => (x.id < y.id ? -1 : 1));
    expect(byId(folded.contracts)).toEqual(byId(state.contracts));
    expect(byId(folded.proposals)).toEqual(byId(state.proposals));
    expect(byId(folded.alerts)).toEqual(byId(state.alerts));
    const byClient = (xs: RoomSnapshot['workingSets']) =>
      [...xs].sort((x, y) => (x.clientId < y.clientId ? -1 : 1));
    expect(byClient(folded.workingSets)).toEqual(byClient(state.workingSets));
    expect(state.alerts.length).toBeGreaterThan(0);
    expect(folded.headSeq).toBe(state.headSeq);
  });
});
