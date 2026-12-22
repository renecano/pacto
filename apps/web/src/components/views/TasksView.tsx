'use client';
import { useEffect, useMemo, useRef } from 'react';
import { TASK_STATUS_LABEL, relativeTime } from '../../lib/labels';
import { formatRoute } from '../../lib/route';
import { selectBoard, type BoardCard } from '../../lib/selectors';
import { ActorChip, AgentName, MemberName } from '../people';
import { useRoom } from '../room-context';
import { Badge, EmptyState, ExpandableText, Mono } from '../ui';
import s from './views.module.css';

export function TasksView({ selectedId }: { selectedId: string | null }) {
  const { snapshot } = useRoom();
  const board = useMemo(() => selectBoard(snapshot), [snapshot]);
  const total = snapshot.tasks.length;

  return (
    <div className={s.view}>
      <div className={s.header}>
        <div>
          <h1>Tareas</h1>
          <p className={s.subtitle}>
            {total === 1 ? '1 tarea' : `${total} tareas`} por estado, con sus dependencias,
            traspasos y preguntas pendientes.
          </p>
        </div>
      </div>
      {total === 0 ? (
        <EmptyState title="No hay tareas todavía" testId="tasks-empty">
          Los agentes crean y reclaman tareas desde su herramienta; también puede hacerlo cualquier
          integrante.
        </EmptyState>
      ) : (
        <div className={s.board} data-testid="task-board">
          {board.map((col) => (
            <section
              key={col.status}
              className={s.column}
              aria-label={`${TASK_STATUS_LABEL[col.status]}: ${col.cards.length}`}
              data-testid={`column-${col.status}`}
            >
              <div className={s.columnHead}>
                <span>{TASK_STATUS_LABEL[col.status]}</span>
                <span>{col.cards.length}</span>
              </div>
              {col.cards.length === 0 ? <div className={s.columnEmpty}>Vacía</div> : null}
              {col.cards.map((card) => (
                <TaskCard key={card.task.id} card={card} selected={card.task.id === selectedId} />
              ))}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function TaskCard({ card, selected }: { card: BoardCard; selected: boolean }) {
  const { now } = useRoom();
  const ref = useRef<HTMLElement>(null);
  const { task, blockedBy, pendingHandoffs, openQuestions, pendingChanges } = card;
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'center', inline: 'center' });
  }, [selected]);
  const isBlocked = task.status === 'blocked' || blockedBy.length > 0;
  return (
    <article
      ref={ref}
      className={`${s.taskCard} ${isBlocked ? s.taskBlocked : ''} ${selected ? s.cardHighlight : ''}`}
      data-testid={`task-${task.id}`}
      aria-current={selected ? 'true' : undefined}
    >
      <div className={s.cardTitle}>{task.title}</div>
      {task.description ? (
        <ExpandableText text={task.description} limit={140} className={s.dim} />
      ) : null}
      <div className={s.row}>
        {card.assigneeAgent ? (
          <AgentName id={card.assigneeAgent.id} />
        ) : card.assigneeMember ? (
          <MemberName id={card.assigneeMember.id} />
        ) : (
          <span className={s.meta}>Sin asignar</span>
        )}
      </div>
      {blockedBy.length > 0 ? (
        <div className={s.stack} data-testid="blocked-by">
          <span className={s.subhead}>Bloqueada por</span>
          {blockedBy.map((d) =>
            d.task ? (
              <a key={d.id} href={formatRoute({ view: 'tasks', id: d.id })} className={s.row}>
                <Badge tone="crit">{TASK_STATUS_LABEL[d.task.status]}</Badge>
                <span>{d.task.title}</span>
              </a>
            ) : (
              <span key={d.id} className={s.row}>
                <Badge tone="crit">desconocida</Badge>
                <Mono>{d.id}</Mono>
              </span>
            ),
          )}
        </div>
      ) : null}
      {pendingHandoffs.map((h) => (
        <div key={h.id} className={s.stack} data-testid="pending-handoff">
          <div className={s.row}>
            <Badge tone="info">traspaso pendiente</Badge>
            <span className={s.meta}>
              para{' '}
              {h.toAgentId ? (
                <AgentName id={h.toAgentId} />
              ) : h.toMemberId ? (
                <MemberName id={h.toMemberId} />
              ) : (
                'quien lo tome'
              )}
            </span>
          </div>
          <ExpandableText text={h.context} limit={160} className={s.dim} />
        </div>
      ))}
      {openQuestions.map((q) => (
        <div key={q.id} className={s.stack} data-testid="open-question">
          <div className={s.row}>
            <Badge tone="warn">pregunta para {<MemberName id={q.toMemberId} />}</Badge>
          </div>
          <ExpandableText text={q.body} limit={160} className={s.dim} />
          <a href={formatRoute({ view: 'approvals', id: null })} className={s.meta}>
            Ver en aprobaciones
          </a>
        </div>
      ))}
      {pendingChanges.map((r) => (
        <div key={r.id} className={s.row} data-testid="pending-change">
          <Badge tone="accent">cambio solicitado</Badge>
          <span className={s.meta}>
            por <ActorChip actor={r.requestedBy} compact />
          </span>
        </div>
      ))}
      <div className={s.row}>
        <Mono>{task.id}</Mono>
        <span className={s.grow} />
        <span className={s.meta}>
          v{task.version} · {relativeTime(task.updatedAt, now)}
        </span>
      </div>
    </article>
  );
}
