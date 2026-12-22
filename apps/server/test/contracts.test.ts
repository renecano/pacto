import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PactoClient } from '@pacto/protocol';
import { contractsRadarModule } from '../src/modules/contracts-radar.js';
import { apiError, setupTeam, startTestServer, type Team, type TestServer } from './helpers.js';
import { declarationsOf } from './radar-fixtures.js';

let s: TestServer;
let t: Team;
let carla: PactoClient;
let carlaId: string;

beforeEach(async () => {
  s = await startTestServer({ modules: [contractsRadarModule] });
  t = await setupTeam(s);
  const joined = await s
    .client()
    .call('joinRoom', { body: { inviteCode: t.inviteCode, name: 'Carla' } });
  carla = s.client(joined.memberToken);
  carlaId = joined.member.id;
});
afterEach(() => s.stop());

const V1 = 'export interface User { id: string; name: string }\n';
const V2 = 'export interface User { id: string; name: string; email: string }\n';
const V3 = 'export interface User { id: string; fullName: string }\n';

async function createUsers(
  client: PactoClient = t.ana,
  consumers: { memberId: string; agentId: string | null }[] = [],
) {
  return (
    await client.call('createContract', {
      body: { name: 'users-api', kind: 'typescript', content: V1, consumers },
    })
  ).contract;
}

async function events() {
  return (await t.ana.call('events', { query: { limit: 500 } })).events;
}

describe('createContract', () => {
  it('parses typescript with the radar and stores version 1', async () => {
    const res = await t.anaAgent.call('createContract', {
      body: {
        name: 'users-api',
        kind: 'typescript',
        description: 'Forma de los usuarios',
        content: `${V1}export async function getUser(id: string): Promise<User>;\n`,
        consumers: [{ memberId: t.betoId, agentId: t.betoAgentId }],
        bindings: { paths: ['src/api/**', 'src/api/**'], symbols: ['User'] },
      },
    });
    const c = res.contract;
    expect(c).toMatchObject({
      name: 'users-api',
      kind: 'typescript',
      version: 1,
      ownerMemberId: t.anaId,
      ownerAgentId: t.anaAgentId,
      consumers: [{ memberId: t.betoId, agentId: t.betoAgentId }],
      bindings: { paths: ['src/api/**'], symbols: ['User'] },
    });
    // The very hashes the daemon computes for the same declarations.
    expect(c.declarations).toEqual(
      await declarationsOf(`${V1}export async function getUser(id: string): Promise<User>;\n`),
    );
    expect(c.declarations.find((d) => d.name === 'User')).toEqual({
      name: 'User',
      kind: 'interface',
      signatureHash: '144a5da1cae2eae48a91e7f4',
    });

    const detail = await t.beto.call('getContract', { params: { id: c.id } });
    expect(detail.versions).toEqual([
      {
        contractId: c.id,
        version: 1,
        content: c.content,
        bindings: c.bindings,
        author: { kind: 'agent', agentId: t.anaAgentId, memberId: t.anaId },
        proposalId: null,
        createdAt: c.createdAt,
      },
    ]);
    expect(detail.proposals).toEqual([]);
    expect((await events()).filter((e) => e.type === 'contract.created')).toHaveLength(1);
  });

  it('rejects typescript with syntax errors or without declarations', async () => {
    for (const content of ['export interface User { id: string', '// only a comment\n']) {
      const e = await apiError(
        t.ana.call('createContract', { body: { name: 'bad', kind: 'typescript', content } }),
      );
      expect(e.status).toBe(400);
      expect(e.code).toBe('bad_request');
    }
  });

  it('accepts openapi, json-schema and event contracts as JSON or YAML', async () => {
    const ok = [
      ['openapi', JSON.stringify({ openapi: '3.1.0', info: { title: 'x' }, paths: {} })],
      ['openapi', 'paths:\n  /users:\n    get:\n      responses: {}\n'],
      ['json-schema', 'type: object\nproperties:\n  id: { type: string }\n'],
      ['event', '{"name": "user.created", "payload": {"id": "string"}}'],
    ] as const;
    for (const [i, [kind, content]] of ok.entries()) {
      const c = (await t.ana.call('createContract', { body: { name: `c${i}`, kind, content } }))
        .contract;
      expect(c.declarations).toEqual([]);
    }
    const bad = [
      ['openapi', '{"info": {"title": "x"}}'],
      ['openapi', '[1, 2]'],
      ['json-schema', 'just a sentence'],
      ['json-schema', '[]'],
      ['event', 'key: [unclosed'],
    ] as const;
    for (const [kind, content] of bad) {
      const e = await apiError(
        t.ana.call('createContract', { body: { name: 'bad', kind, content } }),
      );
      expect(e.status).toBe(400);
    }
  });

  it('enforces unique names per room', async () => {
    await createUsers();
    const e = await apiError(createUsers(t.beto));
    expect(e.status).toBe(409);
    expect(e.code).toBe('conflict');
  });

  it('validates consumers and bindings', async () => {
    const unknown = await apiError(createUsers(t.ana, [{ memberId: 'mem_nobody', agentId: null }]));
    expect(unknown.status).toBe(400);
    const wrongAgent = await apiError(
      createUsers(t.ana, [{ memberId: t.betoId, agentId: t.anaAgentId }]),
    );
    expect(wrongAgent.status).toBe(400);
    const badPath = await apiError(
      t.ana.call('createContract', {
        body: {
          name: 'p',
          kind: 'typescript',
          content: V1,
          bindings: { paths: ['../x'], symbols: [] },
        },
      }),
    );
    expect(badPath.status).toBe(400);
    const deduped = await createUsers(t.ana, [
      { memberId: t.betoId, agentId: null },
      { memberId: t.betoId, agentId: null },
    ]);
    expect(deduped.consumers).toEqual([{ memberId: t.betoId, agentId: null }]);
  });

  it('404s on unknown contracts', async () => {
    expect(
      (await apiError(t.ana.call('getContract', { params: { id: 'ctr_nothere' } }))).status,
    ).toBe(404);
  });
});

describe('updateConsumers', () => {
  it('lets the owner set the list without moving the content version', async () => {
    const c = await createUsers();
    const res = await t.ana.call('updateConsumers', {
      params: { id: c.id },
      body: {
        consumers: [
          { memberId: t.betoId, agentId: t.betoAgentId },
          { memberId: carlaId, agentId: null },
        ],
      },
    });
    expect(res.contract.version).toBe(1);
    expect(res.contract.consumers).toHaveLength(2);
    const ev = (await events()).filter((e) => e.type === 'contract.versioned');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toMatchObject({
      previousVersion: 1,
      proposalId: null,
      contract: { version: 1 },
    });
  });

  it('lets a member add or remove only themselves', async () => {
    const c = await createUsers();
    const me = { memberId: t.betoId, agentId: null };
    const added = await t.beto.call('updateConsumers', {
      params: { id: c.id },
      body: { consumers: [me] },
    });
    expect(added.contract.consumers).toEqual([me]);
    const other = await apiError(
      t.beto.call('updateConsumers', {
        params: { id: c.id },
        body: { consumers: [me, { memberId: carlaId, agentId: null }] },
      }),
    );
    expect(other.status).toBe(403);
    const removed = await t.beto.call('updateConsumers', {
      params: { id: c.id },
      body: { consumers: [] },
    });
    expect(removed.contract.consumers).toEqual([]);
  });

  it('is human-only and silent when nothing changes', async () => {
    const c = await createUsers();
    const e = await apiError(
      t.anaAgent.call('updateConsumers', { params: { id: c.id }, body: { consumers: [] } }),
    );
    expect(e.code).toBe('human_required');
    const before = (await events()).length;
    await t.ana.call('updateConsumers', { params: { id: c.id }, body: { consumers: [] } });
    expect((await events()).length).toBe(before);
  });
});

describe('proposals: the approval rule', () => {
  const propose = (client: PactoClient, id: string, content = V2, baseVersion = 1) =>
    client.call('proposeChange', {
      params: { id },
      body: { baseVersion, content, summary: 'Agrego email al usuario' },
    });
  const review = (
    client: PactoClient,
    id: string,
    decision: 'approve' | 'reject',
    comment?: string,
  ) => client.call('reviewProposal', { params: { id }, body: { decision, comment } });

  it('needs every consumer’s human, never the proposer’s', async () => {
    const c = await createUsers(t.ana, [
      { memberId: t.betoId, agentId: t.betoAgentId },
      { memberId: carlaId, agentId: null },
    ]);
    const byOwner = (await propose(t.anaAgent, c.id)).proposal;
    expect(byOwner.requiredApprovers.sort()).toEqual([t.betoId, carlaId].sort());
    await t.anaAgent.call('withdrawProposal', { params: { id: byOwner.id } });

    const byConsumer = (await propose(t.betoAgent, c.id)).proposal;
    expect(byConsumer.requiredApprovers.sort()).toEqual([t.anaId, carlaId].sort());
    expect(byConsumer.proposedBy).toEqual({
      kind: 'agent',
      agentId: t.betoAgentId,
      memberId: t.betoId,
    });
  });

  it('agents can never approve, the proposer’s human cannot approve, outsiders cannot approve', async () => {
    const c = await createUsers(t.ana, [{ memberId: t.betoId, agentId: null }]);
    const p = (await propose(t.betoAgent, c.id)).proposal;
    expect(p.requiredApprovers).toEqual([t.anaId]);

    const agent = await apiError(review(t.anaAgent, p.id, 'approve'));
    expect(agent.code).toBe('human_required');
    const own = await apiError(review(t.beto, p.id, 'approve'));
    expect(own.status).toBe(403);
    const outsider = await apiError(review(carla, p.id, 'approve'));
    expect(outsider.status).toBe(403);
    expect(outsider.message).toContain('not required');

    const after = await t.ana.call('getContract', { params: { id: c.id } });
    expect(after.proposals[0]!.status).toBe('pending');
    expect(after.contract.version).toBe(1);
  });

  it('applies only when all required humans approve, then versions and notifies everyone', async () => {
    const c = await createUsers(t.ana, [
      { memberId: t.betoId, agentId: null },
      { memberId: carlaId, agentId: null },
    ]);
    const p = (await propose(t.anaAgent, c.id)).proposal;

    const first = await review(t.beto, p.id, 'approve', 'ok');
    expect(first.proposal.status).toBe('pending');
    expect(first.contract.version).toBe(1);
    const dup = await apiError(review(t.beto, p.id, 'approve'));
    expect(dup.status).toBe(409);

    const done = await review(carla, p.id, 'approve');
    expect(done.proposal.status).toBe('approved');
    expect(done.proposal.resolvedAt).not.toBeNull();
    expect(done.contract).toMatchObject({ version: 2, content: V2 });
    expect(done.contract.declarations).toEqual(await declarationsOf(V2));

    const detail = await t.beto.call('getContract', { params: { id: c.id } });
    expect(detail.versions.map((v) => [v.version, v.proposalId, v.content])).toEqual([
      [1, null, V1],
      [2, p.id, V2],
    ]);
    expect(detail.versions[1]!.author).toEqual({
      kind: 'agent',
      agentId: t.anaAgentId,
      memberId: t.anaId,
    });

    const types = (await events()).map((e) => e.type);
    const tail = types.slice(types.indexOf('proposal.reviewed'));
    expect(tail).toEqual([
      'proposal.reviewed',
      'proposal.reviewed',
      'proposal.resolved',
      'contract.versioned',
      'message.sent',
    ]);

    // Every agent sees the system broadcast; it carries no proposer-written text.
    for (const agent of [t.anaAgent, t.betoAgent]) {
      const inbox = await agent.call('inbox', { query: {} });
      const note = inbox.messages.find(
        (m) => m.from.kind === 'system' && m.to.kind === 'broadcast',
      );
      expect(note?.body).toContain('El contrato users-api pasó de la versión 1 a la 2');
      expect(note?.body).toContain('aprobada por Beto y Carla');
      expect(note?.body).not.toContain('Agrego email');
    }
  });

  it('notifies each required approver directly when a proposal is made', async () => {
    const c = await createUsers(t.ana, [{ memberId: t.betoId, agentId: null }]);
    await propose(t.anaAgent, c.id);
    const inbox = await t.beto.call('inbox', { query: {} });
    expect(inbox.messages).toEqual([
      expect.objectContaining({
        from: { kind: 'system' },
        to: { kind: 'member', memberId: t.betoId },
        body: expect.stringContaining('necesita tu aprobación'),
      }),
    ]);
    expect(inbox.messages[0]!.body).not.toContain('Agrego email');
  });

  it('a single rejection rejects, and the proposer’s agent hears it from the human', async () => {
    const c = await createUsers(t.ana, [
      { memberId: t.betoId, agentId: null },
      { memberId: carlaId, agentId: null },
    ]);
    const p = (await propose(t.anaAgent, c.id)).proposal;
    await review(t.beto, p.id, 'approve');
    const res = await review(carla, p.id, 'reject', 'Rompe la app móvil');
    expect(res.proposal.status).toBe('rejected');
    expect(res.contract.version).toBe(1);
    expect((await apiError(review(t.ana, p.id, 'approve'))).status).toBe(409);
    const inbox = await t.anaAgent.call('inbox', { query: {} });
    expect(inbox.messages.at(-1)).toMatchObject({
      from: { kind: 'member', memberId: carlaId },
      to: { kind: 'agent', agentId: t.anaAgentId },
      body: 'Rechacé tu propuesta al contrato users-api (versión 1). Motivo: Rompe la app móvil',
    });
  });

  it('applies at once when nobody else depends on the contract', async () => {
    const c = await createUsers();
    const res = await propose(t.anaAgent, c.id);
    expect(res.proposal).toMatchObject({ status: 'approved', requiredApprovers: [], reviews: [] });
    expect(res.contract.version).toBe(2);
    const types = (await events()).map((e) => e.type);
    expect(types.slice(types.indexOf('proposal.created'))).toEqual([
      'proposal.created',
      'proposal.resolved',
      'contract.versioned',
      'message.sent',
    ]);
    const note = (await t.betoAgent.call('inbox', { query: {} })).messages.at(-1);
    expect(note?.body).toContain('sin consumidores que debieran aprobarla');
  });

  it('rejects stale bases and no-op proposals', async () => {
    const c = await createUsers();
    await propose(t.anaAgent, c.id);
    const stale = await apiError(propose(t.anaAgent, c.id, V3, 1));
    expect(stale.status).toBe(409);
    expect(stale.code).toBe('version_mismatch');
    expect(stale.details).toEqual({ current: 2 });
    const noop = await apiError(propose(t.anaAgent, c.id, V2, 2));
    expect(noop.status).toBe(400);
    const invalid = await apiError(propose(t.anaAgent, c.id, 'export type = ;', 2));
    expect(invalid.status).toBe(400);
  });

  it('supersedes pending proposals on the old version when one is approved', async () => {
    const c = await createUsers(t.ana, [{ memberId: t.betoId, agentId: null }]);
    const p1 = (await propose(t.anaAgent, c.id, V2)).proposal;
    const p2 = (await propose(carla, c.id, V3)).proposal;
    expect(p2.requiredApprovers.sort()).toEqual([t.anaId, t.betoId].sort());
    await review(t.beto, p1.id, 'approve');

    const detail = await t.ana.call('getContract', { params: { id: c.id } });
    expect(detail.proposals.map((p) => [p.id, p.status])).toEqual([
      [p1.id, 'approved'],
      [p2.id, 'superseded'],
    ]);
    const resolved = (await events()).filter((e) => e.type === 'proposal.resolved');
    expect(
      resolved.map((e) => (e.data as { proposal: { status: string } }).proposal.status),
    ).toEqual(['approved', 'superseded']);
    expect((await apiError(review(t.ana, p2.id, 'approve'))).status).toBe(409);
    const note = (await t.anaAgent.call('inbox', { query: {} })).messages.at(-1);
    expect(note?.body).toContain('1 propuesta(s) pendiente(s)');
  });

  it('only the proposer withdraws, and only while pending', async () => {
    const c = await createUsers(t.ana, [{ memberId: t.betoId, agentId: null }]);
    const p = (await propose(t.anaAgent, c.id)).proposal;
    expect((await apiError(t.beto.call('withdrawProposal', { params: { id: p.id } }))).status).toBe(
      403,
    );
    expect(
      (await apiError(t.betoAgent.call('withdrawProposal', { params: { id: p.id } }))).status,
    ).toBe(403);
    // The human behind the proposing agent may withdraw it.
    const res = await t.ana.call('withdrawProposal', { params: { id: p.id } });
    expect(res.proposal.status).toBe('withdrawn');
    expect(
      (await apiError(t.anaAgent.call('withdrawProposal', { params: { id: p.id } }))).status,
    ).toBe(409);
    expect((await apiError(review(t.beto, p.id, 'approve'))).status).toBe(409);
  });

  it('a member’s own agent cannot withdraw a proposal its human made directly', async () => {
    const c = await createUsers(t.ana, [{ memberId: t.betoId, agentId: null }]);
    const p = (await propose(t.ana, c.id)).proposal;
    expect(
      (await apiError(t.anaAgent.call('withdrawProposal', { params: { id: p.id } }))).status,
    ).toBe(403);
  });
});
