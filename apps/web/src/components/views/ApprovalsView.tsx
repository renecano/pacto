'use client';
import { useMemo, useState } from 'react';
import type {
  Proposal,
  Question,
  RoomSnapshot,
  Task,
  TaskChange,
  TaskChangeRequest,
} from '@pacto/protocol';
import { CONTRACT_KIND_LABEL, TASK_STATUS_LABEL, dateTime, relativeTime } from '../../lib/labels';
import { formatRoute } from '../../lib/route';
import {
  agentName,
  contractById,
  memberName,
  selectApprovals,
  taskById,
} from '../../lib/selectors';
import { DiffView } from '../DiffView';
import { ActorChip, MemberName } from '../people';
import { HUMAN_ONLY_REASON, useAction, useRoom } from '../room-context';
import {
  Badge,
  Button,
  EmptyState,
  ErrorNote,
  ExpandableText,
  Mono,
  Note,
  textareaClass,
} from '../ui';
import s from './views.module.css';

export function ApprovalsView() {
  const { snapshot, identity, isHuman } = useRoom();
  const approvals = useMemo(
    () => selectApprovals(snapshot, identity.member.id),
    [snapshot, identity.member.id],
  );

  return (
    <div className={s.view}>
      <div className={s.header}>
        <div>
          <h1>Aprobaciones</h1>
          <p className={s.subtitle}>
            Lo que espera una decisión de {identity.member.name}: cambios de contrato que consumes,
            preguntas bloqueantes y pedidos para cambiar tus tareas. Ningún agente puede decidir
            esto por ti.
          </p>
        </div>
      </div>
      {isHuman ? null : <Note testId="approvals-readonly">{HUMAN_ONLY_REASON}</Note>}
      {approvals.total === 0 ? (
        <EmptyState title="Nada pendiente" testId="approvals-empty">
          Cuando un agente proponga cambiar un contrato que consumes, te haga una pregunta o pida
          cambiar una de tus tareas, aparecerá aquí.
        </EmptyState>
      ) : null}

      {approvals.proposals.length > 0 ? (
        <section className={s.section} data-testid="approvals-proposals">
          <h2 className={s.sectionTitle}>
            Propuestas de contrato <Badge tone="accent">{approvals.proposals.length}</Badge>
          </h2>
          {approvals.proposals.map((p) => (
            <ProposalCard key={p.id} proposal={p} />
          ))}
        </section>
      ) : null}

      {approvals.questions.length > 0 ? (
        <section className={s.section} data-testid="approvals-questions">
          <h2 className={s.sectionTitle}>
            Preguntas para ti <Badge tone="warn">{approvals.questions.length}</Badge>
          </h2>
          {approvals.questions.map((q) => (
            <QuestionCard key={q.id} question={q} />
          ))}
        </section>
      ) : null}

      {approvals.taskChanges.length > 0 ? (
        <section className={s.section} data-testid="approvals-task-changes">
          <h2 className={s.sectionTitle}>
            Cambios pedidos en tus tareas{' '}
            <Badge tone="accent">{approvals.taskChanges.length}</Badge>
          </h2>
          {approvals.taskChanges.map((r) => (
            <TaskChangeCard key={r.id} request={r} />
          ))}
        </section>
      ) : null}
    </div>
  );
}

function DisabledReason() {
  const { isHuman } = useRoom();
  return isHuman ? null : <span className={s.meta}>Deshabilitado: requiere un token humano.</span>;
}

function ProposalCard({ proposal }: { proposal: Proposal }) {
  const { snapshot, store, isHuman, now } = useRoom();
  const action = useAction();
  const [comment, setComment] = useState('');
  const contract = contractById(snapshot, proposal.contractId);
  const stale = contract ? proposal.baseVersion !== contract.version : false;

  const review = (decision: 'approve' | 'reject') =>
    action.run(() =>
      store.client.call('reviewProposal', {
        params: { id: proposal.id },
        body: { decision, comment: comment.trim() ? comment.trim() : null },
      }),
    );

  return (
    <article className={`${s.card} ${s.cardHighlight}`} data-testid={`proposal-${proposal.id}`}>
      <div className={s.cardHeader}>
        <span className={s.cardTitle}>
          {contract ? (
            <a href={formatRoute({ view: 'contracts', id: contract.id })}>
              <Mono>{contract.name}</Mono>
            </a>
          ) : (
            <Mono>{proposal.contractId}</Mono>
          )}
        </span>
        {contract ? <Badge>{CONTRACT_KIND_LABEL[contract.kind]}</Badge> : null}
        <Badge tone="accent">
          v{proposal.baseVersion} → v{proposal.baseVersion + 1}
        </Badge>
        <span className={s.grow} />
        <span className={s.meta} title={dateTime(proposal.createdAt)}>
          {relativeTime(proposal.createdAt, now)}
        </span>
      </div>
      <div className={s.row}>
        <span className={s.meta}>Propone</span>
        <ActorChip actor={proposal.proposedBy} />
      </div>
      <ExpandableText text={proposal.summary} testId="proposal-summary" />
      {stale ? (
        <ErrorNote>
          Esta propuesta se escribió sobre v{proposal.baseVersion} y el contrato ya va en v
          {contract?.version}. El diff compara contra la versión actual.
        </ErrorNote>
      ) : null}
      {proposal.requiredApprovers.length > 1 ? (
        <div className={s.row}>
          <span className={s.meta}>Aprueban:</span>
          {proposal.requiredApprovers.map((m) => {
            const r = proposal.reviews.find((x) => x.memberId === m);
            return (
              <Badge key={m} tone={r ? (r.decision === 'approve' ? 'ok' : 'crit') : 'neutral'}>
                {memberName(snapshot, m)}:{' '}
                {r ? (r.decision === 'approve' ? 'aprobó' : 'rechazó') : 'pendiente'}
              </Badge>
            );
          })}
        </div>
      ) : null}
      {contract ? (
        <DiffView
          before={contract.content}
          after={proposal.content}
          beforeLabel={`actual v${contract.version}`}
          afterLabel="propuesta"
          testId="proposal-diff"
        />
      ) : (
        <ErrorNote>El contrato de esta propuesta ya no está en la room.</ErrorNote>
      )}
      <div className={s.form}>
        <label className={s.subhead} htmlFor={`comment-${proposal.id}`}>
          Comentario (opcional, lo verán el autor y los agentes)
        </label>
        <textarea
          id={`comment-${proposal.id}`}
          className={textareaClass}
          value={comment}
          maxLength={8000}
          disabled={!isHuman}
          onChange={(e) => setComment(e.target.value)}
          data-testid="proposal-comment"
        />
        <div className={s.actions}>
          <Button
            variant="primary"
            disabled={!isHuman}
            title={isHuman ? undefined : HUMAN_ONLY_REASON}
            pending={action.pending}
            onClick={() => void review('approve')}
            data-testid="proposal-approve"
          >
            Aprobar
          </Button>
          <Button
            variant="danger"
            disabled={!isHuman}
            title={isHuman ? undefined : HUMAN_ONLY_REASON}
            pending={action.pending}
            onClick={() => void review('reject')}
            data-testid="proposal-reject"
          >
            Rechazar
          </Button>
          <DisabledReason />
        </div>
        {action.error ? <ErrorNote testId="proposal-error">{action.error}</ErrorNote> : null}
      </div>
    </article>
  );
}

function QuestionCard({ question }: { question: Question }) {
  const { snapshot, store, isHuman, now } = useRoom();
  const action = useAction();
  const [answer, setAnswer] = useState('');
  const task = question.taskId ? taskById(snapshot, question.taskId) : undefined;

  const send = () =>
    action.run(() =>
      store.client.call('answerQuestion', {
        params: { id: question.id },
        body: { answer: answer.trim() },
      }),
    );

  return (
    <article className={s.card} data-testid={`question-${question.id}`}>
      <div className={s.cardHeader}>
        <ActorChip actor={question.askedBy} />
        <span className={s.grow} />
        {task ? (
          <a href={formatRoute({ view: 'tasks', id: task.id })} className={s.meta}>
            bloquea «{task.title}»
          </a>
        ) : null}
        <span className={s.meta}>{relativeTime(question.createdAt, now)}</span>
      </div>
      <ExpandableText text={question.body} testId="question-body" />
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault();
          if (answer.trim()) void send();
        }}
      >
        <label className={s.subhead} htmlFor={`answer-${question.id}`}>
          Tu respuesta
        </label>
        <textarea
          id={`answer-${question.id}`}
          className={textareaClass}
          value={answer}
          maxLength={8000}
          disabled={!isHuman}
          onChange={(e) => setAnswer(e.target.value)}
          data-testid="question-answer"
        />
        <div className={s.actions}>
          <Button
            type="submit"
            variant="primary"
            disabled={!isHuman || !answer.trim()}
            title={isHuman ? undefined : HUMAN_ONLY_REASON}
            pending={action.pending}
            data-testid="question-submit"
          >
            Responder
          </Button>
          <DisabledReason />
        </div>
        {action.error ? <ErrorNote>{action.error}</ErrorNote> : null}
      </form>
    </article>
  );
}

const CHANGE_FIELD_LABEL: Record<keyof TaskChange, string> = {
  title: 'Título',
  description: 'Descripción',
  status: 'Estado',
  assigneeAgentId: 'Agente asignado',
  assigneeMemberId: 'Persona asignada',
  dependsOn: 'Depende de',
};

function describeValue(snapshot: RoomSnapshot, field: keyof TaskChange, value: unknown): string {
  if (value === null || value === undefined) return '—';
  switch (field) {
    case 'status':
      return TASK_STATUS_LABEL[value as Task['status']];
    case 'assigneeAgentId':
      return agentName(snapshot, value as string);
    case 'assigneeMemberId':
      return memberName(snapshot, value as string);
    case 'dependsOn': {
      const ids = value as string[];
      return ids.length === 0
        ? 'nada'
        : ids.map((id) => taskById(snapshot, id)?.title ?? id).join(', ');
    }
    default:
      return String(value);
  }
}

function TaskChangeCard({ request }: { request: TaskChangeRequest }) {
  const { snapshot, store, isHuman, now } = useRoom();
  const action = useAction();
  const task = taskById(snapshot, request.taskId);
  const fields = (Object.keys(request.change) as Array<keyof TaskChange>).filter(
    (k) => request.change[k] !== undefined,
  );

  const decide = (decision: 'approve' | 'reject') =>
    action.run(() =>
      store.client.call('decideTaskChange', { params: { id: request.id }, body: { decision } }),
    );

  return (
    <article className={s.card} data-testid={`task-change-${request.id}`}>
      <div className={s.cardHeader}>
        <ActorChip actor={request.requestedBy} />
        <span className={s.meta}>pide cambiar</span>
        {task ? (
          <a href={formatRoute({ view: 'tasks', id: task.id })} className={s.cardTitle}>
            {task.title}
          </a>
        ) : (
          <Mono>{request.taskId}</Mono>
        )}
        <span className={s.grow} />
        <span className={s.meta}>{relativeTime(request.createdAt, now)}</span>
      </div>
      <div className={s.stack}>
        <span className={s.subhead}>Motivo</span>
        <ExpandableText text={request.reason} testId="task-change-reason" />
      </div>
      <table className={s.table} data-testid="task-change-diff">
        <thead>
          <tr>
            <th scope="col">Campo</th>
            <th scope="col">Ahora</th>
            <th scope="col">Pedido</th>
          </tr>
        </thead>
        <tbody>
          {fields.map((f) => (
            <tr key={f}>
              <td>{CHANGE_FIELD_LABEL[f]}</td>
              <td className={s.dim}>{task ? describeValue(snapshot, f, task[f]) : '—'}</td>
              <td>
                <strong>{describeValue(snapshot, f, request.change[f])}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className={s.actions}>
        <Button
          variant="primary"
          disabled={!isHuman}
          title={isHuman ? undefined : HUMAN_ONLY_REASON}
          pending={action.pending}
          onClick={() => void decide('approve')}
          data-testid="task-change-approve"
        >
          Aprobar cambio
        </Button>
        <Button
          variant="danger"
          disabled={!isHuman}
          title={isHuman ? undefined : HUMAN_ONLY_REASON}
          pending={action.pending}
          onClick={() => void decide('reject')}
          data-testid="task-change-reject"
        >
          Rechazar
        </Button>
        <DisabledReason />
        <span className={s.meta}>
          Lo decide <MemberName id={request.approverMemberId} />, dueña/o de la tarea.
        </span>
      </div>
      {action.error ? <ErrorNote>{action.error}</ErrorNote> : null}
    </article>
  );
}
