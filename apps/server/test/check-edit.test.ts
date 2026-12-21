import { beforeAll, describe, expect, it } from 'vitest';
import { CheckEditRequest, CheckEditResponse, type Contract } from '@pacto/protocol';
import { checkEditVerdict, type CheckEditState } from '../src/radar/check-edit.js';
import {
  ANA,
  BETO,
  T0,
  claim,
  contract,
  declarationsOf,
  diff,
  file,
  members,
  prospective,
  radar,
  sym,
  ws,
} from './radar-fixtures.js';

const CONTRACT = `
export interface User { id: string; name: string }
export async function getUser(id: string): Promise<User>;
`;
const COMPLIANT = `
export interface User { id: string; name: string }
export async function getUser(id: string): Promise<User> { return db.find(id); }
`;
const DIVERGENT = `
export interface User { id: string; name: string; age: number }
export async function getUser(id: string): Promise<User> { return db.find(id); }
`;

let users: Contract;
beforeAll(async () => {
  await radar();
  users = contract({ content: CONTRACT, declarations: await declarationsOf(CONTRACT) });
});

const base = (o: Partial<CheckEditState> = {}): CheckEditState => ({
  claims: [],
  contracts: [users],
  workingSets: [],
  members,
  now: T0,
  ...o,
});

/** Verdict for Beto's agent editing `path` from `before` to `after`. */
async function verdict(
  path: string,
  before: string | null,
  after: string,
  o: Partial<CheckEditState> = {},
): Promise<CheckEditResponse> {
  const req = CheckEditRequest.parse(await prospective(path, before, after));
  return CheckEditResponse.parse(checkEditVerdict(base(o), BETO, req));
}

describe('checkEdit: contracts', () => {
  it('allows an edit that keeps code compliant', async () => {
    const after = COMPLIANT.replace('db.find(id)', 'db.findById(id)');
    expect(await verdict('src/users.ts', COMPLIANT, after)).toEqual({
      decision: 'allow',
      reasons: [],
    });
  });

  it('denies an edit that makes a compliant symbol diverge, telling the agent how to proceed', async () => {
    const v = await verdict('src/users.ts', COMPLIANT, DIVERGENT);
    expect(v.decision).toBe('deny');
    expect(v.reasons).toHaveLength(1);
    expect(v.reasons[0]).toMatchObject({
      kind: 'contract',
      severity: 'critical',
      contractId: 'ctr_users',
      symbols: ['User'],
      claimId: null,
    });
    expect(v.reasons[0]!.message).toContain('Pacto bloquea esta edición');
    expect(v.reasons[0]!.message).toContain('proponer un cambio al contrato users-api');
  });

  it('denies a new implementation that does not match, allows one that does', async () => {
    const wrong = 'export async function getUser(id: number): Promise<User> { return x; }\n';
    const right = 'export async function getUser(id: string): Promise<User> { return x; }\n';
    expect((await verdict('src/client.ts', null, wrong)).decision).toBe('deny');
    expect((await verdict('src/client.ts', null, right)).decision).toBe('allow');
  });

  it('allows body edits of a symbol that already diverged, but not further signature changes', async () => {
    const body = DIVERGENT.replace('db.find(id)', 'db.findById(id)');
    expect((await verdict('src/users.ts', DIVERGENT, body)).decision).toBe('allow');
    const worse = DIVERGENT.replace('age: number', 'age: number; email: string');
    expect((await verdict('src/users.ts', DIVERGENT, worse)).decision).toBe('deny');
  });

  it('always allows an edit that brings code back into compliance', async () => {
    expect((await verdict('src/users.ts', DIVERGENT, COMPLIANT)).decision).toBe('allow');
  });

  it('ignores private namesakes when no paths are bound', async () => {
    const local = 'interface User { label: string }\nexport const x = 1;\n';
    expect((await verdict('src/ui/form.ts', null, local)).decision).toBe('allow');
  });

  it('with bindings.paths: deny inside, allow a namesake outside', async () => {
    const bound = { ...users, bindings: { paths: ['src/api/**'], symbols: [] } };
    expect(
      (await verdict('src/api/users.ts', COMPLIANT, DIVERGENT, { contracts: [bound] })).decision,
    ).toBe('deny');
    expect(
      (await verdict('src/ui/users.ts', COMPLIANT, DIVERGENT, { contracts: [bound] })).decision,
    ).toBe('allow');
  });

  it('removing a declared symbol: deny in a bound file, warn when unbound', async () => {
    const without = 'export interface User { id: string; name: string }\n';
    const bound = { ...users, bindings: { paths: ['src/api/**'], symbols: [] } };
    const denied = await verdict('src/api/users.ts', COMPLIANT, without, { contracts: [bound] });
    expect(denied.decision).toBe('deny');
    expect(denied.reasons[0]!.message).toContain('elimina getUser');
    const warned = await verdict('src/users.ts', COMPLIANT, without);
    expect(warned.decision).toBe('warn');
    expect(warned.reasons[0]).toMatchObject({
      kind: 'contract',
      severity: 'warning',
      symbols: ['getUser'],
    });
    expect(
      (await verdict('src/ui/users.ts', COMPLIANT, without, { contracts: [bound] })).decision,
    ).toBe('allow');
  });

  it('warns on shape changes to code bound to a non-typescript contract', async () => {
    const rest = contract({
      id: 'ctr_rest',
      kind: 'openapi',
      bindings: { paths: ['src/routes/**'], symbols: [] },
    });
    const before = 'export function listUsers(limit: number) { return []; }\n';
    const after = 'export function listUsers(limit: number, offset: number) { return []; }\n';
    const v = await verdict('src/routes/users.ts', before, after, { contracts: [rest] });
    expect(v.decision).toBe('warn');
    expect(v.reasons[0]).toMatchObject({
      kind: 'contract',
      severity: 'warning',
      contractId: 'ctr_rest',
    });
    const body = 'export function listUsers(limit: number) { return [1]; }\n';
    expect(
      (await verdict('src/routes/users.ts', before, body, { contracts: [rest] })).decision,
    ).toBe('allow');
  });
});

describe('checkEdit: claims and collisions', () => {
  const edit = [
    'src/api/users.ts',
    COMPLIANT,
    COMPLIANT.replace('db.find(id)', 'db.get(id)'),
  ] as const;

  it('warns inside another member’s path claim, never inside one’s own', async () => {
    const v = await verdict(...edit, { claims: [claim(ANA, { pattern: 'src/api/**' })] });
    expect(v.decision).toBe('warn');
    expect(v.reasons[0]).toMatchObject({
      kind: 'claim',
      severity: 'warning',
      claimId: 'clm_anasrcapi',
    });
    expect(v.reasons[0]!.message).toContain('reservado por Ana');
    expect((await verdict(...edit, { claims: [claim(BETO)] })).decision).toBe('allow');
  });

  it('symbol claims warn only when the edit touches the claimed symbol', async () => {
    const getUserClaim = claim(ANA, { id: 'clm_get', kind: 'symbol', pattern: 'getUser' });
    const userClaim = claim(ANA, { id: 'clm_user', kind: 'symbol', pattern: 'User' });
    const v = await verdict(...edit, { claims: [getUserClaim] });
    expect(v.reasons[0]).toMatchObject({ kind: 'claim', symbols: ['getUser'] });
    expect((await verdict(...edit, { claims: [userClaim] })).decision).toBe('allow');
  });

  it('ignores expired and released claims', async () => {
    const expired = claim(ANA, { expiresAt: T0 });
    const released = claim(ANA, { id: 'clm_rel', releasedAt: T0 - 1 });
    expect((await verdict(...edit, { claims: [expired, released] })).decision).toBe('allow');
  });

  it('warns when another member is changing the same symbol right now', async () => {
    const anaChange = await diff(
      'src/api/users.ts',
      COMPLIANT,
      COMPLIANT.replace('db.find(id)', 'cache(id)'),
    );
    const v = await verdict(...edit, { workingSets: [ws(ANA, [anaChange])] });
    expect(v.decision).toBe('warn');
    expect(v.reasons).toEqual([
      expect.objectContaining({
        kind: 'collision',
        symbols: ['getUser'],
        claimId: null,
        contractId: null,
      }),
    ]);
    expect(v.reasons[0]!.message).toContain('Ana tiene cambios sin commit en getUser');
  });

  it('does not warn for other symbols, other files, or the member’s own working copies', async () => {
    const other = [file('src/api/users.ts', [sym('listUsers')])];
    const elsewhere = [file('src/api/orders.ts', [sym('getUser')])];
    const mine = [file('src/api/users.ts', [sym('getUser')])];
    expect(
      (
        await verdict(...edit, {
          workingSets: [
            ws(ANA, other),
            ws(ANA, elsewhere, { clientId: 'ana-two' }),
            ws(BETO, mine),
          ],
        })
      ).decision,
    ).toBe('allow');
  });

  it('a contract violation denies even when other reasons only warn', async () => {
    const v = await verdict('src/api/users.ts', COMPLIANT, DIVERGENT, {
      claims: [claim(ANA)],
      workingSets: [ws(ANA, [file('src/api/users.ts', [sym('User', { kind: 'interface' })])])],
    });
    expect(v.decision).toBe('deny');
    expect(v.reasons.map((r) => r.kind).sort()).toEqual(['claim', 'collision', 'contract']);
  });
});
