import { randomBytes } from 'node:crypto';
import {
  ID_PREFIX,
  PactoEvent,
  TOKEN_PREFIX,
  applyEvent,
  claimCovers,
  claimsOverlap,
  isClaimActive,
  type ActorRef,
  type Agent,
  type AgentTool,
  type Alert,
  type CheckEditRequest,
  type CheckEditResponse,
  type Claim,
  type Contract,
  type ContractBindings,
  type ContractConsumer,
  type ContractKind,
  type ContractVersion,
  type EditVerdictReason,
  type EventData,
  type Handoff,
  type IdKind,
  type Member,
  type MemberRole,
  type Message,
  type MessageTarget,
  type PactoEventType,
  type Proposal,
  type Question,
  type RadarReport,
  type ReviewDecision,
  type RoomSnapshot,
  type Task,
  type TaskChange,
  type TaskChangeRequest,
  type TaskStatus,
  type WorkingSet,
} from '@pacto/protocol';

/**
 * In-memory room for the mock server. Every mutation emits exactly one
 * protocol event per state change (validated with the protocol's zod schema)
 * and the state itself is folded with the protocol's own `applyEvent`, so the
 * mock and every client derive state in exactly the same way.
 *
 * Authorization mirrors the real server: human-only routes reject agents,
 * agents cannot change another human's task (they file a change request),
 * only the addressed human answers a question, only required approvers review
 * a proposal.
 */

export class MockError extends Error {
  constructor(
    readonly status: number,
    readonly code:
      | 'bad_request'
      | 'unauthorized'
      | 'forbidden'
      | 'human_required'
      | 'not_found'
      | 'conflict'
      | 'version_mismatch',
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const notFound = (what: string) => new MockError(404, 'not_found', `${what} not found`);
const forbidden = (msg: string, details?: Record<string, unknown>) =>
  new MockError(403, 'forbidden', msg, details);
const conflict = (msg: string, details?: Record<string, unknown>) =>
  new MockError(409, 'conflict', msg, details);
const badRequest = (msg: string) => new MockError(400, 'bad_request', msg);

export interface Auth {
  member: Member;
  agent: Agent | null;
  actor: ActorRef;
}

export interface EngineOptions {
  now?: () => number;
  roomName?: string;
  repo?: string | null;
}

const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomString(n: number): string {
  let out = '';
  for (const b of randomBytes(n)) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export function newId(kind: IdKind): string {
  return `${ID_PREFIX[kind]}_${randomString(14)}`;
}

function newToken(kind: keyof typeof TOKEN_PREFIX): string {
  return `${TOKEN_PREFIX[kind]}${randomBytes(32).toString('base64url')}`;
}

export class MockRoom {
  readonly now: () => number;
  private snap: RoomSnapshot;
  private readonly log: PactoEvent[] = [];
  private readonly tokens = new Map<string, { memberId: string; agentId: string | null }>();
  private readonly versions = new Map<string, ContractVersion[]>();
  /** Every proposal ever made (the snapshot keeps them all too, but this is explicit). */
  private readonly listeners = new Set<(e: PactoEvent) => void>();
  readonly inviteCode = 'PCTO-MOCK-2026';

  constructor(options: EngineOptions = {}) {
    this.now = options.now ?? Date.now;
    const room = {
      id: newId('room'),
      name: options.roomName ?? 'Hackatón Pacto',
      repo: options.repo === undefined ? 'github.com/equipo/marketplace' : options.repo,
      createdAt: this.now(),
    };
    this.snap = {
      room,
      members: [],
      agents: [],
      tasks: [],
      handoffs: [],
      questions: [],
      taskChangeRequests: [],
      claims: [],
      contracts: [],
      proposals: [],
      alerts: [],
      workingSets: [],
      messages: [],
      headSeq: 0,
    };
    this.emit('room.created', { kind: 'system' }, { room });
  }

  // -------------------------------------------------------------------------
  // Event log
  // -------------------------------------------------------------------------

  get roomId(): string {
    return this.snap.room.id;
  }

  get headSeq(): number {
    return this.snap.headSeq;
  }

  /** Snapshot as `GET /api/state` returns it (only active claims). */
  snapshot(): RoomSnapshot {
    const now = this.now();
    return { ...this.snap, claims: this.snap.claims.filter((c) => isClaimActive(c, now)) };
  }

  eventsAfter(after: number, limit: number): PactoEvent[] {
    return this.log.filter((e) => e.seq > after).slice(0, limit);
  }

  allEvents(): readonly PactoEvent[] {
    return this.log;
  }

  subscribe(listener: (e: PactoEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit<T extends PactoEventType>(type: T, actor: ActorRef, data: EventData<T>): PactoEvent {
    const event = PactoEvent.parse({
      seq: this.snap.headSeq + 1,
      id: newId('event'),
      roomId: this.snap.room.id,
      type,
      actor,
      at: this.now(),
      data,
    });
    const result = applyEvent(this.snap, event);
    if (result.status !== 'applied') throw new Error(`mock emitted a ${result.status} event`);
    this.snap = result.state;
    this.log.push(event);
    for (const l of this.listeners) l(event);
    return event;
  }

  // -------------------------------------------------------------------------
  // Identity
  // -------------------------------------------------------------------------

  authenticate(token: string | null): Auth {
    const entry = token ? this.tokens.get(token) : undefined;
    if (!entry) throw new MockError(401, 'unauthorized', 'missing or invalid token');
    const member = this.member(entry.memberId);
    const agent = entry.agentId ? this.agent(entry.agentId) : null;
    return {
      member,
      agent,
      actor: agent
        ? { kind: 'agent', agentId: agent.id, memberId: member.id }
        : { kind: 'member', memberId: member.id },
    };
  }

  authFor(memberId: string, agentId: string | null = null): Auth {
    const member = this.member(memberId);
    const agent = agentId ? this.agent(agentId) : null;
    return {
      member,
      agent,
      actor: agent ? { kind: 'agent', agentId: agent.id, memberId } : { kind: 'member', memberId },
    };
  }

  member(id: string): Member {
    const m = this.snap.members.find((x) => x.id === id);
    if (!m) throw notFound(`member ${id}`);
    return m;
  }

  agent(id: string): Agent {
    const a = this.snap.agents.find((x) => x.id === id);
    if (!a) throw notFound(`agent ${id}`);
    return a;
  }

  task(id: string): Task {
    const t = this.snap.tasks.find((x) => x.id === id);
    if (!t) throw notFound(`task ${id}`);
    return t;
  }

  contract(id: string): Contract {
    const c = this.snap.contracts.find((x) => x.id === id);
    if (!c) throw notFound(`contract ${id}`);
    return c;
  }

  proposal(id: string): Proposal {
    const p = this.snap.proposals.find((x) => x.id === id);
    if (!p) throw notFound(`proposal ${id}`);
    return p;
  }

  addMember(name: string, role: MemberRole = 'member'): { member: Member; token: string } {
    const member: Member = {
      id: newId('member'),
      roomId: this.roomId,
      name,
      role,
      createdAt: this.now(),
    };
    const token = newToken('member');
    this.tokens.set(token, { memberId: member.id, agentId: null });
    this.emit('member.joined', { kind: 'member', memberId: member.id }, { member });
    return { member, token };
  }

  join(inviteCode: string, name: string): { member: Member; token: string } {
    if (inviteCode.replace(/[^0-9A-Z]/gi, '').toUpperCase() !== this.inviteCode.replace(/-/g, '')) {
      throw new MockError(404, 'not_found', 'invite code not found');
    }
    return this.addMember(name);
  }

  registerAgent(
    auth: Auth,
    input: { label: string; tool: AgentTool; sessionId?: string | null },
  ): { agent: Agent; agentToken: string } {
    const now = this.now();
    const agent: Agent = {
      id: newId('agent'),
      roomId: this.roomId,
      memberId: auth.member.id,
      label: input.label,
      tool: input.tool,
      sessionId: input.sessionId ?? null,
      status: 'active',
      currentTaskId: null,
      lastSeenAt: now,
      createdAt: now,
    };
    const agentToken = newToken('agent');
    this.tokens.set(agentToken, { memberId: auth.member.id, agentId: agent.id });
    this.emit('agent.registered', auth.actor, { agent });
    return { agent, agentToken };
  }

  updateAgent(
    auth: Auth,
    id: string,
    input: { status?: Agent['status']; currentTaskId?: string | null; label?: string },
  ): Agent {
    const agent = this.agent(id);
    if (agent.memberId !== auth.member.id || (auth.agent && auth.agent.id !== id)) {
      throw forbidden('an agent can only update itself, and a member only their own agents');
    }
    if (input.currentTaskId) this.task(input.currentTaskId);
    const next: Agent = {
      ...agent,
      ...(input.status !== undefined && { status: input.status }),
      ...(input.currentTaskId !== undefined && { currentTaskId: input.currentTaskId }),
      ...(input.label !== undefined && { label: input.label }),
      lastSeenAt: this.now(),
    };
    this.emit('agent.updated', auth.actor, { agent: next });
    return next;
  }

  /** Mark an agent active again if it was idle/offline (like the server's presence). */
  touch(agentId: string): void {
    const agent = this.agent(agentId);
    if (agent.status !== 'active') {
      this.emit(
        'agent.updated',
        { kind: 'agent', agentId, memberId: agent.memberId },
        { agent: { ...agent, status: 'active', lastSeenAt: this.now() } },
      );
    }
  }

  reportEdit(auth: Auth, agentId: string, path: string, tool: string): void {
    this.ownAgent(auth, agentId);
    this.touch(agentId);
    this.emit('agent.edit', auth.actor, { agentId, path, tool });
  }

  reportProgress(auth: Auth, agentId: string, taskId: string | null, summary: string): void {
    this.ownAgent(auth, agentId);
    if (taskId) this.task(taskId);
    this.touch(agentId);
    this.emit('agent.progress', auth.actor, { agentId, taskId, summary });
  }

  private ownAgent(auth: Auth, agentId: string): Agent {
    const agent = this.agent(agentId);
    if (auth.agent ? auth.agent.id !== agentId : agent.memberId !== auth.member.id) {
      throw forbidden('you can only report for your own agent');
    }
    return agent;
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  private taskOwner(task: Task): string | null {
    if (task.assigneeMemberId) return task.assigneeMemberId;
    if (task.createdBy.kind === 'system') return null;
    return task.createdBy.memberId;
  }

  private agentMayChange(auth: Auth, task: Task): boolean {
    if (!auth.agent) return true;
    const owner = this.taskOwner(task);
    return owner === null || owner === auth.member.id;
  }

  private setCurrentTask(agentId: string, taskId: string | null): void {
    const agent = this.agent(agentId);
    if (agent.currentTaskId === taskId) return;
    this.emit(
      'agent.updated',
      { kind: 'agent', agentId, memberId: agent.memberId },
      { agent: { ...agent, currentTaskId: taskId } },
    );
  }

  createTask(
    auth: Auth,
    input: { title: string; description?: string; dependsOn?: string[]; assignToSelf?: boolean },
  ): Task {
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    for (const d of dependsOn) this.task(d);
    const self = input.assignToSelf === true;
    const now = this.now();
    const task: Task = {
      id: newId('task'),
      roomId: this.roomId,
      title: input.title,
      description: input.description ?? '',
      status: self ? 'claimed' : 'open',
      assigneeAgentId: self ? (auth.agent?.id ?? null) : null,
      assigneeMemberId: self ? auth.member.id : null,
      dependsOn,
      createdBy: auth.actor,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    this.emit('task.created', auth.actor, { task });
    if (self && auth.agent) this.setCurrentTask(auth.agent.id, task.id);
    return task;
  }

  private applyChange(auth: Auth, task: Task, change: TaskChange, humanAuthority: boolean): Task {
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
      const deps = [...new Set(change.dependsOn)];
      if (deps.includes(task.id)) throw badRequest('a task cannot depend on itself');
      for (const d of deps) this.task(d);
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
        const agent = this.agent(change.assigneeAgentId);
        if (!humanAuthority && agent.memberId !== auth.member.id) {
          throw forbidden(
            "assigning work to another member's agent needs their approval: use a handoff",
          );
        }
        next.assigneeAgentId = agent.id;
        next.assigneeMemberId = agent.memberId;
      }
    }
    if (change.assigneeMemberId !== undefined && change.assigneeAgentId === undefined) {
      if (change.assigneeMemberId !== null) this.member(change.assigneeMemberId);
      if (
        !humanAuthority &&
        change.assigneeMemberId !== null &&
        change.assigneeMemberId !== auth.member.id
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
    next.updatedAt = this.now();
    this.emit('task.updated', auth.actor, { task: next, changed });
    if (task.assigneeAgentId && task.assigneeAgentId !== next.assigneeAgentId) {
      if (this.agent(task.assigneeAgentId).currentTaskId === task.id)
        this.setCurrentTask(task.assigneeAgentId, null);
    }
    return next;
  }

  updateTask(auth: Auth, id: string, input: TaskChange & { expectedVersion?: number }): Task {
    const task = this.task(id);
    if (input.expectedVersion !== undefined && input.expectedVersion !== task.version) {
      throw new MockError(409, 'version_mismatch', `stale version, current is ${task.version}`, {
        current: task.version,
      });
    }
    if (!this.agentMayChange(auth, task)) {
      throw forbidden(
        "this task belongs to another member's work: file a change request (POST /api/task-changes) for its human to approve",
        { taskId: task.id, approverMemberId: this.taskOwner(task), hint: 'request_task_change' },
      );
    }
    const { expectedVersion: _ignored, ...change } = input;
    return this.applyChange(auth, task, change, !auth.agent);
  }

  claimTask(auth: Auth, id: string): Task {
    const task = this.task(id);
    if (task.status === 'done' || task.status === 'cancelled')
      throw conflict(`task is ${task.status}`);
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
      updatedAt: this.now(),
    };
    this.emit('task.updated', auth.actor, { task: next, changed: ['assignee', 'status'] });
    if (auth.agent) this.setCurrentTask(auth.agent.id, task.id);
    return next;
  }

  handoff(
    auth: Auth,
    id: string,
    input: { toAgentId?: string | null; toMemberId?: string | null; context: string },
  ): { handoff: Handoff; task: Task } {
    const task = this.task(id);
    if (task.assigneeMemberId && task.assigneeMemberId !== auth.member.id) {
      throw forbidden('only the current assignee can hand this task off');
    }
    const toAgent = input.toAgentId ? this.agent(input.toAgentId) : null;
    const toMember = toAgent
      ? this.member(toAgent.memberId)
      : input.toMemberId
        ? this.member(input.toMemberId)
        : null;
    const handoff: Handoff = {
      id: newId('handoff'),
      roomId: this.roomId,
      taskId: task.id,
      from: auth.actor,
      toAgentId: toAgent?.id ?? null,
      toMemberId: toAgent ? null : (toMember?.id ?? null),
      context: input.context,
      createdAt: this.now(),
      acceptedAt: null,
      acceptedBy: null,
    };
    const next: Task = {
      ...task,
      status: 'open',
      assigneeAgentId: toAgent?.id ?? null,
      assigneeMemberId: toMember?.id ?? null,
      version: task.version + 1,
      updatedAt: this.now(),
    };
    this.emit('task.handoff', auth.actor, { handoff, task: next });
    if (task.assigneeAgentId && this.agent(task.assigneeAgentId).currentTaskId === task.id) {
      this.setCurrentTask(task.assigneeAgentId, null);
    }
    return { handoff, task: next };
  }

  acceptHandoff(auth: Auth, id: string): { handoff: Handoff; task: Task } {
    const handoff = this.snap.handoffs.find((h) => h.id === id);
    if (!handoff) throw notFound(`handoff ${id}`);
    if (handoff.acceptedAt !== null) throw conflict('handoff already accepted');
    if (handoff.toAgentId) {
      const target = this.agent(handoff.toAgentId);
      const ok = auth.agent ? auth.agent.id === target.id : auth.member.id === target.memberId;
      if (!ok) throw forbidden('this handoff is addressed to another agent');
    } else if (handoff.toMemberId && handoff.toMemberId !== auth.member.id) {
      throw forbidden('this handoff is addressed to another member');
    }
    const task = this.task(handoff.taskId);
    const accepted: Handoff = { ...handoff, acceptedAt: this.now(), acceptedBy: auth.actor };
    const next: Task = {
      ...task,
      status: 'claimed',
      assigneeAgentId: auth.agent?.id ?? null,
      assigneeMemberId: auth.member.id,
      version: task.version + 1,
      updatedAt: this.now(),
    };
    this.emit('handoff.accepted', auth.actor, { handoff: accepted, task: next });
    if (auth.agent) this.setCurrentTask(auth.agent.id, task.id);
    return { handoff: accepted, task: next };
  }

  askQuestion(
    auth: Auth,
    input: { taskId?: string | null; toMemberId: string; body: string },
  ): Question {
    this.member(input.toMemberId);
    const task = input.taskId ? this.task(input.taskId) : null;
    const question: Question = {
      id: newId('question'),
      roomId: this.roomId,
      taskId: task?.id ?? null,
      askedBy: auth.actor,
      toMemberId: input.toMemberId,
      body: input.body,
      status: 'open',
      answer: null,
      answeredAt: null,
      createdAt: this.now(),
    };
    this.emit('question.asked', auth.actor, { question });
    if (
      task &&
      this.agentMayChange(auth, task) &&
      task.status !== 'blocked' &&
      task.status !== 'done'
    ) {
      this.applyChange(auth, task, { status: 'blocked' }, false);
    }
    return question;
  }

  answerQuestion(auth: Auth, id: string, answer: string): Question {
    const q = this.snap.questions.find((x) => x.id === id);
    if (!q) throw notFound(`question ${id}`);
    if (q.toMemberId !== auth.member.id)
      throw forbidden('this question is addressed to another member');
    if (q.status === 'answered') throw conflict('question already answered');
    const answered: Question = { ...q, status: 'answered', answer, answeredAt: this.now() };
    this.emit('question.answered', auth.actor, { question: answered });
    if (q.taskId) {
      const task = this.task(q.taskId);
      const stillOpen = this.snap.questions.some(
        (x) => x.taskId === q.taskId && x.status === 'open',
      );
      if (task.status === 'blocked' && !stillOpen)
        this.applyChange(auth, task, { status: 'in_progress' }, true);
    }
    return answered;
  }

  requestTaskChange(
    auth: Auth,
    input: { taskId: string; change: TaskChange; reason: string },
  ): TaskChangeRequest {
    const task = this.task(input.taskId);
    const approver = this.taskOwner(task);
    if (!approver)
      throw badRequest('this task has no owner to approve a change; update it directly');
    if (approver === auth.member.id)
      throw badRequest('this task is already yours: update it directly');
    const request: TaskChangeRequest = {
      id: newId('taskChange'),
      roomId: this.roomId,
      taskId: task.id,
      requestedBy: auth.actor,
      approverMemberId: approver,
      change: input.change,
      reason: input.reason,
      status: 'pending',
      decidedAt: null,
      createdAt: this.now(),
    };
    this.emit('task_change.requested', auth.actor, { request });
    this.insertMessage(auth.actor, {
      to: { kind: 'member', memberId: approver },
      threadId: null,
      body: `Solicitud de cambio en la tarea "${task.title}": ${input.reason}`,
      taskChangeRequestId: request.id,
    });
    return request;
  }

  decideTaskChange(
    auth: Auth,
    id: string,
    decision: 'approve' | 'reject',
  ): { request: TaskChangeRequest; task: Task | null } {
    const request = this.snap.taskChangeRequests.find((r) => r.id === id);
    if (!request) throw notFound(`change request ${id}`);
    if (request.approverMemberId !== auth.member.id) {
      throw forbidden('only the owner of the task can decide this request');
    }
    if (request.status !== 'pending') throw conflict(`request already ${request.status}`);
    let task: Task | null = null;
    if (decision === 'approve')
      task = this.applyChange(auth, this.task(request.taskId), request.change, true);
    const decided: TaskChangeRequest = {
      ...request,
      status: decision === 'approve' ? 'approved' : 'rejected',
      decidedAt: this.now(),
    };
    this.emit('task_change.resolved', auth.actor, { request: decided, task });
    return { request: decided, task };
  }

  // -------------------------------------------------------------------------
  // Claims
  // -------------------------------------------------------------------------

  createClaim(
    auth: Auth,
    input: {
      kind: Claim['kind'];
      pattern: string;
      fileGlob?: string | null;
      taskId?: string | null;
      reason?: string | null;
      ttlMinutes?: number;
    },
  ): { claim: Claim; overlaps: Claim[] } {
    if (input.taskId) this.task(input.taskId);
    const now = this.now();
    const claim: Claim = {
      id: newId('claim'),
      roomId: this.roomId,
      memberId: auth.member.id,
      agentId: auth.agent?.id ?? null,
      kind: input.kind,
      pattern: input.pattern,
      fileGlob: input.fileGlob ?? null,
      taskId: input.taskId ?? null,
      reason: input.reason ?? null,
      createdAt: now,
      expiresAt: input.ttlMinutes ? now + input.ttlMinutes * 60_000 : null,
      releasedAt: null,
    };
    const overlaps = this.snap.claims.filter(
      (c) => isClaimActive(c, now) && c.memberId !== auth.member.id && claimsOverlap(c, claim),
    );
    this.emit('claim.created', auth.actor, { claim });
    return { claim, overlaps };
  }

  releaseClaim(auth: Auth, id: string): Claim {
    const claim = this.snap.claims.find((c) => c.id === id);
    if (!claim) throw notFound(`claim ${id}`);
    if (claim.memberId !== auth.member.id) throw forbidden('only its owner can release a claim');
    const released: Claim = { ...claim, releasedAt: this.now() };
    this.emit('claim.released', auth.actor, { claim: released });
    return released;
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  private insertMessage(
    from: ActorRef,
    m: Omit<Message, 'id' | 'roomId' | 'createdAt' | 'from'>,
  ): Message {
    const message: Message = {
      ...m,
      from,
      id: newId('message'),
      roomId: this.roomId,
      createdAt: this.now(),
    };
    this.emit('message.sent', from, { message });
    return message;
  }

  sendMessage(
    auth: Auth,
    input: { to: MessageTarget; body: string; threadId?: string | null },
  ): Message {
    if (input.to.kind === 'member') this.member(input.to.memberId);
    if (input.to.kind === 'agent') this.agent(input.to.agentId);
    let threadId: string | null = null;
    if (input.threadId) {
      const parent = this.snap.messages.find((m) => m.id === input.threadId);
      if (!parent) throw notFound(`message ${input.threadId}`);
      threadId = parent.threadId ?? parent.id;
    }
    return this.insertMessage(auth.actor, {
      to: input.to,
      body: input.body,
      threadId,
      taskChangeRequestId: null,
    });
  }

  inbox(auth: Auth, after: number): { messages: Message[]; cursor: number } {
    const events = this.log.filter((e) => e.seq > after && e.type === 'message.sent');
    const mine = events.filter((e) => {
      if (e.type !== 'message.sent') return false;
      const m = e.data.message;
      if (m.to.kind === 'broadcast') return !this.isFrom(auth, m.from);
      if (m.to.kind === 'member') return m.to.memberId === auth.member.id && !auth.agent;
      return m.to.agentId === auth.agent?.id;
    });
    return {
      messages: mine.map((e) => (e as Extract<PactoEvent, { type: 'message.sent' }>).data.message),
      cursor: this.snap.headSeq,
    };
  }

  private isFrom(auth: Auth, from: ActorRef): boolean {
    if (from.kind === 'system') return false;
    if (auth.agent) return from.kind === 'agent' && from.agentId === auth.agent.id;
    return from.kind === 'member' && from.memberId === auth.member.id;
  }

  // -------------------------------------------------------------------------
  // Contracts and proposals
  // -------------------------------------------------------------------------

  createContract(
    auth: Auth,
    input: {
      name: string;
      kind: ContractKind;
      description?: string;
      content: string;
      consumers?: ContractConsumer[];
      bindings?: ContractBindings;
    },
  ): Contract {
    if (this.snap.contracts.some((c) => c.name === input.name)) {
      throw conflict(`a contract named ${input.name} already exists`);
    }
    const consumers = this.checkConsumers(input.consumers ?? []);
    const now = this.now();
    const contract: Contract = {
      id: newId('contract'),
      roomId: this.roomId,
      name: input.name,
      kind: input.kind,
      description: input.description ?? '',
      ownerMemberId: auth.member.id,
      ownerAgentId: auth.agent?.id ?? null,
      consumers,
      version: 1,
      content: input.content,
      bindings: input.bindings ?? { paths: [], symbols: [] },
      declarations: input.kind === 'typescript' ? declarationsOf(input.content) : [],
      createdAt: now,
      updatedAt: now,
    };
    this.versions.set(contract.id, [
      {
        contractId: contract.id,
        version: 1,
        content: contract.content,
        bindings: contract.bindings,
        author: auth.actor,
        proposalId: null,
        createdAt: now,
      },
    ]);
    this.emit('contract.created', auth.actor, { contract });
    return contract;
  }

  private checkConsumers(consumers: ContractConsumer[]): ContractConsumer[] {
    for (const c of consumers) {
      this.member(c.memberId);
      if (c.agentId && this.agent(c.agentId).memberId !== c.memberId) {
        throw badRequest(`agent ${c.agentId} does not belong to member ${c.memberId}`);
      }
    }
    return consumers;
  }

  contractDetail(id: string): {
    contract: Contract;
    versions: ContractVersion[];
    proposals: Proposal[];
  } {
    const contract = this.contract(id);
    return {
      contract,
      versions: [...(this.versions.get(id) ?? [])].sort((a, b) => b.version - a.version),
      proposals: this.snap.proposals
        .filter((p) => p.contractId === id)
        .sort((a, b) => b.createdAt - a.createdAt),
    };
  }

  updateConsumers(auth: Auth, id: string, consumers: ContractConsumer[]): Contract {
    const contract = this.contract(id);
    if (contract.ownerMemberId !== auth.member.id) {
      throw forbidden("only the contract's owner can change its consumers");
    }
    return this.bumpContract(
      auth.actor,
      contract,
      { consumers: this.checkConsumers(consumers) },
      null,
    );
  }

  /**
   * The protocol has no dedicated event for consumer changes, so they ride on
   * `contract.versioned` with the same version (previousVersion = version).
   */
  private bumpContract(
    actor: ActorRef,
    contract: Contract,
    patch: Partial<Contract>,
    proposalId: string | null,
  ): Contract {
    const next: Contract = { ...contract, ...patch, updatedAt: this.now() };
    this.emit('contract.versioned', actor, {
      contract: next,
      previousVersion: contract.version,
      proposalId,
    });
    return next;
  }

  proposeChange(
    auth: Auth,
    id: string,
    input: { baseVersion: number; content: string; bindings?: ContractBindings; summary: string },
  ): { proposal: Proposal; contract: Contract } {
    const contract = this.contract(id);
    if (input.baseVersion !== contract.version) {
      throw new MockError(
        409,
        'version_mismatch',
        `stale version, current is ${contract.version}`,
        {
          current: contract.version,
        },
      );
    }
    // Same rule as the real server: the members behind every consumer, plus
    // the owner when someone else proposes, minus the proposer's own member.
    const approverSet = new Set(contract.consumers.map((c) => c.memberId));
    if (contract.ownerMemberId !== auth.member.id) approverSet.add(contract.ownerMemberId);
    approverSet.delete(auth.member.id);
    const approvers = [...approverSet];
    const proposal: Proposal = {
      id: newId('proposal'),
      roomId: this.roomId,
      contractId: contract.id,
      baseVersion: input.baseVersion,
      content: input.content,
      bindings: input.bindings ?? contract.bindings,
      summary: input.summary,
      proposedBy: auth.actor,
      status: 'pending',
      requiredApprovers: approvers,
      reviews: [],
      createdAt: this.now(),
      resolvedAt: null,
    };
    this.emit('proposal.created', auth.actor, { proposal });
    if (approvers.length === 0) return this.resolveProposal(auth.actor, proposal, 'approved');
    return { proposal, contract };
  }

  reviewProposal(
    auth: Auth,
    id: string,
    decision: ReviewDecision,
    comment: string | null,
  ): { proposal: Proposal; contract: Contract } {
    const proposal = this.proposal(id);
    if (proposal.status !== 'pending') throw conflict(`proposal is ${proposal.status}`);
    if (!proposal.requiredApprovers.includes(auth.member.id)) {
      throw forbidden('you are not a required approver of this proposal');
    }
    if (proposal.reviews.some((r) => r.memberId === auth.member.id)) {
      throw conflict('you already reviewed this proposal');
    }
    const review = { memberId: auth.member.id, decision, comment, at: this.now() };
    const reviewed: Proposal = { ...proposal, reviews: [...proposal.reviews, review] };
    this.emit('proposal.reviewed', auth.actor, { proposal: reviewed, review });
    if (decision === 'reject') return this.resolveProposal(auth.actor, reviewed, 'rejected');
    const approved = reviewed.requiredApprovers.every((m) =>
      reviewed.reviews.some((r) => r.memberId === m && r.decision === 'approve'),
    );
    if (approved) return this.resolveProposal(auth.actor, reviewed, 'approved');
    return { proposal: reviewed, contract: this.contract(proposal.contractId) };
  }

  withdrawProposal(auth: Auth, id: string): { proposal: Proposal; contract: Contract } {
    const proposal = this.proposal(id);
    if (proposal.status !== 'pending') throw conflict(`proposal is ${proposal.status}`);
    const author = proposal.proposedBy;
    if (author.kind === 'system' || author.memberId !== auth.member.id) {
      throw forbidden('only the author can withdraw a proposal');
    }
    return this.resolveProposal(auth.actor, proposal, 'withdrawn');
  }

  private resolveProposal(
    actor: ActorRef,
    proposal: Proposal,
    status: 'approved' | 'rejected' | 'withdrawn',
  ): { proposal: Proposal; contract: Contract } {
    let contract = this.contract(proposal.contractId);
    const stale = status === 'approved' && proposal.baseVersion !== contract.version;
    const resolved: Proposal = {
      ...proposal,
      status: stale ? 'superseded' : status,
      resolvedAt: this.now(),
    };
    if (resolved.status === 'approved') {
      const version = contract.version + 1;
      contract = this.bumpContract(
        actor,
        contract,
        {
          version,
          content: proposal.content,
          bindings: proposal.bindings,
          declarations: contract.kind === 'typescript' ? declarationsOf(proposal.content) : [],
        },
        proposal.id,
      );
      this.versions.get(contract.id)!.push({
        contractId: contract.id,
        version,
        content: proposal.content,
        bindings: proposal.bindings,
        author: proposal.proposedBy,
        proposalId: proposal.id,
        createdAt: this.now(),
      });
      // Other pending proposals were written against the old version.
      for (const other of this.snap.proposals) {
        if (
          other.contractId === contract.id &&
          other.status === 'pending' &&
          other.id !== proposal.id
        ) {
          this.emit(
            'proposal.resolved',
            { kind: 'system' },
            {
              proposal: { ...other, status: 'superseded', resolvedAt: this.now() },
            },
          );
        }
      }
    }
    this.emit('proposal.resolved', actor, { proposal: resolved });
    return { proposal: resolved, contract };
  }

  // -------------------------------------------------------------------------
  // Radar and alerts
  // -------------------------------------------------------------------------

  setWorkingSet(auth: Auth, report: RadarReport): WorkingSet {
    const workingSet: WorkingSet = {
      roomId: this.roomId,
      memberId: auth.member.id,
      clientId: report.clientId,
      agentId: report.agentId ?? auth.agent?.id ?? null,
      branch: report.branch ?? null,
      baseCommit: report.baseCommit ?? null,
      files: report.files,
      generatedAt: report.generatedAt,
      receivedAt: this.now(),
    };
    this.emit('radar.updated', auth.actor, { workingSet });
    return workingSet;
  }

  /**
   * The mock's radar: stores the working set and raises or auto-resolves
   * symbol collisions and claim conflicts. Contract checks are the real
   * server's job; the scripted scenario raises those alerts explicitly.
   */
  radarReport(auth: Auth, report: RadarReport): { workingSet: WorkingSet; alerts: Alert[] } {
    const workingSet = this.setWorkingSet(auth, report);
    const now = this.now();
    const wanted = new Map<
      string,
      Omit<Alert, 'id' | 'roomId' | 'status' | 'createdAt' | 'resolvedAt' | 'resolvedBy'>
    >();
    for (const file of workingSet.files) {
      for (const sym of file.symbols) {
        for (const other of this.snap.workingSets) {
          if (other.clientId === workingSet.clientId || other.memberId === workingSet.memberId)
            continue;
          const theirs = other.files
            .find((f) => f.path === file.path)
            ?.symbols.find((s) => s.name === sym.name);
          if (!theirs) continue;
          const members = [workingSet.memberId, other.memberId].sort();
          const fingerprint = `symbol_collision:${file.path}:${sym.name}:${members.join(',')}`;
          wanted.set(fingerprint, {
            kind: 'symbol_collision',
            severity: sym.signatureChanged || theirs.signatureChanged ? 'critical' : 'warning',
            fingerprint,
            title: `Dos copias de trabajo modifican ${sym.name}`,
            detail: `${this.member(workingSet.memberId).name} y ${this.member(other.memberId).name} cambian ${sym.name} en ${file.path} sin haber hecho commit.`,
            memberIds: members,
            agentIds: [workingSet.agentId, other.agentId].filter((x): x is string => x !== null),
            files: [file.path],
            symbols: [sym.name],
            contractId: null,
            claimId: null,
            taskId: null,
          });
        }
      }
      for (const claim of this.snap.claims) {
        if (!isClaimActive(claim, now) || claim.memberId === workingSet.memberId) continue;
        if (
          !claimCovers(
            claim,
            file.path,
            file.symbols.map((s) => s.name),
          )
        )
          continue;
        const fingerprint = `claim_conflict:${claim.id}:${workingSet.clientId}:${file.path}`;
        wanted.set(fingerprint, {
          kind: 'claim_conflict',
          severity: 'warning',
          fingerprint,
          title: `${file.path} está reservado por ${this.member(claim.memberId).name}`,
          detail: `La reserva ${claim.pattern} cubre este cambio.`,
          memberIds: [claim.memberId, workingSet.memberId].sort(),
          agentIds: [claim.agentId, workingSet.agentId].filter((x): x is string => x !== null),
          files: [file.path],
          symbols: [],
          contractId: null,
          claimId: claim.id,
          taskId: claim.taskId,
        });
      }
    }
    // Auto-resolve this client's alerts that no longer apply.
    for (const a of [...this.snap.alerts]) {
      const involvesClient =
        (a.kind === 'symbol_collision' && a.memberIds.includes(workingSet.memberId)) ||
        (a.kind === 'claim_conflict' && a.fingerprint.includes(`:${workingSet.clientId}:`));
      if (involvesClient && !wanted.has(a.fingerprint) && a.fingerprint.startsWith(`${a.kind}:`)) {
        this.resolveAlertInternal(a, 'auto', { kind: 'system' });
      }
    }
    for (const spec of wanted.values()) this.raiseAlert(spec);
    return {
      workingSet,
      alerts: this.snap.alerts.filter((a) => a.memberIds.includes(auth.member.id)),
    };
  }

  checkEdit(auth: Auth, req: CheckEditRequest): CheckEditResponse {
    const now = this.now();
    const reasons: EditVerdictReason[] = [];
    const names = [...req.symbols.map((s) => s.name), ...(req.removedSymbols ?? [])];
    for (const claim of this.snap.claims) {
      if (!isClaimActive(claim, now) || claim.memberId === auth.member.id) continue;
      if (!claimCovers(claim, req.path, names)) continue;
      reasons.push({
        kind: 'claim',
        severity: 'warning',
        message: `${req.path} está reservado por ${this.member(claim.memberId).name} (${claim.pattern})`,
        claimId: claim.id,
        contractId: null,
        symbols: names,
      });
    }
    for (const contract of this.snap.contracts) {
      const pending = this.snap.proposals.some(
        (p) => p.contractId === contract.id && p.status === 'pending',
      );
      for (const sym of req.symbols) {
        const decl = contract.declarations.find((d) => d.name === sym.name);
        if (
          !decl ||
          !contract.bindings.symbols.includes(sym.name) ||
          decl.signatureHash === sym.signatureHash
        )
          continue;
        reasons.push({
          kind: 'contract',
          severity: pending ? 'warning' : 'critical',
          message: `${sym.name} cambiaría la firma pactada en ${contract.name} v${contract.version}`,
          claimId: null,
          contractId: contract.id,
          symbols: [sym.name],
        });
      }
    }
    const decision = reasons.some((r) => r.kind === 'contract' && r.severity === 'critical')
      ? 'deny'
      : reasons.length > 0
        ? 'warn'
        : 'allow';
    return { decision, reasons };
  }

  raiseAlert(
    spec: Omit<Alert, 'id' | 'roomId' | 'status' | 'createdAt' | 'resolvedAt' | 'resolvedBy'>,
  ): Alert {
    const existing = this.snap.alerts.find((a) => a.fingerprint === spec.fingerprint);
    if (existing) return existing;
    const alert: Alert = {
      ...spec,
      id: newId('alert'),
      roomId: this.roomId,
      status: 'open',
      createdAt: this.now(),
      resolvedAt: null,
      resolvedBy: null,
    };
    this.emit('alert.raised', { kind: 'system' }, { alert });
    return alert;
  }

  resolveAlert(auth: Auth, id: string): Alert {
    const alert = this.snap.alerts.find((a) => a.id === id);
    if (!alert) throw notFound(`alert ${id}`);
    return this.resolveAlertInternal(alert, auth.member.id, auth.actor);
  }

  resolveAlertByFingerprint(fingerprint: string): Alert | null {
    const alert = this.snap.alerts.find((a) => a.fingerprint === fingerprint);
    return alert ? this.resolveAlertInternal(alert, 'auto', { kind: 'system' }) : null;
  }

  private resolveAlertInternal(alert: Alert, by: string, actor: ActorRef): Alert {
    const resolved: Alert = {
      ...alert,
      status: 'resolved',
      resolvedAt: this.now(),
      resolvedBy: by,
    };
    this.emit('alert.resolved', actor, { alert: resolved });
    return resolved;
  }

  // -------------------------------------------------------------------------
  // Read helpers for the scenario
  // -------------------------------------------------------------------------

  get state(): RoomSnapshot {
    return this.snap;
  }

  taskStatus(id: string): TaskStatus {
    return this.task(id).status;
  }
}

/**
 * Exported declarations of a TypeScript contract with a stable shape hash.
 * The real server uses tree-sitter (packages/radar); the mock only needs
 * names and a deterministic hash, so it uses a line-level scan.
 */
export function declarationsOf(content: string): Contract['declarations'] {
  const out: Contract['declarations'] = [];
  const re = /export\s+(interface|type|function|class|enum|const)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of content.matchAll(re)) {
    const kindWord = m[1]!;
    const kind =
      kindWord === 'const'
        ? 'variable'
        : (kindWord as 'interface' | 'type' | 'function' | 'class' | 'enum');
    out.push({ name: m[2]!, kind, signatureHash: shapeHash(`${m[2]}:${content}`) });
  }
  return out;
}

function shapeHash(text: string): string {
  // FNV-1a, expanded to 24 hex chars; deterministic and dependency-free.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  const h3 = Math.imul(h1 ^ h2, 0x27d4eb2d) >>> 0;
  return [h1, h2, h3].map((h) => h.toString(16).padStart(8, '0')).join('');
}
