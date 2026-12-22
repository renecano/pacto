/**
 * Precision of the radar on real code: every FileChange here comes from the
 * radar extractor (the daemon's code) run on before/after sources, so these
 * cases measure exactly what a team would see. False positives matter as
 * much as detection: an alert people learn to ignore is worse than none.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Contract } from '@pacto/protocol';
import { crossCheck } from '../src/radar/engine.js';
import { ANA, BETO, contract, declarationsOf, diff, radar, state, ws } from './radar-fixtures.js';

const USERS = `
import { db } from './db';

export interface User {
  id: string;
  name: string;
}

export async function getUser(id: string): Promise<User> {
  return db.find(id);
}

export function listUsers(limit: number): User[] {
  return db.all().slice(0, limit);
}

function normalize(u: User): User {
  return { ...u, name: u.name.trim() };
}
`;

const CONTRACT = `
export interface User {
  id: string;
  name: string;
}
export async function getUser(id: string): Promise<User>;
`;

const SERVICE = `
export class UserService {
  save(u: { id: string }): void {
    store.put(u);
  }
  load(id: string): { id: string } {
    return store.get(id);
  }
}
`;

const edit = (src: string, from: string, to: string) => {
  if (!src.includes(from)) throw new Error(`fixture does not contain ${from}`);
  return src.replace(from, to);
};

let usersContract: Contract;
beforeAll(async () => {
  await radar();
  usersContract = contract({
    content: CONTRACT,
    declarations: await declarationsOf(CONTRACT),
  });
});

describe('false positives: none of these may alert', () => {
  it('two members editing different files', async () => {
    const a = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'db.findById(id)'));
    const b = await diff('src/orders.ts', 'export const x = 1;', 'export const x = 2;');
    expect(crossCheck(state({ workingSets: [ws(ANA, [a]), ws(BETO, [b])] }))).toEqual([]);
  });

  it('two members editing different functions of the same file', async () => {
    const a = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'db.findById(id)'));
    const b = await diff(
      'src/users.ts',
      USERS,
      edit(USERS, 'slice(0, limit)', 'slice(0, limit + 1)'),
    );
    expect(a.symbols.map((s) => s.name)).toEqual(['getUser']);
    expect(b.symbols.map((s) => s.name)).toEqual(['listUsers']);
    expect(crossCheck(state({ workingSets: [ws(ANA, [a]), ws(BETO, [b])] }))).toEqual([]);
  });

  it('two members editing different methods of the same class', async () => {
    const a = await diff(
      'src/service.ts',
      SERVICE,
      edit(SERVICE, 'store.put(u)', 'store.upsert(u)'),
    );
    const b = await diff(
      'src/service.ts',
      SERVICE,
      edit(SERVICE, 'store.get(id)', 'store.read(id)'),
    );
    expect(a.symbols.map((s) => s.name)).toEqual(['UserService', 'UserService.save']);
    expect(crossCheck(state({ workingSets: [ws(ANA, [a]), ws(BETO, [b])] }))).toEqual([]);
  });

  it('body-only changes to code that implements a contract', async () => {
    const b = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'db.findById(id)'));
    expect(b.symbols[0]).toMatchObject({ name: 'getUser', signatureChanged: false });
    expect(crossCheck(state({ contracts: [usersContract], workingSets: [ws(BETO, [b])] }))).toEqual(
      [],
    );
  });

  it('whitespace, comment and quote-style edits produce no symbol changes at all', async () => {
    const reformatted = USERS.replace(/\n {2}/g, '\n    ')
      .replace('export interface User {', '// the user\nexport interface User   {')
      .replace("from './db'", 'from "./db"');
    const a = await diff('src/users.ts', USERS, reformatted);
    expect(a.symbols).toEqual([]);
    const b = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'db.findById(id)'));
    expect(
      crossCheck(state({ contracts: [usersContract], workingSets: [ws(ANA, [a]), ws(BETO, [b])] })),
    ).toEqual([]);
  });

  it('reordering the members of a contracted interface is not a change of shape', async () => {
    const b = await diff(
      'src/users.ts',
      USERS,
      edit(USERS, '  id: string;\n  name: string;', '  name: string;\n  id: string;'),
    );
    expect(b.symbols).toEqual([]);
    expect(crossCheck(state({ contracts: [usersContract], workingSets: [ws(BETO, [b])] }))).toEqual(
      [],
    );
  });

  it('the same member working from two clients', async () => {
    const a = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'db.findById(id)'));
    const b = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'db.lookup(id)'));
    expect(
      crossCheck(
        state({
          workingSets: [
            ws(ANA, [a], { clientId: 'laptop-ana' }),
            ws(ANA, [b], { clientId: 'desk-ana' }),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('a symbol named like a contract declaration, outside bindings.paths', async () => {
    const bound = { ...usersContract, bindings: { paths: ['src/api/**'], symbols: [] } };
    const form = 'export interface User { label: string }\n';
    const b = await diff(
      'src/ui/form.ts',
      form,
      'export interface User { label: string; hint?: string }\n',
    );
    expect(b.symbols[0]).toMatchObject({ name: 'User', signatureChanged: true });
    expect(crossCheck(state({ contracts: [bound], workingSets: [ws(BETO, [b])] }))).toEqual([]);
  });

  it('a private namesake of a contract declaration when no paths are bound', async () => {
    const b = await diff(
      'src/ui/form.ts',
      null,
      'interface User { label: string }\nexport const f = 1;\n',
    );
    expect(crossCheck(state({ contracts: [usersContract], workingSets: [ws(BETO, [b])] }))).toEqual(
      [],
    );
  });

  it('an importer of a name that did not change', async () => {
    const a = await diff(
      'src/users.ts',
      USERS,
      edit(USERS, 'listUsers(limit: number)', 'listUsers(limit: number, offset = 0)'),
    );
    const page = `import { getUser } from '../src/users';\nexport const p = () => getUser('1');\n`;
    const b = await diff('web/page.ts', null, page);
    expect(crossCheck(state({ workingSets: [ws(ANA, [a]), ws(BETO, [b])] }))).toEqual([]);
  });

  it('adding a new export next to code others import', async () => {
    const a = await diff(
      'src/users.ts',
      USERS,
      `${USERS}\nexport function countUsers(): number { return 0; }\n`,
    );
    const page = `import { getUser, listUsers } from '../src/users';\nexport const p = () => getUser('1');\n`;
    const b = await diff('web/page.ts', null, page);
    expect(crossCheck(state({ workingSets: [ws(ANA, [a]), ws(BETO, [b])] }))).toEqual([]);
  });
});

describe('true positives: each of these must alert', () => {
  it('back changes the shape the front agreed on (contract violation)', async () => {
    const back = await diff(
      'src/users.ts',
      USERS,
      edit(USERS, '  name: string;', '  fullName: string;'),
    );
    const alerts = crossCheck(
      state({ contracts: [usersContract], workingSets: [ws(BETO, [back])] }),
    );
    expect(alerts.map((a) => [a.kind, a.severity, a.symbols])).toEqual([
      ['contract_violation', 'critical', ['User']],
    ]);
  });

  it('an implementation that matches the contract is compliant, one that does not is flagged', async () => {
    const good = `export async function getUser(id: string): Promise<User> {\n  return api.get(id);\n}\n`;
    const bad = `export async function getUser(id: number): Promise<User> {\n  return api.get(id);\n}\n`;
    const ok = await diff('src/client.ts', null, good);
    const ko = await diff('src/client.ts', null, bad);
    expect(crossCheck(state({ contracts: [usersContract], workingSets: [ws(ANA, [ok])] }))).toEqual(
      [],
    );
    expect(
      crossCheck(state({ contracts: [usersContract], workingSets: [ws(ANA, [ko])] })).map(
        (a) => a.kind,
      ),
    ).toEqual(['contract_violation']);
  });

  it('removing a contracted symbol', async () => {
    const back = await diff(
      'src/users.ts',
      USERS,
      edit(
        USERS,
        'export async function getUser(id: string): Promise<User> {\n  return db.find(id);\n}\n',
        '',
      ),
    );
    const [a] = crossCheck(state({ contracts: [usersContract], workingSets: [ws(BETO, [back])] }));
    expect(a).toMatchObject({ kind: 'contract_violation', symbols: ['getUser'] });
  });

  it('two members editing the same function', async () => {
    const a = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'db.findById(id)'));
    const b = await diff('src/users.ts', USERS, edit(USERS, 'db.find(id)', 'cache.find(id)'));
    expect(
      crossCheck(state({ workingSets: [ws(ANA, [a]), ws(BETO, [b])] })).map((x) => [
        x.kind,
        x.symbols,
      ]),
    ).toEqual([['symbol_collision', ['getUser']]]);
  });

  it('two members editing the same method of a class', async () => {
    const a = await diff(
      'src/service.ts',
      SERVICE,
      edit(SERVICE, 'store.put(u)', 'store.upsert(u)'),
    );
    const b = await diff(
      'src/service.ts',
      SERVICE,
      edit(SERVICE, 'store.put(u)', 'store.write(u)'),
    );
    expect(
      crossCheck(state({ workingSets: [ws(ANA, [a]), ws(BETO, [b])] })).map((x) => [
        x.kind,
        x.symbols,
      ]),
    ).toEqual([['symbol_collision', ['UserService.save']]]);
  });

  it('changing the signature of a function another member imports', async () => {
    const back = await diff(
      'src/users.ts',
      USERS,
      edit(USERS, 'getUser(id: string)', 'getUser(id: string, withPosts: boolean)'),
    );
    const page = `import { getUser, type User } from '../src/users.js';\nexport const p = () => getUser('1');\n`;
    const front = await diff('web/page.ts', null, page);
    const alerts = crossCheck(state({ workingSets: [ws(BETO, [back]), ws(ANA, [front])] }));
    expect(alerts.map((a) => [a.kind, a.memberIds, a.symbols])).toEqual([
      ['dependency_break', [BETO, ANA], ['getUser']],
    ]);
  });
});
