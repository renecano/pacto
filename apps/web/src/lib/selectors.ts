import {
  isClaimActive,
  type ActorRef,
  type Agent,
  type AgentStatus,
  type Alert,
  type Claim,
  type Contract,
  type Handoff,
  type Member,
  type Message,
  type PactoEvent,
  type Proposal,
  type Question,
  type RoomSnapshot,
  type Severity,
  type Task,
  type TaskChangeRequest,
  type TaskStatus,
  type WorkingSet,
} from '@pacto/protocol';
import { TASK_STATUS_LABEL, TOOL_LABEL } from './labels';

/**
 * Pure derivations from a room snapshot (plus recent events). Every view
 * renders from these, so they are unit-tested without React.
 */

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export function memberById(snap: RoomSnapshot, id: string): Member | undefined {
  return snap.members.find((m) => m.id === id);
}

export function agentById(snap: RoomSnapshot, id: string): Agent | undefined {
  return snap.agents.find((a) => a.id === id);
}

export function taskById(snap: RoomSnapshot, id: string): Task | undefined {
  return snap.tasks.find((t) => t.id === id);
}

export function memberName(snap: RoomSnapshot, id: string): string {
  return memberById(snap, id)?.name ?? 'integrante desconocido';
}

/** "Front (Claude Code)". */
export function agentName(snap: RoomSnapshot, id: string): string {
  const a = agentById(snap, id);
  if (!a) return 'agente desconocido';
  return `${a.label} (${TOOL_LABEL[a.tool]})`;
}

export interface ActorInfo {
  kind: ActorRef['kind'];
  /** Short label: "Ana", "Front (Claude Code) de Ana", "Pacto". */
  label: string;
  memberId: string | null;
  agentId: string | null;
}

export function actorInfo(snap: RoomSnapshot, actor: ActorRef): ActorInfo {
  switch (actor.kind) {
    case 'member':
      return {
        kind: 'member',
        label: memberName(snap, actor.memberId),
        memberId: actor.memberId,
        agentId: null,
      };
    case 'agent':
      return {
        kind: 'agent',
        label: `${agentName(snap, actor.agentId)} de ${memberName(snap, actor.memberId)}`,
        memberId: actor.memberId,
        agentId: actor.agentId,
      };
    case 'system':
      return { kind: 'system', label: 'Pacto', memberId: null, agentId: null };
  }
}

// ---------------------------------------------------------------------------
// Agent lanes
// ---------------------------------------------------------------------------

export type ActivityKind =
  'edit' | 'progress' | 'task' | 'claim' | 'handoff' | 'question' | 'message' | 'contract';

export interface ActivityEntry {
  seq: number;
  at: number;
  kind: ActivityKind;
  text: string;
  /** A repo path when the activity is about a file. */
  path: string | null;
}

export interface AgentLane {
  agent: Agent;
  currentTask: Task | null;
  claims: Claim[];
  workingSets: WorkingSet[];
  activity: ActivityEntry[];
}

export interface MemberLanes {
  member: Member;
  agents: AgentLane[];
  /** Claims made by the human directly (no agent). */
  memberClaims: Claim[];
  /** Working copies of this human not tied to a specific agent session. */
  workingSets: WorkingSet[];
}

const AGENT_STATUS_ORDER: Record<AgentStatus, number> = { active: 0, idle: 1, offline: 2 };

function eventAgentId(e: PactoEvent): string | null {
  if (e.type === 'agent.edit' || e.type === 'agent.progress') return e.data.agentId;
  return e.actor.kind === 'agent' ? e.actor.agentId : null;
}

function taskTitle(snap: RoomSnapshot, id: string | null | undefined): string {
  if (!id) return '';
  return taskById(snap, id)?.title ?? id;
}

/** One line describing what an agent did, or null if the event is not activity. */
export function describeActivity(snap: RoomSnapshot, e: PactoEvent): ActivityEntry | null {
  const base = { seq: e.seq, at: e.at };
  switch (e.type) {
    case 'agent.edit':
      return { ...base, kind: 'edit', text: `Editó con ${e.data.tool}`, path: e.data.path };
    case 'agent.progress':
      return {
        ...base,
        kind: 'progress',
        text: e.data.summary,
        path: null,
      };
    case 'task.created':
      return { ...base, kind: 'task', text: `Creó la tarea «${e.data.task.title}»`, path: null };
    case 'task.updated':
      return {
        ...base,
        kind: 'task',
        text: e.data.changed.includes('status')
          ? `«${e.data.task.title}» → ${TASK_STATUS_LABEL[e.data.task.status]}`
          : `Actualizó «${e.data.task.title}» (${e.data.changed.join(', ')})`,
        path: null,
      };
    case 'task.handoff':
      return { ...base, kind: 'handoff', text: `Traspasó «${e.data.task.title}»`, path: null };
    case 'handoff.accepted':
      return {
        ...base,
        kind: 'handoff',
        text: `Aceptó el traspaso de «${e.data.task.title}»`,
        path: null,
      };
    case 'question.asked':
      return {
        ...base,
        kind: 'question',
        text: `Preguntó a ${memberName(snap, e.data.question.toMemberId)}${
          e.data.question.taskId ? ` sobre «${taskTitle(snap, e.data.question.taskId)}»` : ''
        }`,
        path: null,
      };
    case 'claim.created':
      return {
        ...base,
        kind: 'claim',
        text: `Reservó ${e.data.claim.kind === 'path' ? 'la ruta' : 'el símbolo'} ${e.data.claim.pattern}`,
        path: null,
      };
    case 'claim.released':
      return { ...base, kind: 'claim', text: `Liberó ${e.data.claim.pattern}`, path: null };
    case 'message.sent':
      return { ...base, kind: 'message', text: 'Envió un mensaje', path: null };
    case 'contract.created':
      return {
        ...base,
        kind: 'contract',
        text: `Creó el contrato ${e.data.contract.name}`,
        path: null,
      };
    case 'contract.versioned':
      return {
        ...base,
        kind: 'contract',
        text: isContractMetadataUpdate(e)
          ? `Actualizó los consumidores de ${e.data.contract.name}`
          : `Publicó ${e.data.contract.name} v${e.data.contract.version}`,
        path: null,
      };
    case 'proposal.created':
      return {
        ...base,
        kind: 'contract',
        text: `Propuso un cambio a ${contractName(snap, e.data.proposal.contractId)}`,
        path: null,
      };
    case 'task_change.requested':
      return {
        ...base,
        kind: 'task',
        text: `Pidió cambiar «${taskTitle(snap, e.data.request.taskId)}»`,
        path: null,
      };
    default:
      return null;
  }
}

function contractName(snap: RoomSnapshot, id: string): string {
  return snap.contracts.find((c) => c.id === id)?.name ?? id;
}

function compareAgents(a: Agent, b: Agent): number {
  return (
    AGENT_STATUS_ORDER[a.status] - AGENT_STATUS_ORDER[b.status] ||
    a.label.localeCompare(b.label, 'es') ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Lanes grouped by human. The signed-in member comes first, then owners,
 * then everyone else by name. Agents are ordered active → idle → offline.
 */
export function selectLanes(
  snap: RoomSnapshot,
  recent: readonly PactoEvent[],
  now: number,
  meId: string | null,
  activityLimit = 8,
): MemberLanes[] {
  const activityByAgent = new Map<string, ActivityEntry[]>();
  for (let i = recent.length - 1; i >= 0; i--) {
    const e = recent[i]!;
    const agentId = eventAgentId(e);
    if (!agentId) continue;
    const list = activityByAgent.get(agentId) ?? [];
    if (list.length >= activityLimit) continue;
    const entry = describeActivity(snap, e);
    if (!entry) continue;
    list.push(entry);
    activityByAgent.set(agentId, list);
  }
  const claims = snap.claims.filter((c) => isClaimActive(c, now));

  const members = [...snap.members].sort(
    (a, b) =>
      Number(b.id === meId) - Number(a.id === meId) ||
      Number(b.role === 'owner') - Number(a.role === 'owner') ||
      a.name.localeCompare(b.name, 'es') ||
      a.id.localeCompare(b.id),
  );
  return members.map((member) => ({
    member,
    agents: snap.agents
      .filter((a) => a.memberId === member.id)
      .sort(compareAgents)
      .map((agent) => ({
        agent,
        currentTask: agent.currentTaskId ? (taskById(snap, agent.currentTaskId) ?? null) : null,
        claims: claims.filter((c) => c.agentId === agent.id),
        workingSets: snap.workingSets.filter((w) => w.agentId === agent.id),
        activity: activityByAgent.get(agent.id) ?? [],
      })),
    memberClaims: claims.filter((c) => c.memberId === member.id && c.agentId === null),
    workingSets: snap.workingSets.filter((w) => w.memberId === member.id && w.agentId === null),
  }));
}

/** Changed symbols of a working set, flattened, signature changes first. */
export function changedSymbols(ws: WorkingSet) {
  return ws.files
    .flatMap((f) => f.symbols.map((s) => ({ ...s, path: f.path })))
    .sort(
      (a, b) =>
        Number(b.signatureChanged) - Number(a.signatureChanged) || a.name.localeCompare(b.name),
    );
}

// ---------------------------------------------------------------------------
// Task board
// ---------------------------------------------------------------------------

export const BOARD_COLUMNS: readonly TaskStatus[] = [
  'open',
  'claimed',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
];

export interface BoardCard {
  task: Task;
  assigneeAgent: Agent | null;
  assigneeMember: Member | null;
  /** Dependencies that are not done yet (or unknown ids). */
  blockedBy: Array<{ id: string; task: Task | null }>;
  pendingHandoffs: Handoff[];
  openQuestions: Question[];
  pendingChanges: TaskChangeRequest[];
}

export interface BoardColumn {
  status: TaskStatus;
  cards: BoardCard[];
}

export function selectBoard(snap: RoomSnapshot): BoardColumn[] {
  const columns = new Map<TaskStatus, BoardCard[]>(BOARD_COLUMNS.map((s) => [s, []]));
  const sorted = [...snap.tasks].sort(
    (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
  );
  for (const task of sorted) {
    const blockedBy = task.dependsOn
      .map((id) => ({ id, task: taskById(snap, id) ?? null }))
      .filter((d) => d.task === null || d.task.status !== 'done');
    columns.get(task.status)!.push({
      task,
      assigneeAgent: task.assigneeAgentId ? (agentById(snap, task.assigneeAgentId) ?? null) : null,
      assigneeMember: task.assigneeMemberId
        ? (memberById(snap, task.assigneeMemberId) ?? null)
        : null,
      blockedBy,
      pendingHandoffs: snap.handoffs.filter((h) => h.taskId === task.id && h.acceptedAt === null),
      openQuestions: snap.questions.filter((q) => q.taskId === task.id && q.status === 'open'),
      pendingChanges: snap.taskChangeRequests.filter(
        (r) => r.taskId === task.id && r.status === 'pending',
      ),
    });
  }
  return BOARD_COLUMNS.map((status) => ({ status, cards: columns.get(status)! }));
}

// ---------------------------------------------------------------------------
// Approvals inbox
// ---------------------------------------------------------------------------

export interface Approvals {
  proposals: Proposal[];
  questions: Question[];
  taskChanges: TaskChangeRequest[];
  total: number;
}

/** What waits for this human: reviews, answers and decisions. Oldest first. */
export function selectApprovals(snap: RoomSnapshot, memberId: string | null): Approvals {
  if (!memberId) return { proposals: [], questions: [], taskChanges: [], total: 0 };
  const byAge = <T extends { createdAt: number; id: string }>(a: T, b: T) =>
    a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  const proposals = snap.proposals
    .filter(
      (p) =>
        p.status === 'pending' &&
        p.requiredApprovers.includes(memberId) &&
        !p.reviews.some((r) => r.memberId === memberId),
    )
    .sort(byAge);
  const questions = snap.questions
    .filter((q) => q.status === 'open' && q.toMemberId === memberId)
    .sort(byAge);
  const taskChanges = snap.taskChangeRequests
    .filter((r) => r.status === 'pending' && r.approverMemberId === memberId)
    .sort(byAge);
  return {
    proposals,
    questions,
    taskChanges,
    total: proposals.length + questions.length + taskChanges.length,
  };
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export const SEVERITY_RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/** Open alerts: critical first, then warning, then info; newest first within each. */
export function selectAlerts(alerts: readonly Alert[]): Alert[] {
  return alerts
    .filter((a) => a.status === 'open')
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        b.createdAt - a.createdAt ||
        a.id.localeCompare(b.id),
    );
}

export interface ResolvedAlertEntry {
  alert: Alert;
  seq: number;
  at: number;
  /** True when the radar closed it because the situation disappeared. */
  auto: boolean;
  /** The member who resolved it by hand; null for automatic resolutions. */
  memberId: string | null;
}

/**
 * Alerts resolved in the recent event window, newest first. The snapshot only
 * keeps open alerts, so this is the only place a closed one stays visible.
 * `resolvedBy: 'auto'` comes from the `system` actor; anything else is the id
 * of the member who resolved it. An alert that is open again is left out.
 */
export function selectRecentlyResolved(
  snap: RoomSnapshot,
  recent: readonly PactoEvent[],
  limit = 10,
): ResolvedAlertEntry[] {
  const open = new Set(snap.alerts.map((a) => a.id));
  const seen = new Set<string>();
  const out: ResolvedAlertEntry[] = [];
  for (let i = recent.length - 1; i >= 0 && out.length < limit; i--) {
    const e = recent[i]!;
    if (e.type !== 'alert.resolved') continue;
    const alert = e.data.alert;
    if (seen.has(alert.id) || open.has(alert.id)) continue;
    seen.add(alert.id);
    const auto = alert.resolvedBy === 'auto';
    out.push({
      alert,
      seq: e.seq,
      at: alert.resolvedAt ?? e.at,
      auto,
      memberId: auto
        ? null
        : (alert.resolvedBy ?? (e.actor.kind === 'member' ? e.actor.memberId : null)),
    });
  }
  return out;
}

export function alertCounts(alerts: readonly Alert[]): Record<Severity, number> {
  const out: Record<Severity, number> = { critical: 0, warning: 0, info: 0 };
  for (const a of alerts) if (a.status === 'open') out[a.severity]++;
  return out;
}

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

/**
 * `contract.versioned` doubles as the "consumers changed" event: when only the
 * consumer list changes the server re-emits it with the same version
 * (`previousVersion === contract.version`, `proposalId: null`). That is a
 * metadata update, never a new version.
 */
export function isContractMetadataUpdate(
  e: Extract<PactoEvent, { type: 'contract.versioned' }>,
): boolean {
  return e.data.previousVersion === e.data.contract.version;
}

export function pendingProposalsFor(snap: RoomSnapshot, contractId: string): Proposal[] {
  return snap.proposals.filter((p) => p.contractId === contractId && p.status === 'pending');
}

export function contractById(snap: RoomSnapshot, id: string): Contract | undefined {
  return snap.contracts.find((c) => c.id === id);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface MessageThread {
  /** Root message, or null when it is older than the snapshot's window. */
  root: Message | null;
  threadId: string;
  replies: Message[];
  lastAt: number;
}

/** Group messages into threads, the most recently active first. */
export function selectThreads(messages: readonly Message[]): MessageThread[] {
  const threads = new Map<string, MessageThread>();
  const sorted = [...messages].sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
  for (const m of sorted) {
    const key = m.threadId ?? m.id;
    let t = threads.get(key);
    if (!t) {
      t = { root: null, threadId: key, replies: [], lastAt: m.createdAt };
      threads.set(key, t);
    }
    if (m.threadId === null) t.root = m;
    else t.replies.push(m);
    t.lastAt = Math.max(t.lastAt, m.createdAt);
  }
  return [...threads.values()].sort(
    (a, b) => b.lastAt - a.lastAt || a.threadId.localeCompare(b.threadId),
  );
}

export function messageTargetLabel(snap: RoomSnapshot, m: Message): string {
  switch (m.to.kind) {
    case 'broadcast':
      return 'todo el equipo';
    case 'member':
      return memberName(snap, m.to.memberId);
    case 'agent':
      return agentName(snap, m.to.agentId);
  }
}
