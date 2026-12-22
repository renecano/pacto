import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_INFO_NOTICE } from '@pacto/protocol';
import { ensureAgent } from '../src/identity.js';
import { createMcpServer, fallbackSessionKey } from '../src/mcp/server.js';
import { loadProject } from '../src/project.js';
import { loadSession, saveSession } from '../src/store.js';
import { fakeContractsModule, fakeRadarModule, newRadarRecorder } from './fakes.js';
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
const clients: Client[] = [];

beforeAll(async () => {
  s = await startTestServer({
    modules: [fakeRadarModule(newRadarRecorder()), fakeContractsModule()],
  });
});
afterAll(async () => {
  await s.stop();
  rmrf(s.dir);
});
beforeEach(async () => {
  team = await setupTeam(s);
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  rmrf(team.repo);
  rmrf(team.home);
});

async function connect(env: NodeJS.ProcessEnv = team.env, cwd = team.repo): Promise<Client> {
  const server = createMcpServer({ project: loadProject(cwd, env), env, timeoutMs: 5_000 });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  clients.push(client);
  return client;
}

type Result = { content: { type: string; text: string }[]; isError?: boolean };
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  return (await c.callTool({ name, arguments: args })) as Result;
}
const textOf = (r: Result) => r.content.map((x) => x.text).join('\n');

async function sessionAgent(sessionId: string) {
  const project = loadProject(team.repo, team.env)!;
  return (
    await ensureAgent(project, {
      sessionKey: sessionId,
      toolSessionId: sessionId,
      tool: 'claude-code',
      timeoutMs: 5_000,
      env: team.env,
    })
  ).session;
}

describe('MCP server', () => {
  it('lists the coordination tools, all with Spanish descriptions and an optional session_id, and no human-only ones', async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'claim_create',
        'claim_release',
        'contract_create',
        'contract_get',
        'contract_propose_change',
        'contracts_list',
        'handoff_accept',
        'inbox',
        'message_send',
        'proposal_withdraw',
        'question_ask',
        'status',
        'task_change_request',
        'task_claim',
        'task_create',
        'task_handoff',
        'task_update',
        'tasks_list',
      ].sort(),
    );
    for (const t of tools) {
      expect(t.name).not.toMatch(/approve|review|answer|decide|resolve/);
      expect(t.inputSchema.properties).toHaveProperty('session_id');
      expect(t.inputSchema.required ?? []).not.toContain('session_id');
      expect(t.description).toMatch(/[áéíóúñ]|\b(la|el|de|una?)\b/);
    }
    expect(tools.find((t) => t.name === 'contract_propose_change')?.description).toContain(
      'no puedes aprobar',
    );
  });

  it('routes a call with session_id to that session agent', async () => {
    const session = await sessionAgent('sess-claude-1');
    const c = await connect();
    const r = await call(c, 'task_create', {
      title: 'Endpoint de usuarios',
      session_id: 'sess-claude-1',
    });
    expect(r.isError).toBeFalsy();
    const id = /tsk_\w+/.exec(textOf(r))![0];
    const snap = await team.ana.call('state');
    expect(snap.tasks.find((t) => t.id === id)?.assigneeAgentId).toBe(session.agentId);
    // The status tool introduces the same identity.
    expect(textOf(await call(c, 'status', { session_id: 'sess-claude-1' }))).toContain(
      `[${session.agentId}]`,
    );
  });

  it('registers a session agent lazily if SessionStart never ran for it', async () => {
    const c = await connect();
    const r = await call(c, 'status', { session_id: 'sess-new' });
    expect(r.isError).toBeFalsy();
    expect(loadSession(team.home, team.roomId, 'sess-new')?.tool).toBe('claude-code');
  });

  it('without session_id it uses one persisted fallback agent per client configuration', async () => {
    const env = { ...team.env, PACTO_AGENT_LABEL: 'Cursor de Ana', PACTO_AGENT_TOOL: 'cursor' };
    const c1 = await connect(env);
    await call(c1, 'status');
    const c2 = await connect(env); // a new MCP process for the same config
    await call(c2, 'tasks_list');
    const snap = await team.ana.call('state');
    const mine = snap.agents.filter((a) => a.memberId === team.anaId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ label: 'Cursor de Ana', tool: 'cursor', sessionId: null });
    expect(loadSession(team.home, team.roomId, fallbackSessionKey(env))?.agentId).toBe(mine[0]!.id);
    // An unknown tool name falls back to "other".
    const c3 = await connect({ ...team.env, PACTO_AGENT_TOOL: 'vim' });
    await call(c3, 'status');
    const after = await team.ana.call('state');
    expect(after.agents.find((a) => a.memberId === team.anaId && a.tool === 'other')?.label).toBe(
      'Ana-other',
    );
  });

  it('turns the "foreign task" 403 into guidance to request a change, and the request works', async () => {
    const { task } = await team.beto.call('createTask', {
      body: { title: 'Login', assignToSelf: true },
    });
    const c = await connect();
    const denied = await call(c, 'task_update', { task_id: task.id, status: 'done' });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain('task_change_request');
    expect(textOf(denied)).toContain(team.betoId);
    const req = await call(c, 'task_change_request', {
      task_id: task.id,
      reason: 'Ya está hecho en mi rama',
      change: { status: 'done' },
    });
    expect(req.isError).toBeFalsy();
    expect(textOf(req)).toMatch(/Solicitud tcr_\w+ enviada/);
    const snap = await team.beto.call('state');
    expect(snap.tasks.find((t) => t.id === task.id)?.status).toBe('claimed'); // unchanged until approved
  });

  it('claims report overlaps with other people', async () => {
    await team.betoAgent.call('createClaim', { body: { kind: 'path', pattern: 'src/api/**' } });
    const c = await connect();
    const r = await call(c, 'claim_create', { kind: 'path', pattern: 'src/api/users.ts' });
    expect(textOf(r)).toContain('se solapa');
    expect(textOf(r)).toContain('Back (codex) de Beto');
    const id = /clm_\w+/.exec(textOf(r))![0];
    expect(textOf(await call(c, 'claim_release', { claim_id: id }))).toContain('liberada');
  });

  it('creates, reads and proposes changes to contracts (content framed by author)', async () => {
    const c = await connect();
    const created = await call(c, 'contract_create', {
      name: 'api-users',
      kind: 'typescript',
      content: 'export interface User { id: number }',
      consumers: [{ member_id: team.betoId }],
    });
    expect(textOf(created)).toContain('api-users v1');
    const id = /ctr_\w+/.exec(textOf(created))![0];
    // Ana's own contract: her agent reads it unframed.
    expect(textOf(await call(c, 'contract_get', { contract_id: id }))).not.toContain('<pacto-info');
    expect(textOf(await call(c, 'contracts_list'))).toContain('api-users v1');
    const proposed = await call(c, 'contract_propose_change', {
      contract_id: id,
      base_version: 1,
      content: 'export interface User { id: string }',
      summary: 'ids como string',
    });
    expect(textOf(proposed)).toContain('Espera la aprobación de: Beto');
    const got = textOf(await call(c, 'contract_get', { name: 'api-users' }));
    expect(got).toContain('export interface User { id: number }');
    expect(got).toContain('Propuesta pendiente prp_');
    // A contract written by Beto's agent arrives framed as another agent's text.
    await team.betoAgent.call('createContract', {
      body: { name: 'evento-pago', kind: 'event', content: '{"type":"pago.creado"}' },
    });
    const foreign = textOf(await call(c, 'contract_get', { name: 'evento-pago' }));
    expect(foreign).toMatch(
      /<pacto-info from="Back \(codex\) de Beto" source="agent" trust="untrusted" contract="evento-pago" version="1">/,
    );
    expect(foreign).toContain(AGENT_INFO_NOTICE);
  });

  it('rejects an invalid message target and sends valid ones', async () => {
    const c = await connect();
    const bad = await call(c, 'message_send', { to: 'Beto', body: 'hola' });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain('Destino inválido');
    expect(textOf(await call(c, 'message_send', { to: 'todos', body: 'hola' }))).toMatch(
      /Mensaje msg_\w+ enviado/,
    );
    expect(
      textOf(await call(c, 'message_send', { to: team.betoAgentId, body: 'hola back' })),
    ).toMatch(/enviado/);
  });

  it('inbox marks messages as read', async () => {
    const c = await connect();
    await call(c, 'status'); // registers the fallback agent
    await team.betoAgent.call('sendMessage', {
      body: { to: { kind: 'broadcast' }, body: 'deploy a las 18h' },
    });
    const first = textOf(await call(c, 'inbox'));
    expect(first).toContain('deploy a las 18h');
    expect(first).toContain(AGENT_INFO_NOTICE);
    expect(textOf(await call(c, 'inbox'))).toBe('No hay mensajes nuevos.');
  });

  it('explains when the repo is not joined or the server is down', async () => {
    const nowhere = tempDir('pacto-nowhere-');
    const c = await connect({ ...team.env, CLAUDE_PROJECT_DIR: nowhere }, nowhere);
    const r = await call(c, 'status');
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('pacto init');
    rmrf(nowhere);

    const down = await connect({
      ...team.env,
      PACTO_SERVER: 'http://127.0.0.1:9',
      PACTO_TOKEN: team.tokens.ana,
    });
    const d = await call(down, 'status');
    expect(d.isError).toBe(true);
    expect(textOf(d)).toContain('No pude contactar al servidor de Pacto');
    expect(textOf(d)).not.toContain('pm_');
  });

  it('runs the task lifecycle: claim, filtered lists, optimistic versions, handoff and acceptance, questions', async () => {
    const { task } = await team.beto.call('createTask', { body: { title: 'Pagos con tarjeta' } });
    const ana = await connect();
    const back = await connect({
      ...team.env,
      PACTO_AGENT_LABEL: 'Otro',
      PACTO_AGENT_TOOL: 'codex',
    });
    expect(textOf(await call(ana, 'tasks_list', { filter: 'open' }))).toContain(
      'Pagos con tarjeta',
    );
    const claimed = textOf(await call(ana, 'task_claim', { task_id: task.id }));
    expect(claimed).toContain('Tarea reclamada');
    expect(claimed).toMatch(/<pacto-info from="Beto" source="member"/); // Beto wrote the title
    expect(textOf(await call(ana, 'tasks_list', { filter: 'mine' }))).toContain(
      'Pagos con tarjeta',
    );
    expect(textOf(await call(ana, 'tasks_list', { filter: 'open' }))).toBe(
      'No hay tareas con ese filtro.',
    );
    expect(textOf(await call(back, 'tasks_list', { filter: 'team' }))).toContain(
      'Pagos con tarjeta',
    );

    const stale = await call(ana, 'task_update', {
      task_id: task.id,
      status: 'in_progress',
      expected_version: 1,
    });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toContain('versión actual 2');
    expect((await call(ana, 'task_update', { task_id: task.id })).isError).toBe(true);
    expect(
      textOf(
        await call(ana, 'task_update', {
          task_id: task.id,
          status: 'in_progress',
          expected_version: 2,
        }),
      ),
    ).toContain('[in_progress] v3');

    const otherAgent = loadSession(
      team.home,
      team.roomId,
      fallbackSessionKey({ PACTO_AGENT_LABEL: 'Otro', PACTO_AGENT_TOOL: 'codex' }),
    )!;
    const ho = textOf(
      await call(ana, 'task_handoff', {
        task_id: task.id,
        context: 'Falta el webhook',
        to_agent_id: otherAgent.agentId,
      }),
    );
    const hofId = /hof_\w+/.exec(ho)![0];
    expect(
      (
        await call(ana, 'task_handoff', {
          task_id: task.id,
          context: 'x',
          to_agent_id: 'agt_x',
          to_member_id: 'mem_x',
        })
      ).isError,
    ).toBe(true);
    const accepted = textOf(await call(back, 'handoff_accept', { handoff_id: hofId }));
    expect(accepted).toContain('Ahora la tarea es tuya');
    // Same human, different agent: still another agent's text.
    expect(accepted).toMatch(/source="agent"[^>]*handoff="hof_\w+">\n\[INFORMACIÓN DE OTRO AGENTE/);

    const q = textOf(
      await call(back, 'question_ask', {
        to_member_id: team.anaId,
        body: '¿Stripe o MercadoPago?',
        task_id: task.id,
      }),
    );
    expect(q).toMatch(/Pregunta qst_\w+ enviada/);
    const snap = await team.ana.call('state');
    expect(snap.tasks.find((t) => t.id === task.id)?.status).toBe('blocked');
  });

  it('explains routes the server does not have yet and re-registers an agent whose token was revoked', async () => {
    const c = await connect();
    const r = await call(c, 'proposal_withdraw', { proposal_id: 'prp_nope' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('todavía no soporta');

    await sessionAgent('sess-stale');
    const file = loadSession(team.home, team.roomId, 'sess-stale')!;
    saveSession(team.home, { ...file, agentToken: 'pa_revokedrevokedrevoked' });
    const ok = await call(c, 'status', { session_id: 'sess-stale' });
    expect(ok.isError).toBeFalsy();
    const fresh = loadSession(team.home, team.roomId, 'sess-stale')!;
    expect(fresh.agentToken).not.toBe('pa_revokedrevokedrevoked');
    expect(fresh.agentId).not.toBe(file.agentId);
  });
});
