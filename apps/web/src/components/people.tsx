'use client';
import type { ActorRef } from '@pacto/protocol';
import { TOOL_LABEL } from '../lib/labels';
import { actorInfo, agentById, memberName } from '../lib/selectors';
import { useRoom } from './room-context';
import { Avatar, Badge } from './ui';
import s from './views/views.module.css';

/** Who did something. Agents are always marked as such, with their human. */
export function ActorChip({ actor, compact = false }: { actor: ActorRef; compact?: boolean }) {
  const { snapshot } = useRoom();
  const info = actorInfo(snapshot, actor);
  if (info.kind === 'agent' && info.agentId) {
    const agent = agentById(snapshot, info.agentId);
    return (
      <span className={s.row} data-actor-kind="agent">
        {compact ? null : <Avatar name={agent?.label ?? '?'} agent />}
        <span>
          <strong>{agent?.label ?? 'agente desconocido'}</strong>
          <span className={s.meta}>
            {' '}
            {agent ? TOOL_LABEL[agent.tool] : ''} · de {memberName(snapshot, info.memberId ?? '')}
          </span>
        </span>
        <Badge tone="agent">agente</Badge>
      </span>
    );
  }
  return (
    <span className={s.row} data-actor-kind={info.kind}>
      {compact ? null : <Avatar name={info.label} />}
      <strong>{info.label}</strong>
    </span>
  );
}

export function MemberName({ id }: { id: string }) {
  const { snapshot, identity } = useRoom();
  return (
    <span>
      {memberName(snapshot, id)}
      {id === identity.member.id ? <span className={s.meta}> (tú)</span> : null}
    </span>
  );
}

export function AgentName({ id }: { id: string }) {
  const { snapshot } = useRoom();
  const a = agentById(snapshot, id);
  if (!a) return <span className={s.meta}>agente desconocido</span>;
  return (
    <span>
      {a.label}{' '}
      <span className={s.meta}>
        ({TOOL_LABEL[a.tool]} · {memberName(snapshot, a.memberId)})
      </span>
    </span>
  );
}
