import type { RoomSnapshot } from '@pacto/protocol';
import { UserError } from '../errors.js';
import { clientFor, loadProject, type ProjectContext } from '../project.js';
import { agentName, inline, memberName } from '../render.js';

export function requireProject(
  cwd: string,
  env: NodeJS.ProcessEnv,
): ProjectContext & {
  member: NonNullable<ProjectContext['member']>;
} {
  const project = loadProject(cwd, env);
  if (!project) {
    throw new UserError('Este directorio no está unido a una room de Pacto. Ejecuta `pacto init`.');
  }
  if (!project.member) {
    throw new UserError(
      `No tienes credenciales para la room "${project.config.roomName}" en esta máquina. Ejecuta \`pacto init --join <código> --name <tu nombre>\`.`,
    );
  }
  return project as ProjectContext & { member: NonNullable<ProjectContext['member']> };
}

const STATUS: Record<string, string> = {
  open: 'abierta',
  claimed: 'reclamada',
  in_progress: 'en curso',
  blocked: 'bloqueada',
  review: 'en revisión',
  done: 'hecha',
  cancelled: 'cancelada',
};

/** Human-readable room summary for the terminal (no agent framing needed: a person reads it). */
export function renderHumanStatus(snap: RoomSnapshot, memberId: string): string {
  const lines: string[] = [];
  lines.push(
    `Room "${inline(snap.room.name)}" (${snap.room.id}) · eres ${memberName(snap, memberId)}`,
  );
  lines.push('');
  lines.push('Equipo:');
  for (const m of snap.members) {
    const agents = snap.agents.filter((a) => a.memberId === m.id && a.status !== 'offline');
    const desc = agents.length
      ? agents
          .map(
            (a) =>
              `${inline(a.label)} (${a.tool}, ${a.status}${a.currentTaskId ? `, en ${a.currentTaskId}` : ''})`,
          )
          .join('; ')
      : 'sin agentes activos';
    lines.push(`  ${inline(m.name)}${m.role === 'owner' ? ' (dueño)' : ''}: ${desc}`);
  }
  const live = snap.tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  lines.push('');
  lines.push(`Tareas vigentes (${live.length}):`);
  for (const t of live.slice(0, 30)) {
    const who = t.assigneeAgentId
      ? agentName(snap, t.assigneeAgentId)
      : t.assigneeMemberId
        ? memberName(snap, t.assigneeMemberId)
        : 'sin dueño';
    lines.push(`  ${t.id} [${STATUS[t.status] ?? t.status}] ${inline(t.title, 120)} · ${who}`);
  }
  if (snap.claims.length) {
    lines.push('');
    lines.push('Reservas activas:');
    for (const c of snap.claims.slice(0, 30)) {
      const who = c.agentId ? agentName(snap, c.agentId) : memberName(snap, c.memberId);
      lines.push(`  ${c.id} ${c.kind} ${inline(c.pattern, 120)} · ${who}`);
    }
  }
  if (snap.contracts.length) {
    lines.push('');
    lines.push('Contratos:');
    for (const c of snap.contracts) {
      lines.push(
        `  ${c.name} v${c.version} (${c.kind}) · dueño ${memberName(snap, c.ownerMemberId)}`,
      );
    }
  }
  const alerts = snap.alerts.filter((a) => a.status === 'open');
  if (alerts.length) {
    lines.push('');
    lines.push(`Alertas abiertas (${alerts.length}):`);
    for (const a of alerts.slice(0, 20)) lines.push(`  [${a.severity}] ${inline(a.title, 160)}`);
  }
  const waiting = [
    ...snap.questions
      .filter((q) => q.status === 'open' && q.toMemberId === memberId)
      .map((q) => `  Pregunta ${q.id}: ${inline(q.body, 160)}`),
    ...snap.proposals
      .filter(
        (p) =>
          p.status === 'pending' &&
          p.requiredApprovers.includes(memberId) &&
          !p.reviews.some((r) => r.memberId === memberId),
      )
      .map((p) => `  Propuesta ${p.id}: ${inline(p.summary, 160)}`),
    ...snap.taskChangeRequests
      .filter((r) => r.status === 'pending' && r.approverMemberId === memberId)
      .map((r) => `  Solicitud ${r.id} sobre ${r.taskId}: ${inline(r.reason, 160)}`),
  ];
  if (waiting.length) {
    lines.push('');
    lines.push('Esperan tu decisión (en el dashboard):');
    lines.push(...waiting);
  }
  return lines.join('\n');
}

export async function statusCommand(
  cwd: string,
  env: NodeJS.ProcessEnv,
  out: (s: string) => void,
): Promise<void> {
  const project = requireProject(cwd, env);
  const client = clientFor(project.server, project.member.token, 10_000);
  const [snap, me] = await Promise.all([client.call('state'), client.call('me')]);
  out(renderHumanStatus(snap, me.member.id));
  out('');
  out(`Dashboard: ${project.server}`);
}

export async function whoamiCommand(
  cwd: string,
  env: NodeJS.ProcessEnv,
  out: (s: string) => void,
): Promise<void> {
  const project = requireProject(cwd, env);
  const client = clientFor(project.server, project.member.token, 10_000);
  const me = await client.call('me');
  out(
    `${inline(me.member.name)} (${me.member.id}, ${me.member.role === 'owner' ? 'dueño' : 'integrante'})`,
  );
  out(`Room: ${inline(me.room.name)} (${me.room.id})`);
  out(`Servidor: ${project.server}`);
  out(`Repo: ${project.repoRoot}`);
}
