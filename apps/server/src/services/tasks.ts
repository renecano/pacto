import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  AnswerQuestionRequest,
  AskQuestionRequest,
  CreateTaskRequest,
  DecideTaskChangeRequest,
  Handoff,
  HandoffRequest,
  Message,
  Question,
  RequestTaskChangeRequest,
  Task,
  TaskChange,
  TaskChangeRequest,
  UpdateTaskRequest,
} from '@pacto/protocol';
import type { AuthCtx, Core, Writer } from '../core.js';
import { toHandoff, toQuestion, toTask, toTaskChangeRequest } from '../db/mappers.js';
import { agents, handoffs, messages, questions, taskChangeRequests, tasks } from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound, versionMismatch } from '../errors.js';
import { newId } from '../ids.js';
import { getAgent, getMember, getTask } from './lookup.js';

// ---------------------------------------------------------------------------
// Ownership: who must approve a change to a task
// ---------------------------------------------------------------------------

/**
 * The human a task belongs to: its assignee's member or, if unassigned, the
 * member who created it. An agent may change a task directly only if that
 * human is its own; otherwise it must file a change request that the owner
 * approves.
 */
export function taskOwnerMember(task: Task): string | null {
  if (task.assigneeMemberId) return task.assigneeMemberId;
  if (task.createdBy.kind === 'system') return null;
  return task.createdBy.memberId;
}

function agentMayChange(auth: AuthCtx, task: Task): boolean {
  if (!auth.agent) return true;
  const owner = taskOwnerMember(task);
  return owner === null || owner === auth.member.id;
}

function denyForeignChange(task: Task): never {
  throw forbidden(
    "this task belongs to another member's work: file a change request (POST /api/task-changes) for its human to approve",
    { taskId: task.id, approverMemberId: taskOwnerMember(task), hint: 'request_task_change' },
  );
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

async function validateDependsOn(w: Writer, taskId: string | null, dependsOn: string[]) {
  const unique = [...new Set(dependsOn)];
  if (taskId && unique.includes(taskId)) throw badRequest('a task cannot depend on itself');
  const all = (await w.tx.select().from(tasks).where(eq(tasks.roomId, w.roomId))).map(toTask);
  const byId = new Map(all.map((t) => [t.id, t]));
  for (const d of unique) if (!byId.has(d)) throw badRequest(`unknown dependency ${d}`);
  if (taskId) {
    // Reject cycles: walk the dependencies of the new deps looking for taskId.
    const seen = new Set<string>();
    const stack = [...unique];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === taskId) throw badRequest('dependency cycle');
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(byId.get(id)?.dependsOn ?? []));
    }
  }
  return unique;
}

async function saveTask(w: Writer, task: Task) {
  await w.tx
    .update(tasks)
    .set({
      title: task.title,
      description: task.description,
      status: task.status,
      assigneeAgentId: task.assigneeAgentId,
      assigneeMemberId: task.assigneeMemberId,
      dependsOn: task.dependsOn,
      updatedAt: task.updatedAt,
      version: task.version,
    })
    .where(eq(tasks.id, task.id));
}

async function setAgentCurrentTask(w: Writer, agentId: string, taskId: string | null) {
  const agent = await getAgent(w.tx, w.roomId, agentId);
  if (agent.currentTaskId === taskId) return;
  await w.tx.update(agents).set({ currentTaskId: taskId }).where(eq(agents.id, agentId));
  await w.emit('agent.updated', { agent: { ...agent, currentTaskId: taskId } });
}

/** Apply a change to a task, validating references. Emits `task.updated`. */
async function applyChange(
  w: Writer,
  task: Task,
  change: TaskChange,
  opts: { humanAuthority: boolean; auth: AuthCtx },
) {
  const next: Task = { ...task };
  const changed: string[] = [];
  if (change.title !== undefined && change.title !== task.title) {
    next.title = change.title;
    changed.push('title');
  }
  if (change.description !== undefined && change.description !== task.description) {
    next.description = change.description;
    changed.push('description');
  }
  if (change.status !== undefined && change.status !== task.status) {
    next.status = change.status;
    changed.push('status');
  }
  if (change.dependsOn !== undefined) {
    const deps = await validateDependsOn(w, task.id, change.dependsOn);
    if (JSON.stringify(deps) !== JSON.stringify(task.dependsOn)) {
      next.dependsOn = deps;
      changed.push('dependsOn');
    }
  }
  if (change.assigneeAgentId !== undefined) {
    if (change.assigneeAgentId === null) {
      next.assigneeAgentId = null;
      if (change.assigneeMemberId === undefined) next.assigneeMemberId = null;
    } else {
      const agent = await getAgent(w.tx, w.roomId, change.assigneeAgentId);
      if (!opts.humanAuthority && agent.memberId !== opts.auth.member.id) {
        throw forbidden(
          "assigning work to another member's agent needs their approval: use a handoff",
        );
      }
      next.assigneeAgentId = agent.id;
      next.assigneeMemberId = agent.memberId;
    }
  }
  if (change.assigneeMemberId !== undefined && change.assigneeAgentId === undefined) {
    if (change.assigneeMemberId !== null) await getMember(w.tx, w.roomId, change.assigneeMemberId);
    if (
      !opts.humanAuthority &&
      change.assigneeMemberId !== null &&
      change.assigneeMemberId !== opts.auth.member.id
    ) {
      throw forbidden('assigning work to another member needs their approval: use a handoff');
    }
    next.assigneeMemberId = change.assigneeMemberId;
    next.assigneeAgentId = null;
  }
  if (
    next.assigneeAgentId !== task.assigneeAgentId ||
    next.assigneeMemberId !== task.assigneeMemberId
  ) {
    changed.push('assignee');
  }
  if (changed.length === 0) return task;
  next.version = task.version + 1;
  next.updatedAt = w.now;
  await saveTask(w, next);
  await w.emit('task.updated', { task: next, changed });
  if (task.assigneeAgentId && task.assigneeAgentId !== next.assigneeAgentId) {
    await setAgentCurrentTaskIf(w, task.assigneeAgentId, task.id, null);
  }
  return next;
}

async function setAgentCurrentTaskIf(
  w: Writer,
  agentId: string,
  ifTaskId: string,
  to: string | null,
) {
  const agent = await getAgent(w.tx, w.roomId, agentId);
  if (agent.currentTaskId === ifTaskId) await setAgentCurrentTask(w, agentId, to);
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export async function createTask(
  core: Core,
  auth: AuthCtx,
  input: z.output<typeof CreateTaskRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const dependsOn = await validateDependsOn(w, null, input.dependsOn ?? []);
    const self = input.assignToSelf === true;
    const task: Task = {
      id: newId('task'),
      roomId: auth.room.id,
      title: input.title,
      description: input.description ?? '',
      status: self ? 'claimed' : 'open',
      assigneeAgentId: self ? (auth.agent?.id ?? null) : null,
      assigneeMemberId: self ? auth.member.id : null,
      dependsOn,
      createdBy: auth.actor,
      createdAt: w.now,
      updatedAt: w.now,
      version: 1,
    };
    await w.tx.insert(tasks).values(task);
    await w.emit('task.created', { task });
    if (self && auth.agent) await setAgentCurrentTask(w, auth.agent.id, task.id);
    return { task };
  });
}

export async function updateTask(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof UpdateTaskRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const task = await getTask(w.tx, auth.room.id, id);
    if (input.expectedVersion !== undefined && input.expectedVersion !== task.version) {
      throw versionMismatch(task.version);
    }
    if (!agentMayChange(auth, task)) denyForeignChange(task);
    const { expectedVersion: _ignored, ...change } = input;
    const next = await applyChange(w, task, change, { humanAuthority: !auth.agent, auth });
    return { task: next };
  });
}

export async function claimTask(core: Core, auth: AuthCtx, id: string) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const task = await getTask(w.tx, auth.room.id, id);
    if (task.status === 'done' || task.status === 'cancelled') {
      throw conflict(`task is ${task.status}`);
    }
    const mine =
      task.assigneeMemberId === auth.member.id &&
      (task.assigneeAgentId === null || task.assigneeAgentId === auth.agent?.id);
    const free = task.assigneeMemberId === null && task.assigneeAgentId === null;
    if (!free && !mine) {
      throw conflict('task is already assigned to someone else', {
        assigneeAgentId: task.assigneeAgentId,
        assigneeMemberId: task.assigneeMemberId,
      });
    }
    const next: Task = {
      ...task,
      assigneeAgentId: auth.agent?.id ?? null,
      assigneeMemberId: auth.member.id,
      status: task.status === 'open' ? 'claimed' : task.status,
      version: task.version + 1,
      updatedAt: w.now,
    };
    await saveTask(w, next);
    await w.emit('task.updated', { task: next, changed: ['assignee', 'status'] });
    if (auth.agent) await setAgentCurrentTask(w, auth.agent.id, task.id);
    return { task: next };
  });
}

// ---------------------------------------------------------------------------
// Handoffs
// ---------------------------------------------------------------------------

export async function handoffTask(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof HandoffRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const task = await getTask(w.tx, auth.room.id, id);
    if (task.assigneeMemberId && task.assigneeMemberId !== auth.member.id) {
      throw forbidden('only the current assignee can hand this task off');
    }
    let toAgentId: string | null = null;
    let toMemberId: string | null = null;
    if (input.toAgentId) {
      const a = await getAgent(w.tx, auth.room.id, input.toAgentId);
      toAgentId = a.id;
      toMemberId = a.memberId;
    } else if (input.toMemberId) {
      toMemberId = (await getMember(w.tx, auth.room.id, input.toMemberId)).id;
    }
    const handoff: Handoff = {
      id: newId('handoff'),
      roomId: auth.room.id,
      taskId: task.id,
      from: auth.actor,
      toAgentId: input.toAgentId ? toAgentId : null,
      toMemberId: input.toAgentId ? null : toMemberId,
      context: input.context,
      createdAt: w.now,
      acceptedAt: null,
      acceptedBy: null,
    };
    const next: Task = {
      ...task,
      status: 'open',
      assigneeAgentId: toAgentId,
      assigneeMemberId: toMemberId,
      version: task.version + 1,
      updatedAt: w.now,
    };
    await w.tx.insert(handoffs).values(handoff);
    await saveTask(w, next);
    await w.emit('task.handoff', { handoff, task: next });
    if (task.assigneeAgentId) await setAgentCurrentTaskIf(w, task.assigneeAgentId, task.id, null);
    return { handoff, task: next };
  });
}

export async function acceptHandoff(core: Core, auth: AuthCtx, id: string) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const [row] = await w.tx
      .select()
      .from(handoffs)
      .where(and(eq(handoffs.roomId, auth.room.id), eq(handoffs.id, id)));
    if (!row) throw notFound(`handoff ${id}`);
    const handoff = toHandoff(row);
    if (handoff.acceptedAt !== null) throw conflict('handoff already accepted');
    if (handoff.toAgentId) {
      const target = await getAgent(w.tx, auth.room.id, handoff.toAgentId);
      const ok = auth.agent ? auth.agent.id === target.id : auth.member.id === target.memberId;
      if (!ok) throw forbidden('this handoff is addressed to another agent');
    } else if (handoff.toMemberId && handoff.toMemberId !== auth.member.id) {
      throw forbidden('this handoff is addressed to another member');
    }
    const task = await getTask(w.tx, auth.room.id, handoff.taskId);
    const accepted: Handoff = { ...handoff, acceptedAt: w.now, acceptedBy: auth.actor };
    const next: Task = {
      ...task,
      status: 'claimed',
      assigneeAgentId: auth.agent?.id ?? null,
      assigneeMemberId: auth.member.id,
      version: task.version + 1,
      updatedAt: w.now,
    };
    await w.tx
      .update(handoffs)
      .set({ acceptedAt: accepted.acceptedAt, acceptedBy: accepted.acceptedBy })
      .where(eq(handoffs.id, id));
    await saveTask(w, next);
    await w.emit('handoff.accepted', { handoff: accepted, task: next });
    if (auth.agent) await setAgentCurrentTask(w, auth.agent.id, task.id);
    return { handoff: accepted, task: next };
  });
}

// ---------------------------------------------------------------------------
// Blocking questions to a human
// ---------------------------------------------------------------------------

export async function askQuestion(
  core: Core,
  auth: AuthCtx,
  input: z.output<typeof AskQuestionRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    await getMember(w.tx, auth.room.id, input.toMemberId);
    let task: Task | null = null;
    if (input.taskId) task = await getTask(w.tx, auth.room.id, input.taskId);
    const question: Question = {
      id: newId('question'),
      roomId: auth.room.id,
      taskId: task?.id ?? null,
      askedBy: auth.actor,
      toMemberId: input.toMemberId,
      body: input.body,
      status: 'open',
      answer: null,
      answeredAt: null,
      createdAt: w.now,
    };
    await w.tx.insert(questions).values(question);
    await w.emit('question.asked', { question });
    // Only the task's own side can mark it blocked.
    if (task && agentMayChange(auth, task) && task.status !== 'blocked' && task.status !== 'done') {
      await applyChange(w, task, { status: 'blocked' }, { humanAuthority: false, auth });
    }
    return { question };
  });
}

export async function answerQuestion(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof AnswerQuestionRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const [row] = await w.tx
      .select()
      .from(questions)
      .where(and(eq(questions.roomId, auth.room.id), eq(questions.id, id)));
    if (!row) throw notFound(`question ${id}`);
    const q = toQuestion(row);
    if (q.toMemberId !== auth.member.id)
      throw forbidden('this question is addressed to another member');
    if (q.status === 'answered') throw conflict('question already answered');
    const answered: Question = {
      ...q,
      status: 'answered',
      answer: input.answer,
      answeredAt: w.now,
    };
    await w.tx
      .update(questions)
      .set({ status: 'answered', answer: input.answer, answeredAt: w.now })
      .where(eq(questions.id, id));
    await w.emit('question.answered', { question: answered });
    if (q.taskId) {
      const task = await getTask(w.tx, auth.room.id, q.taskId);
      const stillOpen = await w.tx
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.taskId, q.taskId), eq(questions.status, 'open')));
      if (task.status === 'blocked' && stillOpen.length === 0) {
        await applyChange(w, task, { status: 'in_progress' }, { humanAuthority: true, auth });
      }
    }
    return { question: answered };
  });
}

// ---------------------------------------------------------------------------
// Change requests on someone else's task (human approval)
// ---------------------------------------------------------------------------

export async function requestTaskChange(
  core: Core,
  auth: AuthCtx,
  input: z.output<typeof RequestTaskChangeRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const task = await getTask(w.tx, auth.room.id, input.taskId);
    const approver = taskOwnerMember(task);
    if (!approver)
      throw badRequest('this task has no owner to approve a change; update it directly');
    if (approver === auth.member.id) {
      throw badRequest('this task is already yours: update it directly');
    }
    const request: TaskChangeRequest = {
      id: newId('taskChange'),
      roomId: auth.room.id,
      taskId: task.id,
      requestedBy: auth.actor,
      approverMemberId: approver,
      change: input.change,
      reason: input.reason,
      status: 'pending',
      decidedAt: null,
      createdAt: w.now,
    };
    await w.tx.insert(taskChangeRequests).values(request);
    await w.emit('task_change.requested', { request });
    // Tell the approving human, as a direct message linked to the request.
    await insertMessage(w, {
      from: auth.actor,
      to: { kind: 'member', memberId: approver },
      threadId: null,
      body: `Solicitud de cambio en la tarea "${task.title}": ${input.reason}`,
      taskChangeRequestId: request.id,
    });
    return { request, task: null };
  });
}

export async function decideTaskChange(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof DecideTaskChangeRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const [row] = await w.tx
      .select()
      .from(taskChangeRequests)
      .where(and(eq(taskChangeRequests.roomId, auth.room.id), eq(taskChangeRequests.id, id)));
    if (!row) throw notFound(`change request ${id}`);
    const request = toTaskChangeRequest(row);
    if (request.approverMemberId !== auth.member.id) {
      throw forbidden('only the owner of the task can decide this request');
    }
    if (request.status !== 'pending') throw conflict(`request already ${request.status}`);
    let task: Task | null = null;
    if (input.decision === 'approve') {
      const current = await getTask(w.tx, auth.room.id, request.taskId);
      task = await applyChange(w, current, request.change, { humanAuthority: true, auth });
    }
    const decided: TaskChangeRequest = {
      ...request,
      status: input.decision === 'approve' ? 'approved' : 'rejected',
      decidedAt: w.now,
    };
    await w.tx
      .update(taskChangeRequests)
      .set({ status: decided.status, decidedAt: decided.decidedAt })
      .where(eq(taskChangeRequests.id, id));
    await w.emit('task_change.resolved', { request: decided, task });
    return { request: decided, task };
  });
}

// Shared with the messages service.
export async function insertMessage(
  w: Writer,
  m: Omit<Message, 'id' | 'roomId' | 'createdAt'>,
): Promise<Message> {
  const message: Message = { ...m, id: newId('message'), roomId: w.roomId, createdAt: w.now };
  const event = await w.emit('message.sent', { message }, m.from);
  await w.tx.insert(messages).values({
    ...message,
    seq: event.seq,
    toKind: message.to.kind,
    toId:
      message.to.kind === 'agent'
        ? message.to.agentId
        : message.to.kind === 'member'
          ? message.to.memberId
          : null,
  });
  return message;
}
