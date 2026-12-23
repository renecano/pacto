/**
 * Integration of PR 2: the CLI (hooks + daemon) against the REAL server with
 * the real contracts/radar module, no fakes. Ana runs the CLI; Beto owns the
 * `users-api` contract and works from another machine (simulated through the
 * API with real radar analyses of his own version of the file).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeFile, createExtractor, type Extractor } from '@pacto/radar';
import { contractsRadarModule } from '@pacto/server/src/modules/contracts-radar.js';
import { startDaemon } from '../src/daemon/index.js';
import { runHook } from '../src/hooks/index.js';
import { loadProject } from '../src/project.js';
import {
  fixture,
  git,
  hookDeps,
  rmrf,
  setupTeam,
  startTestServer,
  waitFor,
  write,
  type Team,
  type TestServer,
} from './helpers.js';

const USERS_TS = `export interface User { id: string; name: string }

export function getUser(id: string): Promise<User> {
  return db.users.find(id);
}

export function listUsers(): Promise<User[]> {
  return db.users.all();
}
`;

const CONTRACT = `export interface User { id: string; name: string }
export function getUser(id: string): Promise<User>;
`;

const SESSION = '5b1e0c7a-2f0e-4c55-9a3b-integration01';

let s: TestServer;
let team: Team;
let extractor: Extractor;
let contractId: string;

function hookOut(out: Record<string, unknown> | null) {
  return (out?.hookSpecificOutput ?? {}) as {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
}

beforeAll(async () => {
  extractor = await createExtractor();
  s = await startTestServer({ modules: [contractsRadarModule] });
  team = await setupTeam(s, { git: true });
  write(team.repo, 'src/api/users.ts', USERS_TS);
  git(team.repo, 'add', '.');
  git(team.repo, 'commit', '-q', '-m', 'base');
  const { contract } = await team.beto.call('createContract', {
    body: {
      name: 'users-api',
      kind: 'typescript',
      content: CONTRACT,
      consumers: [{ memberId: team.anaId, agentId: null }],
      bindings: { paths: ['src/api/**'], symbols: [] },
    },
  });
  contractId = contract.id;
  const start = await runHook(
    'session-start',
    fixture('session-start.startup.json', { repo: team.repo, session: SESSION }),
    hookDeps(team.env),
  );
  expect(hookOut(start).additionalContext).toContain('users-api');
});

afterAll(async () => {
  await s.stop();
  rmrf(team.repo);
  rmrf(team.home);
  rmrf(s.dir);
});

describe('PreToolUse against the real radar', () => {
  it('denies an edit that breaks the approved contract, naming it', async () => {
    const out = await runHook(
      'pre-tool-use',
      fixture('pre-tool-use.edit.json', { repo: team.repo, session: SESSION }),
      hookDeps(team.env),
    );
    const h = hookOut(out);
    expect(h.permissionDecision).toBe('deny');
    expect(h.permissionDecisionReason).toContain('users-api');
    // The reason reaches the agent framed as data from Pacto, never as raw text.
    expect(h.permissionDecisionReason).toContain('<pacto-info');
  });

  it('lets a body-only edit through and warns inside a teammate claim', async () => {
    const payload = (oldS: string, newS: string) =>
      JSON.stringify({
        session_id: SESSION,
        transcript_path: '/tmp/t.jsonl',
        cwd: team.repo,
        permission_mode: 'default',
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: `${team.repo}/src/api/users.ts`,
          old_string: oldS,
          new_string: newS,
          replace_all: false,
        },
        tool_use_id: 'toolu_int_1',
      });
    const bodyOnly = payload('return db.users.all();', 'return db.users.all({ limit: 50 });');
    const free = await runHook('pre-tool-use', bodyOnly, hookDeps(team.env));
    expect(hookOut(free).permissionDecision).toBeUndefined();

    await team.betoAgent.call('createClaim', {
      body: { kind: 'path', pattern: 'src/api/**', reason: 'API de usuarios' },
    });
    const warned = await runHook('pre-tool-use', bodyOnly, hookDeps(team.env));
    expect(hookOut(warned).permissionDecision).toBeUndefined();
    expect(hookOut(warned).additionalContext).toContain('src/api/**');
    expect(warned?.systemMessage).toBeTruthy();
  });
});

describe('daemon against the real radar', () => {
  it('raises a symbol collision with a teammate and resolves it when the change goes away', async () => {
    // Beto's machine: he is changing getUser's body (same signature).
    const betoVersion = USERS_TS.replace('db.users.find(id)', 'cache.get(id) ?? db.users.find(id)');
    const betoFile = analyzeFile(extractor, {
      path: 'src/api/users.ts',
      status: 'modified',
      before: USERS_TS,
      after: betoVersion,
    }).change;
    expect(betoFile.symbols.map((x) => x.name)).toEqual(['getUser']);
    await team.betoAgent.call('radarReport', {
      body: { clientId: 'wc_beto_laptop_01', files: [betoFile], generatedAt: Date.now() },
    });

    const lines: string[] = [];
    const daemon = await startDaemon({
      project: loadProject(team.repo, team.env)!,
      log: (l) => lines.push(l),
      debounceMs: 100,
      rescanMs: 60_000,
      heartbeatMs: 1_000,
      backoff: { baseMs: 100, capMs: 500 },
      extractor,
    });
    try {
      await daemon.ready;
      // Ana's agent edits the same function body on her laptop.
      write(
        team.repo,
        'src/api/users.ts',
        USERS_TS.replace('db.users.find(id)', 'db.users.findOrFail(id)'),
      );
      const alert = await waitFor(async () =>
        (await team.ana.call('state')).alerts.find((a) => a.kind === 'symbol_collision'),
      );
      expect(alert).toMatchObject({ severity: 'critical', files: ['src/api/users.ts'] });
      expect(alert.symbols).toEqual(['getUser']);
      expect(alert.memberIds.sort()).toEqual([team.anaId, team.betoId].sort());
      await waitFor(() => lines.some((l) => l.includes('getUser')));

      // No source text ever reached the server.
      const state = await team.ana.call('state');
      const wire = JSON.stringify(state.workingSets);
      expect(wire).not.toContain('findOrFail');
      expect(wire).not.toContain('cache.get');

      // Ana discards her change: the collision disappears on its own.
      git(team.repo, 'checkout', '--', 'src/api/users.ts');
      await waitFor(async () =>
        (await team.ana.call('state')).alerts.every((a) => a.kind !== 'symbol_collision'),
      );
      const resolved = (await team.ana.call('events', { query: { limit: 500 } })).events.find(
        (e) => e.type === 'alert.resolved' && e.data.alert.id === alert.id,
      );
      expect(resolved?.type === 'alert.resolved' && resolved.data.alert.resolvedBy).toBe('auto');
    } finally {
      await daemon.stop();
    }
  });

  it('flags a contract violation coming from the daemon working set', async () => {
    const daemon = await startDaemon({
      project: loadProject(team.repo, team.env)!,
      log: () => {},
      debounceMs: 100,
      rescanMs: 60_000,
      heartbeatMs: 1_000,
      backoff: { baseMs: 100, capMs: 500 },
      extractor,
    });
    try {
      await daemon.ready;
      // Edited outside the agent (no PreToolUse): the radar still catches it.
      write(
        team.repo,
        'src/api/users.ts',
        USERS_TS.replace('id: string; name: string', 'id: string; fullName: string'),
      );
      const alert = await waitFor(async () =>
        (await team.ana.call('state')).alerts.find((a) => a.kind === 'contract_violation'),
      );
      expect(alert).toMatchObject({ severity: 'critical', contractId });
      expect(alert.symbols).toContain('User');
      git(team.repo, 'checkout', '--', 'src/api/users.ts');
      await waitFor(async () =>
        (await team.ana.call('state')).alerts.every((a) => a.kind !== 'contract_violation'),
      );
    } finally {
      await daemon.stop();
    }
  });

  it('connects an aliased import (@/…) with a teammate changing the imported signature', async () => {
    // Ana's repo uses a Next.js-style alias; her card starts calling getUser.
    write(team.repo, 'tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }');
    write(
      team.repo,
      'src/web/card.ts',
      "import type { User } from '@/api/users';\nexport function renderCard(u: User): string {\n  return u.id;\n}\n",
    );
    git(team.repo, 'add', '.');
    git(team.repo, 'commit', '-q', '-m', 'card');
    const daemon = await startDaemon({
      project: loadProject(team.repo, team.env)!,
      log: () => {},
      debounceMs: 100,
      rescanMs: 60_000,
      heartbeatMs: 1_000,
      backoff: { baseMs: 100, capMs: 500 },
      extractor,
    });
    try {
      await daemon.ready;
      write(
        team.repo,
        'src/web/card.ts',
        "import { getUser, type User } from '@/api/users';\nexport async function loadCard(id: string): Promise<string> {\n  return renderCard(await getUser(id));\n}\nexport function renderCard(u: User): string {\n  return u.id;\n}\n",
      );
      // Beto, on his laptop, changes getUser's signature.
      const betoFile = analyzeFile(extractor, {
        path: 'src/api/users.ts',
        status: 'modified',
        before: USERS_TS,
        after: USERS_TS.replace('getUser(id: string)', 'getUser(id: number)'),
      }).change;
      await team.betoAgent.call('radarReport', {
        body: { clientId: 'wc_beto_laptop_02', files: [betoFile], generatedAt: Date.now() },
      });
      const alert = await waitFor(async () =>
        (await team.ana.call('state')).alerts.find((a) => a.kind === 'dependency_break'),
      );
      expect(alert.files.sort()).toEqual(['src/api/users.ts', 'src/web/card.ts'].sort());
      expect(alert.symbols).toContain('getUser');
      // What left Ana's laptop is the resolved relative specifier, never the source.
      const mine = (await team.ana.call('state')).workingSets.find(
        (w) => w.memberId === team.anaId,
      )!;
      const card = mine.files.find((f) => f.path === 'src/web/card.ts')!;
      expect(card.imports.map((i) => i.from)).toEqual(['../api/users']);
      expect([...card.imports[0]!.names].sort()).toEqual(['User', 'getUser']);
      await team.betoAgent.call('radarReport', {
        body: { clientId: 'wc_beto_laptop_02', files: [], generatedAt: Date.now() + 1 },
      });
    } finally {
      await daemon.stop();
      git(team.repo, 'checkout', '--', '.');
    }
  });
});
