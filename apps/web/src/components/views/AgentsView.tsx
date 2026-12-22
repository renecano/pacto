'use client';
import { useMemo } from 'react';
import type { Claim, WorkingSet } from '@pacto/protocol';
import {
  AGENT_STATUS_LABEL,
  SYMBOL_CHANGE_LABEL,
  SYMBOL_KIND_LABEL,
  TASK_STATUS_LABEL,
  TOOL_LABEL,
  clockTime,
  relativeTime,
  untilTime,
} from '../../lib/labels';
import { selectLanes, type ActivityEntry, type AgentLane } from '../../lib/selectors';
import { formatRoute } from '../../lib/route';
import { useRoom } from '../room-context';
import { Avatar, Badge, EmptyState, ExpandableText, Mono, StatusDot } from '../ui';
import s from './views.module.css';

const FILE_STATUS_LETTER = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } as const;
const ACTIVITY_LABEL: Record<ActivityEntry['kind'], string> = {
  edit: 'edición',
  progress: 'avance',
  task: 'tarea',
  claim: 'reserva',
  handoff: 'traspaso',
  question: 'pregunta',
  message: 'mensaje',
  contract: 'contrato',
};

export function AgentsView() {
  const { snapshot, state, identity, now } = useRoom();
  const lanes = useMemo(
    () => selectLanes(snapshot, state.recent, now, identity.member.id),
    [snapshot, state.recent, now, identity.member.id],
  );
  const agentCount = snapshot.agents.length;

  return (
    <div className={s.view}>
      <div className={s.header}>
        <div>
          <h1>Agentes</h1>
          <p className={s.subtitle}>
            Un carril por agente, agrupado por persona: qué tarea tiene, qué está tocando sin commit
            y qué reservó.
          </p>
        </div>
      </div>
      {agentCount === 0 ? (
        <EmptyState title="Todavía no hay agentes en la room" testId="agents-empty">
          Cada integrante registra la sesión de su agente (Claude Code, Codex, Cursor) al conectar
          su repo; aparecerá aquí en cuanto lo haga.
        </EmptyState>
      ) : null}
      {lanes.map((group) => (
        <section
          key={group.member.id}
          className={s.memberGroup}
          data-testid={`member-${group.member.id}`}
        >
          <div className={s.memberHead}>
            <Avatar name={group.member.name} />
            <h2>
              {group.member.name}
              {group.member.id === identity.member.id ? (
                <span className={s.meta}> (tú)</span>
              ) : null}
            </h2>
            {group.member.role === 'owner' ? <Badge>dueña/o de la room</Badge> : null}
            <span className={s.meta}>
              {group.agents.length === 1 ? '1 agente' : `${group.agents.length} agentes`}
            </span>
          </div>
          {group.agents.length === 0 &&
          group.memberClaims.length === 0 &&
          group.workingSets.length === 0 ? (
            <p className={s.meta}>Sin agentes registrados.</p>
          ) : null}
          <div className={s.lanes}>
            {group.agents.map((lane) => (
              <AgentLaneCard key={lane.agent.id} lane={lane} now={now} />
            ))}
            {group.memberClaims.length > 0 || group.workingSets.length > 0 ? (
              <article className={s.lane} data-testid={`member-direct-${group.member.id}`}>
                <div className={s.cardHeader}>
                  <span className={s.cardTitle}>Trabajo directo de {group.member.name}</span>
                  <span className={s.meta}>sin agente</span>
                </div>
                {group.workingSets.map((ws) => (
                  <WorkingSetBlock key={ws.clientId} ws={ws} now={now} />
                ))}
                <ClaimsBlock claims={group.memberClaims} now={now} />
              </article>
            ) : null}
          </div>
        </section>
      ))}
    </div>
  );
}

function AgentLaneCard({ lane, now }: { lane: AgentLane; now: number }) {
  const { agent, currentTask, claims, workingSets, activity } = lane;
  return (
    <article
      className={`${s.lane} ${agent.status === 'offline' ? s.laneOffline : ''}`}
      data-testid={`lane-${agent.id}`}
      data-status={agent.status}
      aria-label={`${agent.label}, ${TOOL_LABEL[agent.tool]}, ${AGENT_STATUS_LABEL[agent.status]}`}
    >
      <div className={s.cardHeader}>
        <StatusDot status={agent.status} />
        <span className={s.cardTitle}>{agent.label}</span>
        <Badge tone="agent">{TOOL_LABEL[agent.tool]}</Badge>
        <span className={s.grow} />
        <span className={s.meta} title={new Date(agent.lastSeenAt).toISOString()}>
          {AGENT_STATUS_LABEL[agent.status]} · {relativeTime(agent.lastSeenAt, now)}
        </span>
      </div>

      <div className={s.stack}>
        <span className={s.subhead}>Tarea actual</span>
        {currentTask ? (
          <a href={formatRoute({ view: 'tasks', id: currentTask.id })} className={s.row}>
            <span>{currentTask.title}</span>
            <Badge>{TASK_STATUS_LABEL[currentTask.status]}</Badge>
          </a>
        ) : (
          <span className={s.meta}>Sin tarea asignada.</span>
        )}
      </div>

      <div className={s.stack}>
        <span className={s.subhead}>Actividad</span>
        {activity.length === 0 ? (
          <span className={s.meta}>Sin actividad reciente.</span>
        ) : (
          <ul className={s.list} data-testid={`activity-${agent.id}`}>
            {activity.map((a) => (
              <li key={a.seq} className={s.listItem}>
                <span className={s.time} title={relativeTime(a.at, now)}>
                  {clockTime(a.at)}
                </span>
                <Badge>{ACTIVITY_LABEL[a.kind]}</Badge>
                <span className={s.grow}>
                  {a.kind === 'progress' ? (
                    <ExpandableText text={a.text} limit={140} />
                  ) : (
                    <span>{a.text}</span>
                  )}
                  {a.path ? (
                    <>
                      {' '}
                      <Mono>{a.path}</Mono>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {workingSets.map((ws) => (
        <WorkingSetBlock key={ws.clientId} ws={ws} now={now} />
      ))}
      <ClaimsBlock claims={claims} now={now} />
    </article>
  );
}

function WorkingSetBlock({ ws, now }: { ws: WorkingSet; now: number }) {
  const symbolCount = ws.files.reduce((n, f) => n + f.symbols.length, 0);
  return (
    <div className={s.stack} data-testid={`workingset-${ws.clientId}`}>
      <div className={s.row}>
        <span className={s.subhead}>Cambios sin commit</span>
        <span className={s.meta}>
          {ws.files.length} archivos · {symbolCount} símbolos
          {ws.branch ? (
            <>
              {' '}
              · <Mono>{ws.branch}</Mono>
            </>
          ) : null}{' '}
          · {relativeTime(ws.receivedAt, now)}
        </span>
      </div>
      {ws.files.map((f) => (
        <div key={f.path} className={s.fileRow}>
          <div className={s.row}>
            <span className={s.fileStatus} data-status={f.status} title={f.status}>
              {FILE_STATUS_LETTER[f.status]}
            </span>
            <Mono>{f.path}</Mono>
            {f.language === null ? <span className={s.meta}>sin análisis</span> : null}
          </div>
          {f.symbols.map((sym) => (
            <div key={sym.name} className={s.symbol} data-testid="symbol-change">
              {sym.signatureChanged ? (
                <span
                  className={s.sigMark}
                  title="Cambió la firma: puede romper a quien lo use"
                  aria-label="firma cambiada"
                >
                  ⚠
                </span>
              ) : null}
              <Mono>{sym.name}</Mono>
              <span className={s.meta}>
                {SYMBOL_KIND_LABEL[sym.kind]} {SYMBOL_CHANGE_LABEL[sym.change]}
                {sym.exported ? ' · exportado' : ''}
              </span>
              {sym.signatureChanged ? <Badge tone="crit">firma</Badge> : null}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function ClaimsBlock({ claims, now }: { claims: Claim[]; now: number }) {
  if (claims.length === 0) return null;
  return (
    <div className={s.stack}>
      <span className={s.subhead}>Reservas</span>
      <ul className={s.list}>
        {claims.map((c) => (
          <li key={c.id} className={s.listItem} data-testid={`claim-${c.id}`}>
            <Badge>{c.kind === 'path' ? 'ruta' : 'símbolo'}</Badge>
            <Mono>{c.pattern}</Mono>
            {c.fileGlob ? (
              <span className={s.meta}>
                en <Mono>{c.fileGlob}</Mono>
              </span>
            ) : null}
            {c.expiresAt ? (
              <span className={s.meta}>vence {untilTime(c.expiresAt, now)}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
