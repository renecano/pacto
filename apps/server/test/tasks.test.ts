import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { apiError, setupTeam, startTestServer, type Team, type TestServer } from './helpers.js';

let s: TestServer;
let t: Team;
beforeEach(async () => {
  s = await startTestServer();
  t = await setupTeam(s);
});
afterEach(() => s.stop());

describe('tasks', () => {
  it('creates, claims and moves a task through its states', async () => {
    const { task } = await t.ana.call('createTask', {
      body: { title: 'Pantalla de login', description: 'Formulario + validación' },
    });
    expect(task).toMatchObject({ status: 'open', version: 1, assigneeAgentId: null });
    expect(task.createdBy).toEqual({ kind: 'member', memberId: t.anaId });

    const claimed = await t.anaAgent.call('claimTask', { params: { id: task.id } });
    expect(claimed.task).toMatchObject({
      status: 'claimed',
      assigneeAgentId: t.anaAgentId,
      assigneeMemberId: t.anaId,
      version: 2,
    });
    const me = await t.anaAgent.call('me');
    expect(me.agent?.currentTaskId).toBe(task.id);

    const done = await t.anaAgent.call('updateTask', {
      params: { id: task.id },
      body: { status: 'done', expectedVersion: 2 },
    });
    expect(done.task).toMatchObject({ status: 'done', version: 3 });
  });

  it('creates a task assigned to the calling agent', async () => {
    const { task } = await t.betoAgent.call('createTask', {
      body: { title: 'API', assignToSelf: true },
    });
    expect(task).toMatchObject({
      status: 'claimed',
      assigneeAgentId: t.betoAgentId,
      assigneeMemberId: t.betoId,
    });
  });

  it('rejects stale updates', async () => {
    const { task } = await t.ana.call('createTask', { body: { title: 'x' } });
    await t.ana.call('updateTask', { params: { id: task.id }, body: { title: 'y' } });
    const e = await apiError(
      t.ana.call('updateTask', {
        params: { id: task.id },
        body: { title: 'z', expectedVersion: 1 },
      }),
    );
    expect(e).toMatchObject({ status: 409, code: 'version_mismatch', details: { current: 2 } });
  });

  it('refuses to claim a task someone else holds', async () => {
    const { task } = await t.ana.call('createTask', { body: { title: 'x' } });
    await t.anaAgent.call('claimTask', { params: { id: task.id } });
    const e = await apiError(t.betoAgent.call('claimTask', { params: { id: task.id } }));
    expect(e).toMatchObject({ status: 409, code: 'conflict' });
  });

  it('validates dependencies and rejects cycles', async () => {
    const a = (await t.ana.call('createTask', { body: { title: 'A' } })).task;
    const b = (await t.ana.call('createTask', { body: { title: 'B', dependsOn: [a.id] } })).task;
    expect(b.dependsOn).toEqual([a.id]);
    const cycle = await apiError(
      t.ana.call('updateTask', { params: { id: a.id }, body: { dependsOn: [b.id] } }),
    );
    expect(cycle).toMatchObject({ status: 400, message: 'dependency cycle' });
    const self = await apiError(
      t.ana.call('updateTask', { params: { id: a.id }, body: { dependsOn: [a.id] } }),
    );
    expect(self.status).toBe(400);
    const unknown = await apiError(
      t.ana.call('createTask', { body: { title: 'C', dependsOn: ['tsk_nope'] } }),
    );
    expect(unknown.status).toBe(400);
  });
});

describe("human approval for changes to another member's task", () => {
  it('forbids an agent from changing a task that belongs to another human', async () => {
    const { task } = await t.betoAgent.call('createTask', {
      body: { title: 'API usuarios', assignToSelf: true },
    });
    const e = await apiError(
      t.anaAgent.call('updateTask', { params: { id: task.id }, body: { status: 'cancelled' } }),
    );
    expect(e).toMatchObject({
      status: 403,
      code: 'forbidden',
      details: { hint: 'request_task_change', approverMemberId: t.betoId },
    });
    // Unassigned tasks belong to their creator's human.
    const own = (await t.beto.call('createTask', { body: { title: 'Sin asignar' } })).task;
    expect(
      (
        await apiError(
          t.anaAgent.call('updateTask', { params: { id: own.id }, body: { title: 'otro' } }),
        )
      ).status,
    ).toBe(403);
  });

  it('applies the change only after that human approves', async () => {
    const { task } = await t.betoAgent.call('createTask', {
      body: { title: 'API usuarios', assignToSelf: true },
    });
    const req = await t.anaAgent.call('requestTaskChange', {
      body: {
        taskId: task.id,
        change: { description: 'Devolver fullName en vez de name' },
        reason: 'El front ya usa fullName',
      },
    });
    expect(req.request).toMatchObject({ status: 'pending', approverMemberId: t.betoId });

    // The request reaches Beto as a direct message linked to it.
    const inbox = await t.beto.call('inbox');
    const msg = inbox.messages.find((m) => m.taskChangeRequestId === req.request.id);
    expect(msg?.from).toEqual({ kind: 'agent', agentId: t.anaAgentId, memberId: t.anaId });

    // Nothing changed yet.
    const before = (await t.beto.call('state')).tasks.find((x) => x.id === task.id);
    expect(before?.description).toBe('');

    // Agents cannot decide, and neither can other humans.
    expect(
      (
        await apiError(
          t.betoAgent.call('decideTaskChange', {
            params: { id: req.request.id },
            body: { decision: 'approve' },
          }),
        )
      ).code,
    ).toBe('human_required');
    expect(
      (
        await apiError(
          t.ana.call('decideTaskChange', {
            params: { id: req.request.id },
            body: { decision: 'approve' },
          }),
        )
      ).status,
    ).toBe(403);

    const decided = await t.beto.call('decideTaskChange', {
      params: { id: req.request.id },
      body: { decision: 'approve' },
    });
    expect(decided.request.status).toBe('approved');
    expect(decided.task?.description).toBe('Devolver fullName en vez de name');
    const again = await apiError(
      t.beto.call('decideTaskChange', {
        params: { id: req.request.id },
        body: { decision: 'reject' },
      }),
    );
    expect(again.status).toBe(409);
  });

  it('leaves the task untouched when the human rejects', async () => {
    const { task } = await t.betoAgent.call('createTask', {
      body: { title: 'API', assignToSelf: true },
    });
    const req = await t.anaAgent.call('requestTaskChange', {
      body: { taskId: task.id, change: { status: 'cancelled' }, reason: 'no hace falta' },
    });
    const decided = await t.beto.call('decideTaskChange', {
      params: { id: req.request.id },
      body: { decision: 'reject' },
    });
    expect(decided).toMatchObject({ request: { status: 'rejected' }, task: null });
    expect((await t.beto.call('state')).tasks.find((x) => x.id === task.id)?.status).toBe(
      'claimed',
    );
  });

  it("does not let an agent reassign work to another member's agent directly", async () => {
    const { task } = await t.anaAgent.call('createTask', {
      body: { title: 'Mío', assignToSelf: true },
    });
    const e = await apiError(
      t.anaAgent.call('updateTask', {
        params: { id: task.id },
        body: { assigneeAgentId: t.betoAgentId },
      }),
    );
    expect(e.status).toBe(403);
  });

  it('lets humans coordinate any task directly', async () => {
    const { task } = await t.betoAgent.call('createTask', {
      body: { title: 'API', assignToSelf: true },
    });
    const r = await t.ana.call('updateTask', {
      params: { id: task.id },
      body: { title: 'API v2' },
    });
    expect(r.task.title).toBe('API v2');
    const events = (await t.ana.call('events')).events.filter((e) => e.type === 'task.updated');
    expect(events.at(-1)?.actor).toEqual({ kind: 'member', memberId: t.anaId });
  });

  it('refuses requests on your own tasks', async () => {
    const { task } = await t.anaAgent.call('createTask', {
      body: { title: 'Mío', assignToSelf: true },
    });
    const e = await apiError(
      t.anaAgent.call('requestTaskChange', {
        body: { taskId: task.id, change: { title: 'x' }, reason: 'r' },
      }),
    );
    expect(e.status).toBe(400);
  });
});

describe('handoffs', () => {
  it('hands a task to another agent with context, who accepts it', async () => {
    const { task } = await t.anaAgent.call('createTask', {
      body: { title: 'Integrar pagos', assignToSelf: true },
    });
    const h = await t.anaAgent.call('handoffTask', {
      params: { id: task.id },
      body: {
        toAgentId: t.betoAgentId,
        context: 'Falta el webhook; el cliente de Stripe está en lib/pay.ts',
      },
    });
    expect(h.task).toMatchObject({
      status: 'open',
      assigneeAgentId: t.betoAgentId,
      assigneeMemberId: t.betoId,
    });
    expect((await t.anaAgent.call('me')).agent?.currentTaskId).toBeNull();

    expect(
      (await apiError(t.anaAgent.call('acceptHandoff', { params: { id: h.handoff.id } }))).status,
    ).toBe(403);
    const acc = await t.betoAgent.call('acceptHandoff', { params: { id: h.handoff.id } });
    expect(acc.handoff.acceptedBy).toEqual({
      kind: 'agent',
      agentId: t.betoAgentId,
      memberId: t.betoId,
    });
    expect(acc.task).toMatchObject({ status: 'claimed', assigneeAgentId: t.betoAgentId });
    expect(
      (await apiError(t.betoAgent.call('acceptHandoff', { params: { id: h.handoff.id } }))).status,
    ).toBe(409);
  });

  it('only the assignee can hand off', async () => {
    const { task } = await t.betoAgent.call('createTask', {
      body: { title: 'x', assignToSelf: true },
    });
    const e = await apiError(
      t.anaAgent.call('handoffTask', { params: { id: task.id }, body: { context: 'mío' } }),
    );
    expect(e.status).toBe(403);
  });

  it('an open handoff (no target) can be accepted by anyone', async () => {
    const { task } = await t.anaAgent.call('createTask', {
      body: { title: 'x', assignToSelf: true },
    });
    const h = await t.anaAgent.call('handoffTask', {
      params: { id: task.id },
      body: { context: 'quien pueda' },
    });
    expect(h.task).toMatchObject({ assigneeAgentId: null, assigneeMemberId: null });
    const acc = await t.betoAgent.call('acceptHandoff', { params: { id: h.handoff.id } });
    expect(acc.task.assigneeAgentId).toBe(t.betoAgentId);
  });
});

describe('blocking questions', () => {
  it('blocks the task until the addressed human answers', async () => {
    const { task } = await t.anaAgent.call('createTask', {
      body: { title: 'Auth', assignToSelf: true },
    });
    const q = await t.anaAgent.call('askQuestion', {
      body: { taskId: task.id, toMemberId: t.betoId, body: '¿JWT o sesiones?' },
    });
    expect(q.question.status).toBe('open');
    expect((await t.ana.call('state')).tasks.find((x) => x.id === task.id)?.status).toBe('blocked');

    expect(
      (
        await apiError(
          t.betoAgent.call('answerQuestion', {
            params: { id: q.question.id },
            body: { answer: 'JWT' },
          }),
        )
      ).code,
    ).toBe('human_required');
    expect(
      (
        await apiError(
          t.ana.call('answerQuestion', { params: { id: q.question.id }, body: { answer: 'JWT' } }),
        )
      ).status,
    ).toBe(403);

    const a = await t.beto.call('answerQuestion', {
      params: { id: q.question.id },
      body: { answer: 'JWT' },
    });
    expect(a.question).toMatchObject({ status: 'answered', answer: 'JWT' });
    expect((await t.ana.call('state')).tasks.find((x) => x.id === task.id)?.status).toBe(
      'in_progress',
    );
  });

  it("does not block another member's task", async () => {
    const { task } = await t.betoAgent.call('createTask', {
      body: { title: 'API', assignToSelf: true },
    });
    await t.anaAgent.call('askQuestion', {
      body: { taskId: task.id, toMemberId: t.betoId, body: '¿listo?' },
    });
    expect((await t.ana.call('state')).tasks.find((x) => x.id === task.id)?.status).toBe('claimed');
  });
});
