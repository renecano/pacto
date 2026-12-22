import { describe, expect, it } from 'vitest';
import { Alert, LIMITS } from '@pacto/protocol';
import { crossCheck, type DesiredAlert } from '../src/radar/engine.js';
import { importCandidates, importResolvesTo } from '../src/radar/resolve.js';
import { leafChanges, listEs } from '../src/radar/shared.js';
import {
  ANA,
  BETO,
  CARLA,
  T0,
  claim,
  contract,
  decl,
  file,
  h,
  state,
  sym,
  task,
  ws,
} from './radar-fixtures.js';

const ofKind = (alerts: DesiredAlert[], kind: DesiredAlert['kind']) =>
  alerts.filter((a) => a.kind === kind);

/** Every desired alert must become a valid protocol Alert. */
function asAlerts(alerts: DesiredAlert[]) {
  return alerts.map((a, i) =>
    Alert.parse({
      ...a,
      id: `alr_x${i}`,
      roomId: 'room_test',
      status: 'open',
      createdAt: T0,
      resolvedAt: null,
      resolvedBy: null,
    }),
  );
}

// ---------------------------------------------------------------------------
// 1. claim_conflict
// ---------------------------------------------------------------------------

describe('claim_conflict', () => {
  it('flags a member editing a path another member claimed, with all identities filled', () => {
    const alerts = crossCheck(
      state({
        claims: [claim(ANA, { pattern: 'src/api/**', taskId: 'tsk_api' })],
        workingSets: [
          ws(BETO, [file('src/api/users.ts', [sym('getUser', { signatureChanged: false })])]),
        ],
      }),
    );
    expect(alerts).toHaveLength(1);
    const [a] = asAlerts(alerts);
    expect(a).toMatchObject({
      kind: 'claim_conflict',
      severity: 'warning',
      memberIds: [BETO, ANA],
      agentIds: ['agt_beto', 'agt_ana'],
      files: ['src/api/users.ts'],
      symbols: ['getUser'],
      claimId: 'clm_anasrcapi',
      taskId: 'tsk_api',
      contractId: null,
    });
    expect(a!.title).toBe('Beto modifica src/api/users.ts en src/api/**, reservado por Ana');
    expect(a!.detail).toContain('Qué hacer');
  });

  it('is critical when an exported signature changes inside the claim', () => {
    const [a] = crossCheck(
      state({
        claims: [claim(ANA)],
        workingSets: [ws(BETO, [file('src/api/users.ts', [sym('getUser')])])],
      }),
    );
    expect(a!.severity).toBe('critical');
    expect(a!.detail).toContain('cambia la firma de getUser');
  });

  it('stays a warning when the changed signature is not exported', () => {
    const [a] = crossCheck(
      state({
        claims: [claim(ANA)],
        workingSets: [ws(BETO, [file('src/api/users.ts', [sym('helper', { exported: false })])])],
      }),
    );
    expect(a!.severity).toBe('warning');
  });

  it('never flags a member inside their own claim', () => {
    expect(
      crossCheck(
        state({
          claims: [claim(ANA)],
          workingSets: [ws(ANA, [file('src/api/users.ts', [sym('getUser')])])],
        }),
      ),
    ).toEqual([]);
  });

  it('ignores released and expired claims', () => {
    const files = [ws(BETO, [file('src/api/users.ts', [sym('getUser')])])];
    expect(
      crossCheck(state({ claims: [claim(ANA, { releasedAt: T0 - 1 })], workingSets: files })),
    ).toEqual([]);
    expect(
      crossCheck(state({ claims: [claim(ANA, { expiresAt: T0 })], workingSets: files })),
    ).toEqual([]);
    expect(
      crossCheck(state({ claims: [claim(ANA, { expiresAt: T0 + 1 })], workingSets: files })),
    ).toHaveLength(1);
  });

  it('path claims cover files with no symbol changes (non-code files still conflict in git)', () => {
    const [a] = crossCheck(
      state({
        claims: [claim(ANA, { pattern: 'src/styles' })],
        workingSets: [ws(BETO, [file('src/styles/app.css', [], [], { language: null })])],
      }),
    );
    expect(a).toMatchObject({ kind: 'claim_conflict', severity: 'warning', symbols: [] });
  });

  it('symbol claims cover only the claimed symbols, within their fileGlob', () => {
    const symClaim = claim(ANA, { kind: 'symbol', pattern: 'UserService.*', fileGlob: 'src/**' });
    const hit = crossCheck(
      state({
        claims: [symClaim],
        workingSets: [
          ws(BETO, [file('src/users.ts', [sym('UserService.save'), sym('formatDate')])]),
        ],
      }),
    );
    expect(hit).toHaveLength(1);
    expect(hit[0]!.symbols).toEqual(['UserService.save']);
    expect(hit[0]!.title).toBe('Beto modifica UserService.save, reservado por Ana');

    expect(
      crossCheck(
        state({
          claims: [symClaim],
          workingSets: [ws(BETO, [file('src/users.ts', [sym('formatDate')])])],
        }),
      ),
    ).toEqual([]);
    expect(
      crossCheck(
        state({
          claims: [symClaim],
          workingSets: [ws(BETO, [file('lib/users.ts', [sym('UserService.save')])])],
        }),
      ),
    ).toEqual([]);
  });

  it('aggregates one alert per claim and member across files and clients', () => {
    const alerts = crossCheck(
      state({
        claims: [claim(ANA)],
        workingSets: [
          ws(BETO, [file('src/api/a.ts', [sym('a')])], { clientId: 'beto-laptop' }),
          ws(BETO, [file('src/api/b.ts', [sym('b')])], {
            clientId: 'beto-desktop',
            agentId: 'agt_beto2',
          }),
          ws(CARLA, [file('src/api/c.ts', [sym('c')])]),
        ],
      }),
    );
    expect(alerts).toHaveLength(2);
    const beto = alerts.find((a) => a.memberIds[0] === BETO)!;
    expect(beto.files).toEqual(['src/api/a.ts', 'src/api/b.ts']);
    expect(beto.agentIds).toEqual(['agt_beto', 'agt_beto2', 'agt_ana']);
    expect(beto.title).toContain('2 archivos');
  });

  it('leaves agentIds empty when neither side used an agent', () => {
    const [a] = crossCheck(
      state({
        claims: [claim(ANA, { agentId: null })],
        workingSets: [ws(BETO, [file('src/api/users.ts', [sym('x')])], { agentId: null })],
      }),
    );
    expect(a!.agentIds).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. symbol_collision
// ---------------------------------------------------------------------------

describe('symbol_collision', () => {
  it('flags two members modifying the same symbol of the same file as critical', () => {
    const alerts = crossCheck(
      state({
        workingSets: [
          ws(ANA, [file('src/users.ts', [sym('getUser')])]),
          ws(BETO, [file('src/users.ts', [sym('getUser', { signatureChanged: false })])]),
        ],
      }),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'symbol_collision',
      severity: 'critical',
      memberIds: [ANA, BETO],
      agentIds: ['agt_ana', 'agt_beto'],
      files: ['src/users.ts'],
      symbols: ['getUser'],
    });
    expect(alerts[0]!.title).toBe('Ana y Beto modifican getUser en src/users.ts');
  });

  it('does not flag different symbols of the same file, or different files', () => {
    expect(
      crossCheck(
        state({
          workingSets: [
            ws(ANA, [file('src/users.ts', [sym('getUser')])]),
            ws(BETO, [
              file('src/users.ts', [sym('listUsers')]),
              file('src/b.ts', [sym('getUser')]),
            ]),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('does not flag one member on two clients', () => {
    expect(
      crossCheck(
        state({
          workingSets: [
            ws(ANA, [file('src/users.ts', [sym('getUser')])], { clientId: 'one-client' }),
            ws(ANA, [file('src/users.ts', [sym('getUser')])], { clientId: 'two-client' }),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('judges classes by their changed members: different methods do not collide', () => {
    const user = (m: string) => [
      sym('User', { kind: 'class' }),
      sym(`User.${m}`, { kind: 'method' }),
    ];
    expect(
      crossCheck(
        state({
          workingSets: [
            ws(ANA, [file('src/user.ts', user('save'))]),
            ws(BETO, [file('src/user.ts', user('load'))]),
          ],
        }),
      ),
    ).toEqual([]);
    const same = crossCheck(
      state({
        workingSets: [
          ws(ANA, [file('src/user.ts', user('save'))]),
          ws(BETO, [file('src/user.ts', user('save'))]),
        ],
      }),
    );
    expect(same).toHaveLength(1);
    expect(same[0]!.symbols).toEqual(['User.save']);
  });

  it('counts a removal against a modification, and lists every member involved', () => {
    const alerts = crossCheck(
      state({
        workingSets: [
          ws(ANA, [
            file('src/users.ts', [sym('getUser', { change: 'removed', signatureHash: null })]),
          ]),
          ws(BETO, [file('src/users.ts', [sym('getUser')])]),
          ws(CARLA, [file('src/users.ts', [sym('getUser'), sym('other')])]),
        ],
      }),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.memberIds).toEqual([ANA, BETO, CARLA]);
    expect(alerts[0]!.symbols).toEqual(['getUser']);
    expect(alerts[0]!.title).toBe('Ana, Beto y Carla modifican getUser en src/users.ts');
  });
});

// ---------------------------------------------------------------------------
// 3. contract_violation
// ---------------------------------------------------------------------------

describe('contract_violation', () => {
  const users = contract({
    declarations: [decl('User', h('user-v1')), decl('getUser', h('get-v1'), 'function')],
    consumers: [
      { memberId: BETO, agentId: 'agt_beto' },
      { memberId: CARLA, agentId: null },
    ],
  });

  it('flags a signature change that diverges from the declaration', () => {
    const alerts = crossCheck(
      state({
        contracts: [users],
        workingSets: [
          ws(BETO, [
            file('src/types.ts', [
              sym('User', {
                kind: 'interface',
                signatureHash: h('user-v2'),
                previousSignatureHash: h('user-v1'),
              }),
            ]),
          ]),
        ],
      }),
    );
    expect(alerts).toHaveLength(1);
    expect(asAlerts(alerts)[0]).toMatchObject({
      kind: 'contract_violation',
      severity: 'critical',
      contractId: 'ctr_users',
      memberIds: [BETO, ANA, CARLA],
      agentIds: ['agt_beto'],
      files: ['src/types.ts'],
      symbols: ['User'],
    });
    expect(alerts[0]!.title).toBe('Beto rompe el contrato users-api (v1): User');
    expect(alerts[0]!.detail).toContain('propón un cambio al contrato users-api');
    expect(alerts[0]!.detail).toContain('Ana y Carla');
  });

  it('accepts code that matches the contract (compliance), even when it changed', () => {
    expect(
      crossCheck(
        state({
          contracts: [users],
          workingSets: [
            ws(BETO, [
              file('src/types.ts', [
                sym('User', {
                  kind: 'interface',
                  signatureHash: h('user-v1'),
                  previousSignatureHash: h('old'),
                }),
                sym('getUser', {
                  change: 'added',
                  signatureHash: h('get-v1'),
                  previousSignatureHash: null,
                }),
              ]),
            ]),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('ignores body-only edits of a symbol that already diverged at the base commit', () => {
    expect(
      crossCheck(
        state({
          contracts: [users],
          workingSets: [
            ws(BETO, [
              file('src/api.ts', [
                sym('getUser', {
                  signatureChanged: false,
                  signatureHash: h('get-old'),
                  previousSignatureHash: h('get-old'),
                }),
              ]),
            ]),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('flags a new implementation that does not match', () => {
    const alerts = crossCheck(
      state({
        contracts: [users],
        workingSets: [
          ws(BETO, [
            file('src/api.ts', [sym('getUser', { change: 'added', previousSignatureHash: null })]),
          ]),
        ],
      }),
    );
    expect(ofKind(alerts, 'contract_violation')).toHaveLength(1);
  });

  it('with bindings.paths, only files under them count, exported or not', () => {
    const bound = { ...users, bindings: { paths: ['src/contracts/**'], symbols: [] } };
    const outside = crossCheck(
      state({
        contracts: [bound],
        workingSets: [ws(BETO, [file('src/other/user.ts', [sym('User')])])],
      }),
    );
    expect(outside).toEqual([]);
    const inside = crossCheck(
      state({
        contracts: [bound],
        workingSets: [
          ws(BETO, [file('src/contracts/user.ts', [sym('User', { exported: false })])]),
        ],
      }),
    );
    expect(ofKind(inside, 'contract_violation')).toHaveLength(1);
  });

  it('without bindings, a non-exported namesake is not the implementation', () => {
    expect(
      crossCheck(
        state({
          contracts: [users],
          workingSets: [ws(BETO, [file('src/ui/form.ts', [sym('User', { exported: false })])])],
        }),
      ),
    ).toEqual([]);
  });

  it('removing the implementation is a violation; removing a namesake is not', () => {
    const removedImpl = sym('User', {
      change: 'removed',
      signatureHash: null,
      previousSignatureHash: h('user-v1'),
    });
    const removedOther = { ...removedImpl, previousSignatureHash: h('something-else') };
    expect(
      ofKind(
        crossCheck(
          state({ contracts: [users], workingSets: [ws(BETO, [file('src/a.ts', [removedImpl])])] }),
        ),
        'contract_violation',
      )[0]!.detail,
    ).toContain('elimina User');
    expect(
      crossCheck(
        state({ contracts: [users], workingSets: [ws(BETO, [file('src/a.ts', [removedOther])])] }),
      ),
    ).toEqual([]);
    const bound = { ...users, bindings: { paths: ['src/a.ts'], symbols: [] } };
    expect(
      crossCheck(
        state({ contracts: [bound], workingSets: [ws(BETO, [file('src/a.ts', [removedOther])])] }),
      ),
    ).toHaveLength(1);
  });

  it('applies to the owner too, and the alert names the consumers to ask', () => {
    const [a] = crossCheck(
      state({
        contracts: [users],
        workingSets: [ws(ANA, [file('src/api.ts', [sym('getUser')])])],
      }),
    );
    expect(a).toMatchObject({ kind: 'contract_violation', memberIds: [ANA, BETO, CARLA] });
    expect(a!.detail).toContain('Beto y Carla');
  });

  it('never applies to non-typescript contracts', () => {
    const api = contract({ kind: 'openapi', declarations: [] });
    expect(
      crossCheck(
        state({
          contracts: [api],
          workingSets: [ws(BETO, [file('src/api.ts', [sym('getUser')])])],
        }),
      ),
    ).toEqual([]);
  });

  it('a new contract version is a new situation (new fingerprint)', () => {
    const working = [ws(BETO, [file('src/api.ts', [sym('getUser')])])];
    const v1 = crossCheck(state({ contracts: [users], workingSets: working }));
    const v2 = crossCheck(state({ contracts: [{ ...users, version: 2 }], workingSets: working }));
    expect(v1[0]!.fingerprint).not.toBe(v2[0]!.fingerprint);
  });
});

// ---------------------------------------------------------------------------
// 4. contract_drift
// ---------------------------------------------------------------------------

describe('contract_drift', () => {
  const openapi = contract({
    id: 'ctr_rest',
    name: 'rest-api',
    kind: 'openapi',
    bindings: { paths: ['src/routes/**'], symbols: [] },
  });

  it('warns when an exported signature in a bound file changes', () => {
    const alerts = crossCheck(
      state({
        contracts: [openapi],
        workingSets: [ws(BETO, [file('src/routes/users.ts', [sym('listUsers')])])],
      }),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'contract_drift',
      severity: 'warning',
      contractId: 'ctr_rest',
      symbols: ['listUsers'],
      memberIds: [BETO, ANA],
    });
    expect(alerts[0]!.detail).toContain('no puede comparar código con un contrato openapi');
  });

  it('ignores body-only changes, private helpers and additions', () => {
    expect(
      crossCheck(
        state({
          contracts: [openapi],
          workingSets: [
            ws(BETO, [
              file('src/routes/users.ts', [
                sym('listUsers', { signatureChanged: false }),
                sym('helper', { exported: false }),
                sym('newRoute', { change: 'added', previousSignatureHash: null }),
              ]),
            ]),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('counts removals of bound symbols', () => {
    expect(
      crossCheck(
        state({
          contracts: [openapi],
          workingSets: [
            ws(BETO, [
              file('src/routes/users.ts', [
                sym('listUsers', { change: 'removed', signatureHash: null }),
              ]),
            ]),
          ],
        }),
      ),
    ).toHaveLength(1);
  });

  it('binds by symbol name (globs allowed), restricted to bindings.paths when set', () => {
    const bySymbol = contract({
      kind: 'event',
      bindings: { paths: [], symbols: ['UserCreated*'] },
    });
    expect(
      crossCheck(
        state({
          contracts: [bySymbol],
          workingSets: [
            ws(BETO, [file('anywhere/events.ts', [sym('UserCreatedEvent', { exported: false })])]),
          ],
        }),
      ),
    ).toHaveLength(1);
    const both = contract({
      kind: 'event',
      bindings: { paths: ['src/events/**'], symbols: ['UserCreated*'] },
    });
    expect(
      crossCheck(
        state({
          contracts: [both],
          workingSets: [ws(BETO, [file('anywhere/events.ts', [sym('UserCreatedEvent')])])],
        }),
      ),
    ).toEqual([]);
  });

  it('for typescript contracts, leaves declared symbols to rule 3 and flags other bound exports', () => {
    const ts = contract({
      declarations: [decl('User', h('user-v1')), decl('UserService', h('svc-v1'), 'class')],
      bindings: { paths: ['src/users/**'], symbols: [] },
    });
    const alerts = crossCheck(
      state({
        contracts: [ts],
        workingSets: [
          ws(BETO, [
            file('src/users/model.ts', [
              sym('User', { signatureHash: h('user-v1') }),
              sym('UserService', { kind: 'class', signatureHash: h('svc-v1') }),
              sym('UserService.find', { kind: 'method' }),
              sym('toDto'),
            ]),
          ]),
        ],
      }),
    );
    expect(alerts.map((a) => [a.kind, a.symbols])).toEqual([['contract_drift', ['toDto']]]);
    expect(alerts[0]!.detail).toContain('no está declarado en el contrato');
  });
});

// ---------------------------------------------------------------------------
// 5. dependency_break
// ---------------------------------------------------------------------------

describe('dependency_break', () => {
  const api = (s = [sym('getUser')]) => ws(ANA, [file('src/api/users.ts', s)]);
  const importer = (from: string, names = ['getUser'], path = 'web/app.ts') =>
    ws(BETO, [file(path, [sym('App', { signatureChanged: false })], [{ from, names }])]);

  it('warns the importer when an imported export changes its signature', () => {
    const alerts = crossCheck(state({ workingSets: [api(), importer('../src/api/users')] }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'dependency_break',
      severity: 'warning',
      memberIds: [ANA, BETO],
      agentIds: ['agt_ana', 'agt_beto'],
      files: ['src/api/users.ts', 'web/app.ts'],
      symbols: ['getUser'],
    });
    expect(alerts[0]!.title).toBe('Ana cambia getUser en src/api/users.ts, que Beto usa');
  });

  it('resolves .js specifiers to .ts sources, directory indexes and namespace imports', () => {
    expect(
      crossCheck(state({ workingSets: [api(), importer('../src/api/users.js')] })),
    ).toHaveLength(1);
    const index = ws(ANA, [file('src/api/index.ts', [sym('getUser')])]);
    expect(crossCheck(state({ workingSets: [index, importer('../src/api')] }))).toHaveLength(1);
    expect(
      crossCheck(state({ workingSets: [api(), importer('../src/api/users', ['*'])] })),
    ).toHaveLength(1);
  });

  it('matches class members through the imported class', () => {
    const svc = ws(ANA, [
      file('src/api/users.ts', [
        sym('UserService', { kind: 'class' }),
        sym('UserService.find', { kind: 'method' }),
      ]),
    ]);
    const alerts = crossCheck(
      state({ workingSets: [svc, importer('../src/api/users', ['UserService'])] }),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.symbols).toEqual(['UserService.find']);
  });

  it('follows renames: importers of the old path are affected', () => {
    const moved = ws(ANA, [
      file('src/api/people.ts', [sym('getUser')], [], {
        status: 'renamed',
        previousPath: 'src/api/users.ts',
      }),
    ]);
    expect(crossCheck(state({ workingSets: [moved, importer('../src/api/users')] }))).toHaveLength(
      1,
    );
  });

  it('stays quiet for unused names, body-only changes, private symbols, additions and bare specifiers', () => {
    const cases = [
      [api(), importer('../src/api/users', ['listUsers'])],
      [api([sym('getUser', { signatureChanged: false })]), importer('../src/api/users')],
      [api([sym('getUser', { exported: false })]), importer('../src/api/users')],
      [
        api([sym('getUser', { change: 'added', previousSignatureHash: null })]),
        importer('../src/api/users'),
      ],
      [api(), importer('@/api/users')],
      [api(), importer('../src/api/user')],
    ];
    for (const workingSets of cases) expect(crossCheck(state({ workingSets }))).toEqual([]);
  });

  it('ignores a member importing their own change', () => {
    const own = ws(ANA, [
      file('src/api/users.ts', [sym('getUser')]),
      file('web/app.ts', [], [{ from: '../src/api/users', names: ['getUser'] }]),
    ]);
    expect(crossCheck(state({ workingSets: [own] }))).toEqual([]);
  });
});

describe('import resolution', () => {
  it('tries extensions, indexes and the TS source behind emitted JS', () => {
    const c = importCandidates('src/web/app.ts', '../api/users.js');
    expect(c).toContain('src/api/users.js');
    expect(c).toContain('src/api/users.ts');
    expect(c).toContain('src/api/users.tsx');
    expect(importResolvesTo('src/a.ts', './b.mjs', 'src/b.mts')).toBe(true);
    expect(importResolvesTo('src/a.ts', './b.cjs', 'src/b.cts')).toBe(true);
    expect(importResolvesTo('src/a.ts', './lib', 'src/lib/index.tsx')).toBe(true);
    expect(importResolvesTo('src/a.ts', './lib/', 'src/lib/index.js')).toBe(true);
    expect(importResolvesTo('a.ts', './b', 'b.ts')).toBe(true);
    expect(importResolvesTo('src/deep/x/a.ts', '../../b', 'src/b.ts')).toBe(true);
  });

  it('refuses bare specifiers and paths escaping the repo', () => {
    expect(importCandidates('src/a.ts', 'zod')).toEqual([]);
    expect(importCandidates('src/a.ts', '@/lib/x')).toEqual([]);
    expect(importCandidates('a.ts', '../outside')).toEqual([]);
    expect(importCandidates('src/a.ts', '..')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 6. task_dependency
// ---------------------------------------------------------------------------

describe('task_dependency', () => {
  const dep = task('tsk_back', {
    title: 'API de usuarios',
    status: 'in_progress',
    assigneeMemberId: BETO,
    assigneeAgentId: 'agt_beto',
  });
  const front = task('tsk_front', {
    title: 'Pantalla de usuarios',
    status: 'in_progress',
    assigneeMemberId: ANA,
    assigneeAgentId: 'agt_ana',
    dependsOn: ['tsk_back'],
  });

  it('informs when started work depends on unfinished tasks', () => {
    const alerts = crossCheck(state({ tasks: [dep, front] }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'task_dependency',
      severity: 'info',
      taskId: 'tsk_front',
      memberIds: [ANA, BETO],
      agentIds: ['agt_ana', 'agt_beto'],
      files: [],
      symbols: [],
    });
    expect(alerts[0]!.title).toBe(
      'La tarea "Pantalla de usuarios" avanza sin que terminen sus dependencias',
    );
    expect(alerts[0]!.detail).toContain('"API de usuarios"');
  });

  it('is silent once dependencies are done, or while the task has not started', () => {
    expect(crossCheck(state({ tasks: [{ ...dep, status: 'done' }, front] }))).toEqual([]);
    for (const status of ['open', 'blocked', 'done', 'cancelled'] as const) {
      expect(crossCheck(state({ tasks: [dep, { ...front, status }] }))).toEqual([]);
    }
    for (const status of ['claimed', 'review'] as const) {
      expect(crossCheck(state({ tasks: [dep, { ...front, status }] }))).toHaveLength(1);
    }
  });

  it('counts a cancelled dependency as unfinished', () => {
    expect(crossCheck(state({ tasks: [{ ...dep, status: 'cancelled' }, front] }))).toHaveLength(1);
  });

  it('keeps its fingerprint while dependencies move between unfinished states', () => {
    const a = crossCheck(state({ tasks: [dep, front] }))[0]!;
    const b = crossCheck(state({ tasks: [{ ...dep, status: 'review' }, front] }))[0]!;
    expect(a.fingerprint).toBe(b.fingerprint);
    const other = task('tsk_db', { status: 'open' });
    const c = crossCheck(
      state({ tasks: [dep, other, { ...front, dependsOn: ['tsk_back', 'tsk_db'] }] }),
    )[0]!;
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });
});

// ---------------------------------------------------------------------------
// Fingerprints and text
// ---------------------------------------------------------------------------

describe('fingerprints', () => {
  const base = () =>
    state({
      claims: [claim(CARLA, { pattern: 'src/**' })],
      contracts: [contract({ declarations: [decl('getUser', h('get-v1'), 'function')] })],
      workingSets: [
        ws(ANA, [
          file('src/users.ts', [sym('getUser'), sym('listUsers')]),
          file('src/b.ts', [sym('b')]),
        ]),
        ws(BETO, [file('src/users.ts', [sym('getUser')], [{ from: './b', names: ['b'] }])]),
      ],
    });

  it('are deterministic and independent of report order', () => {
    const a = crossCheck(base()).map((x) => x.fingerprint);
    const s = base();
    const shuffled = {
      ...s,
      workingSets: [...s.workingSets].reverse().map((w) => ({
        ...w,
        files: [...w.files].reverse().map((f) => ({ ...f, symbols: [...f.symbols].reverse() })),
      })),
    };
    expect(crossCheck(shuffled).map((x) => x.fingerprint)).toEqual(a);
    expect(new Set(a).size).toBe(a.length);
    expect(a.length).toBeGreaterThanOrEqual(4);
  });

  it('stay stable while both sides keep editing bodies (no alert churn on every save)', () => {
    const before = crossCheck(base());
    const s = base();
    // Body-only edits keep the signature hash; only the (unsent) body changed.
    s.workingSets[1]!.files[0]!.symbols[0]!.signatureChanged = false;
    const after = crossCheck(s);
    const collision = (xs: DesiredAlert[]) => ofKind(xs, 'symbol_collision')[0]!.fingerprint;
    expect(collision(after)).toBe(collision(before));
  });

  it('change when the change itself changes (a new signature is a new alert)', () => {
    const before = crossCheck(base());
    const s = base();
    s.workingSets[1]!.files[0]!.symbols[0]!.signatureHash = h('getUser-newer');
    const after = crossCheck(s);
    const collision = (xs: DesiredAlert[]) => ofKind(xs, 'symbol_collision')[0]!.fingerprint;
    expect(collision(after)).not.toBe(collision(before));
  });

  it('fit the protocol limits, with Spanish titles and actionable details', () => {
    const long = 'x'.repeat(250);
    const alerts = crossCheck(
      state({
        claims: [claim(ANA, { id: 'clm_long', pattern: `${long}/**` })],
        workingSets: [ws(BETO, [file(`${long}/a.ts`, [sym(long)])])],
      }),
    );
    for (const a of asAlerts(alerts)) {
      expect(a.title.length).toBeLessThanOrEqual(LIMITS.titleLength);
      expect(a.fingerprint.length).toBeLessThanOrEqual(500);
      expect(a.detail).toContain('Qué hacer');
    }
  });
});

describe('helpers', () => {
  it('leafChanges keeps the innermost changed symbols', () => {
    expect(
      leafChanges([{ name: 'A' }, { name: 'A.b' }, { name: 'AB' }, { name: 'C.d' }]).map(
        (s) => s.name,
      ),
    ).toEqual(['A.b', 'AB', 'C.d']);
  });

  it('listEs joins in Spanish', () => {
    expect(listEs(['a'])).toBe('a');
    expect(listEs(['a', 'b'])).toBe('a y b');
    expect(listEs(['a', 'b', 'c'])).toBe('a, b y c');
    expect(listEs(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c y 2 más');
  });
});
