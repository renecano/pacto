import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dashboardCommand, dashboardUrl } from '../src/commands/dashboard.js';
import { UserError } from '../src/errors.js';
import {
  rmrf,
  setupTeam,
  startTestServer,
  tempDir,
  type Team,
  type TestServer,
} from './helpers.js';

let s: TestServer;
let team: Team;
beforeAll(async () => {
  s = await startTestServer();
  team = await setupTeam(s);
});
afterAll(async () => {
  await s.stop();
  rmrf(s.dir);
  rmrf(team.repo);
  rmrf(team.home);
});

describe('dashboardUrl', () => {
  it('puts the token in the fragment, never in the query', () => {
    const url = new URL(dashboardUrl('https://pacto.example/', 'pm_abc'));
    expect(url.search).toBe('');
    expect(url.pathname).toBe('/');
    expect(url.hash).toBe('#token=pm_abc');
  });

  it('can start on a view, in the form the dashboard parses', () => {
    expect(dashboardUrl('http://127.0.0.1:8787', 'pm_x', 'approvals')).toBe(
      'http://127.0.0.1:8787/#/approvals&token=pm_x',
    );
  });
});

describe('pacto dashboard', () => {
  it('opens the member link without printing the token', async () => {
    const opened: string[] = [];
    const lines: string[] = [];
    await dashboardCommand(
      team.repo,
      team.env,
      (l) => lines.push(l),
      {},
      async (u) => {
        opened.push(u);
      },
    );
    expect(opened).toHaveLength(1);
    const url = new URL(opened[0]!);
    expect(`${url.protocol}//${url.host}`).toBe(new URL(s.url).origin);
    const token = /token=([^&]+)/.exec(url.hash)?.[1];
    expect(token).toMatch(/^pm_/);
    expect(lines.join('\n')).not.toContain(token!);
    expect(lines.join('\n')).toContain('como Ana');
  });

  it('prints the link only when asked, with a warning', async () => {
    const lines: string[] = [];
    await dashboardCommand(
      team.repo,
      team.env,
      (l) => lines.push(l),
      {
        print: true,
        view: 'alerts',
      },
      async () => {
        throw new Error('must not open');
      },
    );
    expect(lines[0]).toContain('no lo compartas');
    expect(lines[1]).toMatch(/\/#\/alerts&token=pm_/);
  });

  it('explains what to do when the browser cannot be opened', async () => {
    const run = dashboardCommand(
      team.repo,
      team.env,
      () => undefined,
      {},
      async () => {
        throw new Error('spawn xdg-open ENOENT');
      },
    );
    await expect(run).rejects.toThrow(UserError);
    await expect(run).rejects.toThrow(/pacto dashboard --print/);
  });

  it('rejects an unknown view and a repo without a room', async () => {
    await expect(
      dashboardCommand(
        team.repo,
        team.env,
        () => undefined,
        { view: 'nope' },
        async () => {},
      ),
    ).rejects.toThrow(/Vista desconocida/);
    const nowhere = tempDir('pacto-dashboard-');
    await expect(
      dashboardCommand(
        nowhere,
        team.env,
        () => undefined,
        {},
        async () => {},
      ),
    ).rejects.toThrow(UserError);
    rmrf(nowhere);
  });
});
