import {
  sanitizeUntrusted,
  wrapUntrusted,
  type ActorRef,
  type Agent,
  type Alert,
  type Contract,
  type Message,
  type PactoEvent,
  type RoomSnapshot,
  type Task,
  type UntrustedSource,
} from '@pacto/protocol';

/**
 * Everything Pacto writes into an agent's context is built here. Rule (see
 * docs/decisions.md #7): text written by anyone other than this very agent
 * goes through `wrapUntrusted` with the right source kind. Our own framing
 * (headings, ids, statuses) stays outside the frames.
 */

export interface Me {
  memberId: string;
  /** Null when the caller is a human (CLI `status`). */
  agentId: string | null;
}

/** Room directory used to label authors. */
export interface Directory {
  members: RoomSnapshot['members'];
  agents: RoomSnapshot['agents'];
}

/** Hook output fields are capped by Claude Code at 10 000 characters; stay well below. */
export const CONTEXT_BUDGET = 8_000;

const STATUS_ES: Record<Task['status'], string> = {
  open: 'abierta',
  claimed: 'reclamada',
  in_progress: 'en curso',
  blocked: 'bloqueada',
  review: 'en revisión',
  done: 'hecha',
  cancelled: 'cancelada',
};

const AGENT_STATUS_ES: Record<Agent['status'], string> = {
  active: 'activo',
  idle: 'inactivo',
  offline: 'desconectado',
};

const SEVERITY_ES: Record<Alert['severity'], string> = {
  info: 'info',
  warning: 'aviso',
  critical: 'CRÍTICA',
};

/** A short, single-line, sanitized rendering of a foreign identifier (name, label, glob). */
export function inline(text: string, max = 80): string {
  const s = sanitizeUntrusted(text)
    .replace(/[`\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Cap a block of foreign text before wrapping it. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function memberName(dir: Directory, memberId: string): string {
  const m = dir.members.find((x) => x.id === memberId);
  return m ? inline(m.name) : memberId;
}

export function agentName(dir: Directory, agentId: string): string {
  const a = dir.agents.find((x) => x.id === agentId);
  if (!a) return agentId;
  return `${inline(a.label)} (${a.tool}) de ${memberName(dir, a.memberId)}`;
}

/**
 * Who wrote something, as an untrusted source; null when it is this very
 * agent (its own text needs no frame).
 */
export function sourceOf(actor: ActorRef, me: Me, dir: Directory): UntrustedSource | null {
  switch (actor.kind) {
    case 'system':
      return { kind: 'system', label: 'Pacto' };
    case 'agent':
      if (me.agentId !== null && actor.agentId === me.agentId) return null;
      return { kind: 'agent', label: agentName(dir, actor.agentId) };
    case 'member':
      if (actor.memberId === me.memberId) {
        return { kind: 'own-member', label: `${memberName(dir, actor.memberId)} (tu humano)` };
      }
      return { kind: 'member', label: memberName(dir, actor.memberId) };
  }
}

/** Wrap `text` if it comes from someone else; otherwise return it as is. */
export function framed(
  text: string,
  actor: ActorRef,
  me: Me,
  dir: Directory,
  attrs: Record<string, string> = {},
): string {
  const src = sourceOf(actor, me, dir);
  return src ? wrapUntrusted(text, src, attrs) : text;
}

/**
 * Lines grouped by author: one frame per foreign author instead of one per
 * line keeps the token cost down without mixing sources in a frame.
 */
export function framedGroups(
  items: readonly { actor: ActorRef; line: string }[],
  me: Me,
  dir: Directory,
): string[] {
  const groups = new Map<string, { actor: ActorRef; lines: string[] }>();
  for (const it of items) {
    const key =
      it.actor.kind === 'system'
        ? 'system'
        : it.actor.kind === 'agent'
          ? `a:${it.actor.agentId}`
          : `m:${it.actor.memberId}`;
    const g = groups.get(key) ?? { actor: it.actor, lines: [] };
    g.lines.push(it.line);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => framed(g.lines.join('\n'), g.actor, me, dir));
}

/** Accumulates blocks up to a character budget, counting what had to be left out. */
export class Budget {
  private readonly parts: string[] = [];
  private used = 0;
  omitted = 0;

  constructor(private readonly limit: number) {}

  /** Add a block if it fits. Returns false when it was omitted. */
  add(block: string): boolean {
    const cost = block.length + 1;
    if (this.used + cost > this.limit) {
      this.omitted++;
      return false;
    }
    this.parts.push(block);
    this.used += cost;
    return true;
  }

  /** Add a heading plus as many blocks as fit; the heading is skipped if none do. */
  section(heading: string, blocks: readonly string[], extra = 0): void {
    if (blocks.length === 0) return;
    if (!this.add(heading)) return;
    for (const b of blocks) this.add(b);
    if (extra > 0) this.add(`  … y ${extra} más`);
  }

  toString(): string {
    const tail =
      this.omitted > 0
        ? `\n(${this.omitted} bloque(s) omitidos por espacio; usa la herramienta mcp__pacto__status para verlos.)`
        : '';
    return this.parts.join('\n') + tail;
  }
}

function taskLine(t: Task): string {
  return `- ${t.id} [${STATUS_ES[t.status]}] ${clip(t.title, 160)}`;
}

function isMine(t: Task, me: Me): boolean {
  if (me.agentId !== null) {
    return (
      t.assigneeAgentId === me.agentId ||
      (t.assigneeAgentId === null && t.assigneeMemberId === me.memberId)
    );
  }
  return t.assigneeMemberId === me.memberId;
}

function alertInvolves(a: Alert, me: Me): boolean {
  return (
    a.memberIds.includes(me.memberId) || (me.agentId !== null && a.agentIds.includes(me.agentId))
  );
}

export function alertLine(a: Alert): string {
  const where = [...a.files.slice(0, 3), ...a.symbols.slice(0, 3)].map((x) => inline(x, 120));
  return `- ${a.id} [${SEVERITY_ES[a.severity]}] ${clip(a.title, 200)}${where.length ? ` (${where.join(', ')})` : ''}${a.detail ? `\n  ${clip(a.detail.replace(/\s+/g, ' '), 300)}` : ''}`;
}

export function renderAlerts(alerts: readonly Alert[]): string[] {
  if (alerts.length === 0) return [];
  return [
    wrapUntrusted(alerts.map(alertLine).join('\n'), { kind: 'system', label: 'Radar de Pacto' }),
  ];
}

export function contractLine(c: Contract, dir: Directory): string {
  const consumers = c.consumers.map((x) =>
    x.agentId ? agentName(dir, x.agentId) : memberName(dir, x.memberId),
  );
  return `- ${c.name} v${c.version} (${c.kind}, ${c.id}) · dueño: ${memberName(dir, c.ownerMemberId)}${consumers.length ? ` · consumidores: ${consumers.join(', ')}` : ''}`;
}

export function renderMessage(m: Message, me: Me, dir: Directory): string {
  const to =
    m.to.kind === 'broadcast'
      ? 'todos'
      : m.to.kind === 'agent'
        ? m.to.agentId === me.agentId
          ? 'ti'
          : agentName(dir, m.to.agentId)
        : memberName(dir, m.to.memberId);
  const attrs: Record<string, string> = { id: m.id, to };
  if (m.threadId) attrs.thread = m.threadId;
  return framed(clip(m.body, 1_500), m.from, me, dir, attrs);
}

/** Messages, newest last, capped to the most recent `max`. */
export function renderMessages(
  messages: readonly Message[],
  me: Me,
  dir: Directory,
  max = 10,
): { blocks: string[]; omitted: number } {
  const shown = messages.slice(-max);
  return {
    blocks: shown.map((m) => renderMessage(m, me, dir)),
    omitted: messages.length - shown.length,
  };
}

export interface RoomContextOptions {
  /** Unread inbox messages to append. */
  inbox?: readonly Message[];
  budget?: number;
  /** Heading line identifying the agent. */
  intro?: string;
}

/**
 * Compact room state for an agent: who is doing what, my tasks, open tasks,
 * others' claims, contracts, my alerts, pending decisions and unread messages.
 */
export function renderRoomContext(
  snap: RoomSnapshot,
  me: Me,
  options: RoomContextOptions = {},
): string {
  const b = new Budget(options.budget ?? CONTEXT_BUDGET);
  const dir: Directory = snap;
  if (options.intro) b.add(options.intro);

  // Team activity.
  const others = snap.agents.filter((a) => a.id !== me.agentId && a.status !== 'offline');
  const teamLines = others.slice(0, 12).map((a) => {
    const task = a.currentTaskId ? ` · en ${a.currentTaskId}` : '';
    return `- ${agentName(dir, a.id)} [${a.id}] · ${AGENT_STATUS_ES[a.status]}${task}`;
  });
  b.section('## Equipo activo', teamLines.length ? teamLines : [], Math.max(0, others.length - 12));
  const humans = snap.members.map((m) => `${inline(m.name)} [${m.id}]`).join(', ');
  b.add(`Humanos: ${humans}`);

  // Tasks.
  const live = snap.tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const mine = live.filter((t) => isMine(t, me));
  const open = live.filter(
    (t) => t.status === 'open' && t.assigneeAgentId === null && t.assigneeMemberId === null,
  );
  const othersWork = live.filter(
    (t) => !isMine(t, me) && !open.includes(t) && (t.assigneeAgentId || t.assigneeMemberId),
  );
  const taskBlocks = (list: Task[], max: number) =>
    framedGroups(
      list.slice(0, max).map((t) => ({
        actor: t.createdBy,
        line:
          taskLine(t) +
          (t.dependsOn.length ? ` (depende de ${t.dependsOn.join(', ')})` : '') +
          (t.assigneeMemberId && !isMine(t, me)
            ? ` · asignada a ${t.assigneeAgentId ? agentName(dir, t.assigneeAgentId) : memberName(dir, t.assigneeMemberId)}`
            : ''),
      })),
      me,
      dir,
    );
  b.section('## Mis tareas', taskBlocks(mine, 10), Math.max(0, mine.length - 10));
  b.section('## Tareas abiertas (sin dueño)', taskBlocks(open, 8), Math.max(0, open.length - 8));
  b.section(
    '## Trabajo de otros en curso',
    taskBlocks(othersWork, 8),
    Math.max(0, othersWork.length - 8),
  );

  // Claims by others.
  const foreignClaims = snap.claims.filter(
    (c) => c.memberId !== me.memberId || (me.agentId !== null && c.agentId !== me.agentId),
  );
  const claimLines = foreignClaims.slice(0, 12).map((c) => {
    const who = c.agentId ? agentName(dir, c.agentId) : memberName(dir, c.memberId);
    const scope = c.kind === 'symbol' && c.fileGlob ? ` en \`${inline(c.fileGlob, 120)}\`` : '';
    return `- ${c.id} ${c.kind === 'path' ? 'ruta' : 'símbolo'} \`${inline(c.pattern, 160)}\`${scope} · ${who}`;
  });
  b.section(
    '## Reservas (claims) activas de otros',
    claimLines,
    Math.max(0, foreignClaims.length - 12),
  );

  // Contracts.
  b.section(
    '## Contratos',
    snap.contracts.slice(0, 15).map((c) => contractLine(c, dir)),
    Math.max(0, snap.contracts.length - 15),
  );

  // Alerts that involve me.
  const myAlerts = snap.alerts.filter((a) => a.status === 'open' && alertInvolves(a, me));
  b.section('## Alertas del radar que te involucran', renderAlerts(myAlerts.slice(0, 8)));

  // Pending decisions and handoffs.
  b.section('## Pendientes', renderPending(snap, me));

  if (options.inbox && options.inbox.length > 0) {
    const { blocks, omitted } = renderMessages(options.inbox, me, dir, 10);
    b.section('## Mensajes sin leer', blocks, omitted);
  }
  return b.toString();
}

function isMyActor(actor: ActorRef, me: Me): boolean {
  if (me.agentId !== null) return actor.kind === 'agent' && actor.agentId === me.agentId;
  return actor.kind === 'member' && actor.memberId === me.memberId;
}

/** Handoffs to me, my open/answered questions, proposals and change requests in flight. */
export function renderPending(snap: RoomSnapshot, me: Me): string[] {
  const dir: Directory = snap;
  const out: string[] = [];
  const handoffs = snap.handoffs.filter(
    (h) =>
      h.acceptedAt === null &&
      ((me.agentId !== null && h.toAgentId === me.agentId) ||
        (h.toAgentId === null && h.toMemberId === me.memberId)),
  );
  for (const h of handoffs.slice(0, 5)) {
    out.push(
      `- Traspaso ${h.id} de la tarea ${h.taskId} para ti (acéptalo con mcp__pacto__handoff_accept). Contexto:`,
    );
    out.push(framed(clip(h.context, 1_500), h.from, me, dir, { handoff: h.id }));
  }
  const myQuestions = snap.questions.filter((q) => isMyActor(q.askedBy, me));
  for (const q of myQuestions.filter((x) => x.status === 'open').slice(0, 5)) {
    out.push(
      `- Pregunta ${q.id} a ${memberName(dir, q.toMemberId)} sin responder${q.taskId ? ` (bloquea ${q.taskId})` : ''}.`,
    );
  }
  const answered = myQuestions
    .filter((x) => x.status === 'answered' && x.answer)
    .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))
    .slice(0, 3);
  for (const q of answered) {
    out.push(`- Respuesta de ${memberName(dir, q.toMemberId)} a tu pregunta ${q.id}:`);
    out.push(
      framed(clip(q.answer ?? '', 1_500), { kind: 'member', memberId: q.toMemberId }, me, dir, {
        question: q.id,
      }),
    );
  }
  const involved = new Set(
    snap.contracts
      .filter(
        (c) =>
          c.ownerMemberId === me.memberId ||
          c.consumers.some(
            (x) => x.memberId === me.memberId || (me.agentId !== null && x.agentId === me.agentId),
          ),
      )
      .map((c) => c.id),
  );
  const proposals = snap.proposals.filter(
    (p) => p.status === 'pending' && (involved.has(p.contractId) || isMyActor(p.proposedBy, me)),
  );
  for (const p of proposals.slice(0, 5)) {
    const c = snap.contracts.find((x) => x.id === p.contractId);
    const waiting = p.requiredApprovers
      .filter((id) => !p.reviews.some((r) => r.memberId === id))
      .map((id) => memberName(dir, id));
    out.push(
      `- Propuesta ${p.id} sobre ${c ? `${c.name} v${c.version}` : p.contractId}; espera aprobación de: ${waiting.join(', ') || 'nadie'} (solo humanos aprueban, desde el dashboard). Resumen:`,
    );
    out.push(framed(clip(p.summary, 800), p.proposedBy, me, dir, { proposal: p.id }));
  }
  const requests = snap.taskChangeRequests.filter(
    (r) => r.status === 'pending' && isMyActor(r.requestedBy, me),
  );
  for (const r of requests.slice(0, 5)) {
    out.push(
      `- Tu solicitud de cambio ${r.id} sobre ${r.taskId} espera la decisión de ${memberName(dir, r.approverMemberId)}.`,
    );
  }
  return out;
}

/** Notifications from new events that concern this agent (for UserPromptSubmit). */
export function renderEventUpdates(
  events: readonly PactoEvent[],
  snap: RoomSnapshot,
  me: Me,
): string[] {
  const dir: Directory = snap;
  const out: string[] = [];
  const alerts: Alert[] = [];
  for (const e of events) {
    if (isMyActor(e.actor, me)) continue;
    switch (e.type) {
      case 'alert.raised':
        if (alertInvolves(e.data.alert, me)) alerts.push(e.data.alert);
        break;
      case 'task.handoff': {
        const h = e.data.handoff;
        if (
          (me.agentId !== null && h.toAgentId === me.agentId) ||
          (h.toAgentId === null && h.toMemberId === me.memberId)
        ) {
          out.push(`- Nuevo traspaso ${h.id} de la tarea ${h.taskId} para ti. Contexto:`);
          out.push(framed(clip(h.context, 1_500), h.from, me, dir, { handoff: h.id }));
        }
        break;
      }
      case 'question.answered': {
        const q = e.data.question;
        if (isMyActor(q.askedBy, me) && q.answer) {
          out.push(`- ${memberName(dir, q.toMemberId)} respondió tu pregunta ${q.id}:`);
          out.push(framed(clip(q.answer, 1_500), e.actor, me, dir, { question: q.id }));
        }
        break;
      }
      case 'contract.versioned': {
        const c = e.data.contract;
        out.push(
          `- El contrato ${c.name} subió de v${e.data.previousVersion} a v${c.version}. Revisa si tu código lo usa (mcp__pacto__contract_get).`,
        );
        break;
      }
      case 'proposal.resolved': {
        const p = e.data.proposal;
        if (isMyActor(p.proposedBy, me)) {
          const verdict =
            p.status === 'approved' ? 'aprobada' : p.status === 'rejected' ? 'rechazada' : p.status;
          out.push(`- Tu propuesta ${p.id} fue ${verdict}.`);
        }
        break;
      }
      case 'task_change.resolved': {
        const r = e.data.request;
        if (isMyActor(r.requestedBy, me)) {
          out.push(
            `- Tu solicitud de cambio ${r.id} sobre ${r.taskId} fue ${r.status === 'approved' ? 'aprobada' : 'rechazada'} por ${memberName(dir, r.approverMemberId)}.`,
          );
        }
        break;
      }
      case 'task.updated': {
        const t = e.data.task;
        if (isMine(t, me)) {
          out.push(`- Tu tarea ${t.id} cambió (${e.data.changed.join(', ')}):`);
          out.push(framed(taskLine(t), e.actor, me, dir));
        }
        break;
      }
      default:
        break;
    }
  }
  return [...out.slice(0, 24), ...renderAlerts(alerts.slice(0, 8))];
}
