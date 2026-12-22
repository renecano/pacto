import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GRAMMAR_FILES } from '@pacto/radar';
import type { PactoEvent, Proposal } from '@pacto/protocol';
import { GRAMMAR_SOURCES } from '../tsup.config.js';
import { Core, EventBus, type AuthCtx } from '../src/core.js';
import { openDatabase } from '../src/db/client.js';
import { isProposer, requiredApproversFor } from '../src/contracts/service.js';
import {
  analyzeContract,
  dedupeConsumers,
  normalizeBindings,
  parseStructured,
} from '../src/contracts/validate.js';
import { HttpError } from '../src/errors.js';
import { ANA, BETO, CARLA, contract } from './radar-fixtures.js';

describe('requiredApproversFor', () => {
  const c = (consumers: string[]) =>
    contract({
      ownerMemberId: ANA,
      consumers: consumers.map((memberId) => ({ memberId, agentId: null })),
    });

  it('is every consumer’s human when the owner proposes', () => {
    expect(requiredApproversFor(c([BETO, CARLA]), ANA)).toEqual([BETO, CARLA]);
  });

  it('adds the owner and drops the proposer when a consumer proposes', () => {
    expect(requiredApproversFor(c([BETO, CARLA]), BETO).sort()).toEqual([ANA, CARLA].sort());
  });

  it('counts a human once even with several consuming agents', () => {
    const multi = contract({
      ownerMemberId: ANA,
      consumers: [
        { memberId: BETO, agentId: 'agt_1' },
        { memberId: BETO, agentId: 'agt_2' },
      ],
    });
    expect(requiredApproversFor(multi, ANA)).toEqual([BETO]);
  });

  it('is empty when nobody else depends on it (auto-approve)', () => {
    expect(requiredApproversFor(c([]), ANA)).toEqual([]);
    expect(requiredApproversFor(c([ANA]), ANA)).toEqual([]);
  });

  it('an outsider’s proposal needs the owner and every consumer', () => {
    expect(requiredApproversFor(c([BETO]), CARLA).sort()).toEqual([ANA, BETO].sort());
  });
});

describe('isProposer', () => {
  const auth = (memberId: string, agentId: string | null) =>
    ({ member: { id: memberId }, agent: agentId ? { id: agentId } : null }) as unknown as AuthCtx;
  const byAgent = { proposedBy: { kind: 'agent', agentId: 'agt_a', memberId: ANA } } as Proposal;
  const byMember = { proposedBy: { kind: 'member', memberId: ANA } } as Proposal;

  it('matches the same agent, or the human behind the proposal', () => {
    expect(isProposer(auth(ANA, 'agt_a'), byAgent)).toBe(true);
    expect(isProposer(auth(ANA, null), byAgent)).toBe(true);
    expect(isProposer(auth(ANA, null), byMember)).toBe(true);
  });

  it('does not let a sibling agent or another member act as the proposer', () => {
    expect(isProposer(auth(ANA, 'agt_b'), byAgent)).toBe(false);
    expect(isProposer(auth(ANA, 'agt_a'), byMember)).toBe(false);
    expect(isProposer(auth(BETO, null), byAgent)).toBe(false);
  });
});

describe('contract content validation', () => {
  const rejects = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(HttpError);
    expect((e as HttpError).status).toBe(400);
  };

  it('parses JSON first and YAML as a fallback', () => {
    expect(parseStructured('{"a": 1}')).toEqual({ a: 1 });
    expect(parseStructured('a: 1\nb: [x, y]\n')).toEqual({ a: 1, b: ['x', 'y'] });
    expect(() => parseStructured('a: [unclosed')).toThrow(HttpError);
  });

  it('caps YAML alias expansion (no billion laughs)', () => {
    const bomb = ['a: &a ["x","x","x","x","x","x","x","x","x"]'];
    for (let i = 0; i < 12; i++) {
      const prev = String.fromCharCode(97 + i);
      const next = String.fromCharCode(98 + i);
      bomb.push(`${next}: &${next} [${Array(9).fill(`*${prev}`).join(',')}]`);
    }
    expect(() => parseStructured(bomb.join('\n'))).toThrow(HttpError);
  });

  it('declares top-level typescript symbols only, sorted, with radar hashes', async () => {
    const decls = await analyzeContract(
      'typescript',
      'export type Id = string;\nexport class Svc { get(id: Id): void {} }\nexport interface A { id: Id }\n',
    );
    expect(decls.map((d) => [d.name, d.kind])).toEqual([
      ['A', 'interface'],
      ['Id', 'type'],
      ['Svc', 'class'],
    ]);
    for (const d of decls) expect(d.signatureHash).toMatch(/^[0-9a-f]{24}$/);
  });

  it('enforces a plausible shape per kind', async () => {
    await rejects(analyzeContract('openapi', '{"info": {}}'));
    await rejects(analyzeContract('openapi', '{"paths": []}'));
    expect(await analyzeContract('openapi', '{"openapi": "3.1.0"}')).toEqual([]);
    expect(await analyzeContract('openapi', '{"paths": {}}')).toEqual([]);
    await rejects(analyzeContract('json-schema', 'null'));
    await rejects(analyzeContract('event', '"just a string"'));
    await rejects(analyzeContract('typescript', 'export function (;'));
  });

  it('normalizes bindings and consumers', () => {
    expect(normalizeBindings(undefined)).toEqual({ paths: [], symbols: [] });
    expect(normalizeBindings({ paths: ['a/**', 'a/**'], symbols: ['X', 'X'] })).toEqual({
      paths: ['a/**'],
      symbols: ['X'],
    });
    for (const bad of ['/abs/**', 'C:/x', 'a\\b', 'a/../../b']) {
      expect(() => normalizeBindings({ paths: [bad], symbols: [] })).toThrow(HttpError);
    }
    expect(
      dedupeConsumers([
        { memberId: ANA, agentId: null },
        { memberId: ANA, agentId: 'agt_x' },
        { memberId: ANA, agentId: null },
      ]),
    ).toEqual([
      { memberId: ANA, agentId: null },
      { memberId: ANA, agentId: 'agt_x' },
    ]);
  });
});

describe('Core write hooks', () => {
  async function withCore(fn: (core: Core, published: PactoEvent[]) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), 'pacto-hook-'));
    const database = await openDatabase({ url: pathToFileURL(join(dir, 'h.db')).href });
    const core = new Core(database.db, new EventBus(), () => 1_000);
    const published: PactoEvent[] = [];
    core.bus.subscribe('room_x', (e) => published.push(e));
    try {
      await fn(core, published);
    } finally {
      database.close();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows may hold the file briefly.
      }
    }
  }
  const agentEdit = { agentId: 'agt_x', path: 'a.ts', tool: 'Edit' };

  it('run inside the transaction and publish their events with the change', async () => {
    await withCore(async (core, published) => {
      core.addWriteHook(async (w) => {
        if (w.events.some((e) => e.type === 'agent.edit')) {
          await w.emit('agent.progress', { agentId: 'agt_x', taskId: null, summary: 'hook' });
        }
      });
      await core.write('room_x', { kind: 'system' }, (w) => w.emit('agent.edit', agentEdit));
      expect(published.map((e) => [e.seq, e.type])).toEqual([
        [1, 'agent.edit'],
        [2, 'agent.progress'],
      ]);
    });
  });

  it('roll the whole write back when they fail', async () => {
    await withCore(async (core, published) => {
      core.addWriteHook(async () => {
        throw new Error('boom');
      });
      await expect(
        core.write('room_x', { kind: 'system' }, (w) => w.emit('agent.edit', agentEdit)),
      ).rejects.toThrow('boom');
      expect(published).toEqual([]);
      const rows = await core.db.query.events.findMany();
      expect(rows).toEqual([]);
    });
  });
});

describe('bundle', () => {
  it('copies exactly the grammar files the radar loads', () => {
    expect(Object.keys(GRAMMAR_SOURCES).sort()).toEqual(Object.values(GRAMMAR_FILES).sort());
  });
});
