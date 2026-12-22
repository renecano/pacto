import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RadarReport } from '@pacto/protocol';
import { createExtractor, type Extractor } from '@pacto/radar';
import { PactoConnection } from '../src/daemon/connection.js';
import { parseRawDiff, workingCopy } from '../src/daemon/git.js';
import { startDaemon } from '../src/daemon/index.js';
import { RadarSnapshotter } from '../src/daemon/snapshot.js';
import { runHook } from '../src/hooks/index.js';
import { loadProject } from '../src/project.js';
import { loadSession } from '../src/store.js';
import { fakeAlert, fakeRadarModule, newRadarRecorder } from './fakes.js';
import {
  fixture,
  git,
  gitInit,
  hookDeps,
  rmrf,
  setupTeam,
  startTestServer,
  tempDir,
  waitFor,
  write,
} from './helpers.js';

let extractor: Extractor;
beforeAll(async () => {
  extractor = await createExtractor();
});

const API = `export interface User { id: string }
export function getUser(id: string): User {
  return { id };
}
`;

describe('git working set', () => {
  it('parses raw diff records, including renames and submodules', () => {
    const z = '\0';
    const raw =
      `:100644 100644 aaaaaaa 0000000 M${z}src/a.ts${z}` +
      `:100644 100644 bbbbbbb 0000000 R091${z}src/old.ts${z}src/new.ts${z}` +
      `:100644 000000 ccccccc 0000000 D${z}src/gone.ts${z}` +
      `:000000 100644 0000000 0000000 A${z}src/added.ts${z}` +
      `:160000 160000 ddddddd 0000000 M${z}vendor/sub${z}`;
    expect(parseRawDiff(raw)).toEqual([
      { path: 'src/a.ts', status: 'modified', previousPath: null, baseOid: 'aaaaaaa' },
      { path: 'src/new.ts', status: 'renamed', previousPath: 'src/old.ts', baseOid: 'bbbbbbb' },
      { path: 'src/gone.ts', status: 'deleted', previousPath: null, baseOid: 'ccccccc' },
      { path: 'src/added.ts', status: 'added', previousPath: null, baseOid: null },
    ]);
  });

  it('handles a repo without commits, then edits, renames (staged and not), deletions, untracked and ignored files', async () => {
    const repo = tempDir('pacto-git-');
    try {
      gitInit(repo);
      write(repo, 'src/api.ts', API);
      write(repo, 'notes.md', '# notas\n');
      git(repo, 'add', 'src/api.ts');
      const fresh = await workingCopy(repo);
      expect(fresh.head).toBeNull();
      expect(fresh.branch).toBe('main');
      expect(fresh.changes.map((c) => [c.path, c.status])).toEqual([
        ['notes.md', 'added'],
        ['src/api.ts', 'added'],
      ]);

      write(repo, '.gitignore', 'dist/\n*.log\n');
      write(repo, 'src/keep.ts', 'export const keep = 1;\n');
      write(repo, 'src/moved.ts', 'export const moved = 1;\n');
      write(repo, 'src/staged-move.ts', 'export const staged = 1;\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');

      write(repo, 'src/api.ts', API.replace('id: string): User', 'id: number): User'));
      renameSync(join(repo, 'src/moved.ts'), join(repo, 'src/renamed.ts'));
      git(repo, 'mv', 'src/staged-move.ts', 'src/staged-new.ts');
      rmSync(join(repo, 'src/keep.ts'));
      write(repo, 'src/new.ts', 'export const n = 1;\n');
      write(repo, 'dist/bundle.js', 'ignored');
      write(repo, 'debug.log', 'ignored');

      const wc = await workingCopy(repo);
      expect(wc.head).toMatch(/^[0-9a-f]{40}$/);
      expect(wc.changes.map((c) => [c.path, c.status, c.previousPath])).toEqual([
        ['src/api.ts', 'modified', null],
        ['src/keep.ts', 'deleted', null],
        ['src/new.ts', 'added', null],
        ['src/renamed.ts', 'renamed', 'src/moved.ts'],
        ['src/staged-new.ts', 'renamed', 'src/staged-move.ts'],
      ]);
    } finally {
      rmrf(repo);
    }
  });
});

describe('RadarSnapshotter', () => {
  it('reports symbols (never content) and keeps the last clean analysis of a half-typed file', async () => {
    const repo = tempDir('pacto-snap-');
    try {
      gitInit(repo);
      write(repo, 'src/api.ts', API);
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');
      const snapper = new RadarSnapshotter(repo, extractor);

      write(repo, 'src/api.ts', API.replace('id: string): User', 'id: number): User'));
      const clean = await snapper.snapshot();
      const file = clean.files[0]!;
      expect(file).toMatchObject({
        path: 'src/api.ts',
        status: 'modified',
        language: 'typescript',
      });
      expect(file.symbols.map((s) => [s.name, s.change, s.signatureChanged])).toEqual([
        ['getUser', 'modified', true],
      ]);
      const json = JSON.stringify(clean);
      expect(json).not.toContain('return { id }');
      expect(json).not.toContain('id: number');

      // Half-typed: the parse has errors, so the previous clean analysis stays.
      write(
        repo,
        'src/api.ts',
        `${API.replace('id: string): User', 'id: number): User')}\nexport function half(`,
      );
      const half = await snapper.snapshot();
      expect(half.files[0]).toEqual(file);

      // A brand-new file that never parsed cleanly is reported without symbols.
      write(repo, 'src/wip.ts', 'export function wip( {');
      const wip = (await snapper.snapshot()).files.find((f) => f.path === 'src/wip.ts');
      expect(wip).toMatchObject({ language: 'typescript', symbols: [] });

      // Non TS/JS files are listed without analysis.
      write(repo, 'README.md', '# hola\n');
      const md = (await snapper.snapshot()).files.find((f) => f.path === 'README.md');
      expect(md).toEqual({
        path: 'README.md',
        status: 'added',
        previousPath: null,
        language: null,
        symbols: [],
        imports: [],
      });

      for (const f of (await snapper.snapshot()).files)
        expect(RadarReport.shape.files.element.safeParse(f).success).toBe(true);
    } finally {
      rmrf(repo);
    }
  });
});

describe('PactoConnection backoff', () => {
  it('grows exponentially with jitter and is capped', () => {
    const c = new PactoConnection({
      server: 'http://x',
      token: 'pm_xxxxxxxxxx',
      onFrame: () => undefined,
      random: () => 1,
      backoff: { baseMs: 500, capMs: 30_000 },
    });
    expect([0, 1, 2, 3, 10].map((n) => c.delayFor(n))).toEqual([500, 1000, 2000, 4000, 30_000]);
    const low = new PactoConnection({
      server: 'http://x',
      token: 'pm_xxxxxxxxxx',
      onFrame: () => undefined,
      random: () => 0,
    });
    expect(low.delayFor(3)).toBe(2000);
  });
});

describe('daemon end to end', () => {
  const rec = newRadarRecorder();
  let dir: string;

  afterAll(() => rmrf(dir));

  it('streams snapshots, prints what concerns me, survives a server restart and never sends content', async () => {
    dir = tempDir('pacto-daemon-srv-');
    rec.alerts = (auth) => [fakeAlert(auth, { title: 'Choque en getUser' })];
    let server = await startTestServer({ dir, modules: [fakeRadarModule(rec)] });
    const port = server.port;
    const team = await setupTeam(server, { git: true });
    write(team.repo, 'src/api.ts', API);
    git(team.repo, 'add', '.');
    git(team.repo, 'commit', '-q', '-m', 'base');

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
      await waitFor(() => lines.some((l) => l.includes('Conectado a la room "Hackatón" como Ana')));

      write(team.repo, 'src/api.ts', API.replace('id: string): User', 'id: number): User'));
      const report = await waitFor(() =>
        rec.reports.find((r) =>
          r.files.some((f) => f.path === 'src/api.ts' && f.symbols.length > 0),
        ),
      );
      expect(report.clientId).toBe(daemon.clientId);
      expect(report.baseCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(report.branch).toBe('main');
      const wire = JSON.stringify(rec.reports);
      expect(wire).not.toContain('return { id }');
      expect(wire).not.toContain('pm_');
      await waitFor(() => lines.some((l) => l.includes('[alerta aviso] Choque en getUser')));

      // Unchanged snapshot: nothing new is sent.
      const count = rec.reports.length;
      await daemon.scanNow();
      expect(rec.reports.length).toBe(count);

      // A message from a teammate is printed.
      await team.betoAgent.call('sendMessage', {
        body: { to: { kind: 'broadcast' }, body: 'subo la API a las 18h' },
      });
      await waitFor(() =>
        lines.some((l) => l.includes('[mensaje] Back (codex) de Beto: subo la API a las 18h')),
      );

      // Server restart on the same port and database: the daemon reconnects and resends.
      await server.stop();
      await waitFor(() => lines.some((l) => l.includes('Conexión perdida')));
      server = await startTestServer({ dir, port, modules: [fakeRadarModule(rec)] });
      await waitFor(() => lines.some((l) => l.includes('Reconectado')), 15_000);
      await waitFor(() => rec.reports.length > count, 15_000);

      // Commits change the working set without file edits.
      git(team.repo, 'commit', '-qam', 'api');
      await waitFor(() => rec.reports[rec.reports.length - 1]!.files.length === 0, 15_000);
    } finally {
      await daemon.stop();
      await server.stop();
      rmrf(team.repo);
      rmrf(team.home);
    }
  });

  it('attributes the working set to the agent that edited it, with strictly increasing generatedAt', async () => {
    const srv = await startTestServer({ modules: [fakeRadarModule(rec)] });
    const team = await setupTeam(srv, { git: true });
    write(team.repo, 'src/api/users.ts', 'export function getUser(id: string) {}\n');
    git(team.repo, 'add', '.');
    git(team.repo, 'commit', '-q', '-m', 'base');
    const lines: string[] = [];
    const daemon = await startDaemon({
      project: loadProject(team.repo, team.env)!,
      log: (l) => lines.push(l),
      debounceMs: 50,
      extractor,
    });
    const mine = () => rec.reports.filter((r) => r.clientId === daemon.clientId);
    try {
      await daemon.ready;
      await waitFor(() => lines.some((l) => l.includes('Conectado')));

      // A human edit with no agent session: no author.
      write(team.repo, 'notes.md', '# notas\n');
      await waitFor(() => mine().some((r) => r.files.some((f) => f.path === 'notes.md')));
      expect(mine().at(-1)!.agentId).toBeNull();

      // Claude Code edits through the hooks: the working set is now that agent's.
      const session = 'sess-attrib-1';
      const deps = hookDeps(team.env);
      await runHook(
        'session-start',
        fixture('session-start.startup.json', { repo: team.repo, session }),
        deps,
      );
      write(team.repo, 'src/api/users.ts', 'export function getUser(id: number) {}\n');
      await runHook(
        'post-tool-use',
        fixture('post-tool-use.write.json', { repo: team.repo, session }),
        deps,
      );
      const agentId = loadSession(team.home, team.roomId, session)!.agentId;
      await waitFor(() => mine().some((r) => r.agentId === agentId));

      // The server no longer knows that agent: the daemon reports without it.
      rec.unknownAgents.add(agentId);
      write(team.repo, 'todo.md', '- revisar\n');
      await waitFor(() =>
        mine().some(
          (r) => r.agentId === null && r.files.some((f) => f.path === 'src/api/users.ts'),
        ),
      );

      const stamps = mine().map((r) => r.generatedAt);
      for (let i = 1; i < stamps.length; i++) expect(stamps[i]).toBeGreaterThan(stamps[i - 1]!);
    } finally {
      await daemon.stop();
      await srv.stop();
      rmrf(srv.dir);
      rmrf(team.repo);
      rmrf(team.home);
    }
  });

  it('logs once and keeps watching when the server has no radar module', async () => {
    const bare = await startTestServer();
    const team = await setupTeam(bare, { git: true });
    const lines: string[] = [];
    const daemon = await startDaemon({
      project: loadProject(team.repo, team.env)!,
      log: (l) => lines.push(l),
      debounceMs: 50,
      extractor,
    });
    try {
      await daemon.ready;
      writeFileSync(join(team.repo, 'a.ts'), 'export const a = 1;\n');
      await waitFor(() => lines.some((l) => l.includes('no tiene el radar habilitado')));
      writeFileSync(join(team.repo, 'b.ts'), 'export const b = 1;\n');
      await daemon.scanNow();
      await new Promise((r) => setTimeout(r, 200));
      expect(lines.filter((l) => l.includes('no tiene el radar habilitado'))).toHaveLength(1);
    } finally {
      await daemon.stop();
      await bare.stop();
      rmrf(bare.dir);
      rmrf(team.repo);
      rmrf(team.home);
    }
  });
});
