import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { statusCommand, whoamiCommand } from '../src/commands/status.js';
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

describe('status and whoami', () => {
  it('summarize the room for the human, including what waits for their decision', async () => {
    const { task } = await team.ana.call('createTask', {
      body: { title: 'Landing', assignToSelf: true },
    });
    await team.betoAgent.call('requestTaskChange', {
      body: { taskId: task.id, change: { status: 'done' }, reason: 'ya la hice' },
    });
    await team.betoAgent.call('askQuestion', {
      body: { toMemberId: team.anaId, body: '¿Colores de marca?' },
    });
    await team.betoAgent.call('createClaim', {
      body: { kind: 'symbol', pattern: 'UserService.*' },
    });
    const lines: string[] = [];
    await statusCommand(team.repo, team.env, (l) => lines.push(l));
    const text = lines.join('\n');
    expect(text).toContain('Room "Hackatón"');
    expect(text).toContain('Ana (dueño)');
    expect(text).toContain('Back (codex, active)');
    expect(text).toContain('[reclamada] Landing · Ana');
    expect(text).toContain('symbol UserService.* · Back (codex) de Beto');
    expect(text).toContain('Esperan tu decisión (en el dashboard):');
    expect(text).toContain('¿Colores de marca?');
    expect(text).toContain('ya la hice');
    const who: string[] = [];
    await whoamiCommand(team.repo, team.env, (l) => who.push(l));
    expect(who[0]).toMatch(/^Ana \(mem_\w+, dueño\)$/);
  });

  it('explain how to fix a missing room or missing credentials', async () => {
    const nowhere = tempDir('pacto-status-');
    await expect(statusCommand(nowhere, team.env, () => undefined)).rejects.toThrow(UserError);
    await expect(
      whoamiCommand(team.repo, { ...team.env, PACTO_HOME: nowhere }, () => undefined),
    ).rejects.toThrow(/pacto init --join/);
    rmrf(nowhere);
  });
});
