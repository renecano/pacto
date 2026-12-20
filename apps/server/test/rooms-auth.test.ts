import { createClient } from '@libsql/client';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiError, setupTeam, startTestServer, type Team, type TestServer } from './helpers.js';

let s: TestServer;
let t: Team;
beforeAll(async () => {
  s = await startTestServer();
  t = await setupTeam(s);
});
afterAll(() => s.stop());

describe('rooms', () => {
  it('creates a room with an owner and lets others join with the invite code', async () => {
    const me = await t.ana.call('me');
    expect(me.member).toMatchObject({ name: 'Ana', role: 'owner' });
    expect(me.agent).toBeNull();
    const beto = await t.beto.call('me');
    expect(beto.member).toMatchObject({ name: 'Beto', role: 'member' });
    expect(beto.room.id).toBe(me.room.id);
  });

  it('accepts invite codes regardless of case and separators', async () => {
    const loose = t.inviteCode.toLowerCase().replace(/-/g, ' ');
    const r = await s.client().call('joinRoom', { body: { inviteCode: loose, name: 'Caro' } });
    expect(r.room.id).toBe(t.roomId);
  });

  it('rejects unknown invite codes', async () => {
    const e = await apiError(
      s.client().call('joinRoom', { body: { inviteCode: 'AAAA-BBBB-CCCC', name: 'X' } }),
    );
    expect(e.status).toBe(404);
  });

  it('shows the invite code only to the owner', async () => {
    expect((await t.ana.call('getInvite')).inviteCode).toBe(t.inviteCode);
    expect((await apiError(t.beto.call('getInvite'))).status).toBe(403);
  });

  it('stores only token hashes, never the tokens', async () => {
    const db = createClient({ url: pathToFileURL(join(s.dir, 'test.db')).href });
    const dump = JSON.stringify([
      (await db.execute('select * from members')).rows,
      (await db.execute('select * from agents')).rows,
      (await db.execute('select * from events')).rows,
    ]);
    db.close();
    for (const token of Object.values(t.tokens)) expect(dump).not.toContain(token);
  });

  it('reports health and protocol version', async () => {
    const h = await s.client().call('health');
    expect(h).toMatchObject({ ok: true, protocol: '1.0.0' });
  });
});

describe('auth', () => {
  it('requires a valid bearer token', async () => {
    const res = await fetch(`${s.url}/api/me`);
    expect(res.status).toBe(401);
    expect((await apiError(s.client('pm_not-a-real-token-123').call('me'))).status).toBe(401);
    expect((await apiError(s.client('xx_garbage-token-000').call('me'))).status).toBe(401);
  });

  it('identifies agents and their human', async () => {
    const me = await t.anaAgent.call('me');
    expect(me.agent).toMatchObject({ id: t.anaAgentId, label: 'Front', tool: 'claude-code' });
    expect(me.member.id).toBe(t.anaId);
  });

  it('refuses agent tokens on human-only routes', async () => {
    const e = await apiError(
      t.anaAgent.call('registerAgent', { body: { label: 'x', tool: 'other' } }),
    );
    expect(e).toMatchObject({ status: 403, code: 'human_required' });
  });

  it('isolates rooms: a token never sees another room', async () => {
    const other = await s.client().call('createRoom', { body: { name: 'Otra', ownerName: 'Zoe' } });
    const zoe = s.client(other.memberToken);
    const { task } = await t.ana.call('createTask', { body: { title: 'Secreta' } });
    const e = await apiError(
      zoe.call('updateTask', { params: { id: task.id }, body: { title: 'hack' } }),
    );
    expect(e.status).toBe(404);
    const state = await zoe.call('state');
    expect(state.tasks).toEqual([]);
    expect(state.members.map((m) => m.name)).toEqual(['Zoe']);
  });

  it('validates bodies against the protocol', async () => {
    const res = await fetch(`${s.url}/api/tasks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.tokens.ana}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('bad_request');
    const notJson = await fetch(`${s.url}/api/tasks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.tokens.ana}`, 'content-type': 'application/json' },
      body: '{nope',
    });
    expect(notJson.status).toBe(400);
  });

  it('answers unknown API routes with a JSON 404', async () => {
    const res = await fetch(`${s.url}/api/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'not_found' } });
  });
});

describe('rate limiting', () => {
  it('limits unauthenticated room creation per IP', async () => {
    const limited = await startTestServer({ publicRateLimit: 3 });
    try {
      const anon = limited.client();
      for (let i = 0; i < 3; i++) {
        await anon.call('createRoom', { body: { name: `r${i}`, ownerName: 'A' } });
      }
      const e = await apiError(anon.call('createRoom', { body: { name: 'r4', ownerName: 'A' } }));
      expect(e).toMatchObject({ status: 429, code: 'rate_limited' });
    } finally {
      await limited.stop();
    }
  });
});
