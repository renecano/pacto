'use client';
import { useMemo, useState } from 'react';
import type { Alert, Severity } from '@pacto/protocol';
import { ALERT_KIND_LABEL, SEVERITY_LABEL, dateTime, relativeTime } from '../../lib/labels';
import { formatRoute } from '../../lib/route';
import {
  alertCounts,
  contractById,
  selectAlerts,
  selectRecentlyResolved,
  taskById,
  type ResolvedAlertEntry,
} from '../../lib/selectors';
import { AgentName, MemberName } from '../people';
import { HUMAN_ONLY_REASON, useAction, useRoom } from '../room-context';
import {
  Badge,
  Button,
  EmptyState,
  ErrorNote,
  ExpandableText,
  Mono,
  textareaClass,
  type Tone,
} from '../ui';
import s from './views.module.css';

export const SEVERITY_TONE: Record<Severity, Tone> = {
  critical: 'crit',
  warning: 'warn',
  info: 'info',
};

type Filter = 'all' | Severity;

export function AlertsView() {
  const { snapshot, state } = useRoom();
  const [filter, setFilter] = useState<Filter>('all');
  const sorted = useMemo(() => selectAlerts(snapshot.alerts), [snapshot.alerts]);
  const counts = alertCounts(snapshot.alerts);
  const shown = filter === 'all' ? sorted : sorted.filter((a) => a.severity === filter);
  const resolved = useMemo(
    () => selectRecentlyResolved(snapshot, state.recent),
    [snapshot, state.recent],
  );

  return (
    <div className={s.view}>
      <div className={s.header}>
        <div>
          <h1>Alertas del radar</h1>
          <p className={s.subtitle}>
            Choques detectados en cambios sin commit: reservas, símbolos, contratos y dependencias.
            Ordenadas por severidad y después por antigüedad (las más nuevas primero).
          </p>
        </div>
        <div className={s.toolbar} role="group" aria-label="Filtrar por severidad">
          {(['all', 'critical', 'warning', 'info'] as const).map((f) => (
            <Button
              key={f}
              size="small"
              variant={filter === f ? 'primary' : 'default'}
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              data-testid={`alert-filter-${f}`}
            >
              {f === 'all' ? `Todas (${sorted.length})` : `${SEVERITY_LABEL[f]} (${counts[f]})`}
            </Button>
          ))}
        </div>
      </div>
      {shown.length === 0 ? (
        <EmptyState
          title={sorted.length === 0 ? 'Sin alertas abiertas' : 'Nada con este filtro'}
          testId="alerts-empty"
        >
          {sorted.length === 0
            ? 'El radar no ve choques entre las copias de trabajo del equipo en este momento.'
            : 'Cambia el filtro para ver el resto.'}
        </EmptyState>
      ) : (
        <div className={s.stack} data-testid="alert-list">
          {shown.map((a) => (
            <AlertCard key={a.id} alert={a} />
          ))}
        </div>
      )}
      {resolved.length > 0 ? (
        <section className={s.stack} aria-labelledby="resolved-heading">
          <h2 id="resolved-heading" className={s.subhead}>
            Resueltas recientemente
          </h2>
          <ul className={s.list} data-testid="alert-resolved-list">
            {resolved.map((r) => (
              <ResolvedRow key={r.alert.id} entry={r} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function ResolvedRow({ entry }: { entry: ResolvedAlertEntry }) {
  const { now } = useRoom();
  const { alert } = entry;
  return (
    <li
      className={s.row}
      data-testid={`alert-resolved-${alert.id}`}
      data-resolution={entry.auto ? 'auto' : 'member'}
    >
      <Badge tone={SEVERITY_TONE[alert.severity]}>{SEVERITY_LABEL[alert.severity]}</Badge>
      <span className={s.grow}>{alert.title}</span>
      <span className={s.meta}>
        {entry.auto ? (
          'Pacto la cerró: la situación desapareció'
        ) : entry.memberId ? (
          <>
            Resuelta por <MemberName id={entry.memberId} />
          </>
        ) : (
          'Resuelta'
        )}
      </span>
      <span className={s.meta} title={dateTime(entry.at)}>
        {relativeTime(entry.at, now)}
      </span>
    </li>
  );
}

function AlertCard({ alert }: { alert: Alert }) {
  const { snapshot, store, isHuman, now } = useRoom();
  const action = useAction();
  const [resolving, setResolving] = useState(false);
  const [note, setNote] = useState('');
  const contract = alert.contractId ? contractById(snapshot, alert.contractId) : undefined;
  const task = alert.taskId ? taskById(snapshot, alert.taskId) : undefined;
  const claim = alert.claimId ? snapshot.claims.find((c) => c.id === alert.claimId) : undefined;

  async function resolve() {
    const ok = await action.run(() =>
      store.client.call('resolveAlert', {
        params: { id: alert.id },
        body: note.trim() ? { note: note.trim() } : {},
      }),
    );
    if (ok) setResolving(false);
  }

  return (
    <article className={s.alert} data-severity={alert.severity} data-testid={`alert-${alert.id}`}>
      <div className={s.cardHeader}>
        <Badge tone={SEVERITY_TONE[alert.severity]}>{SEVERITY_LABEL[alert.severity]}</Badge>
        <Badge>{ALERT_KIND_LABEL[alert.kind]}</Badge>
        <span className={`${s.cardTitle} ${s.grow}`}>{alert.title}</span>
        <span className={s.meta} title={dateTime(alert.createdAt)}>
          {relativeTime(alert.createdAt, now)}
        </span>
      </div>
      {alert.detail ? <ExpandableText text={alert.detail} className={s.dim} /> : null}
      <div className={s.row}>
        {alert.memberIds.length > 0 ? (
          <span className={s.row}>
            <span className={s.subhead}>Personas</span>
            {alert.memberIds.map((id, i) => (
              <span key={id}>
                <MemberName id={id} />
                {i < alert.memberIds.length - 1 ? ',' : ''}
              </span>
            ))}
          </span>
        ) : null}
        {alert.agentIds.length > 0 ? (
          <span className={s.row}>
            <span className={s.subhead}>Agentes</span>
            {alert.agentIds.map((id) => (
              <AgentName key={id} id={id} />
            ))}
          </span>
        ) : null}
      </div>
      {alert.files.length > 0 || alert.symbols.length > 0 ? (
        <div className={s.chips}>
          {alert.files.map((f) => (
            <Mono key={`f:${f}`}>{f}</Mono>
          ))}
          {alert.symbols.map((sym) => (
            <Badge key={`s:${sym}`} tone="accent">
              {sym}
            </Badge>
          ))}
        </div>
      ) : null}
      {contract || task || claim ? (
        <div className={s.row}>
          {contract ? (
            <a
              href={formatRoute({ view: 'contracts', id: contract.id })}
              data-testid="alert-contract-link"
            >
              Contrato {contract.name} v{contract.version}
            </a>
          ) : null}
          {task ? (
            <a href={formatRoute({ view: 'tasks', id: task.id })}>Tarea «{task.title}»</a>
          ) : null}
          {claim ? (
            <span className={s.meta}>
              Reserva <Mono>{claim.pattern}</Mono> de <MemberName id={claim.memberId} />
            </span>
          ) : null}
        </div>
      ) : null}
      {resolving ? (
        <div className={s.form}>
          <label className={s.subhead} htmlFor={`note-${alert.id}`}>
            Nota (opcional): por qué ya no es un problema
          </label>
          <textarea
            id={`note-${alert.id}`}
            className={textareaClass}
            value={note}
            maxLength={8000}
            onChange={(e) => setNote(e.target.value)}
            data-testid="alert-resolve-note"
          />
          <div className={s.actions}>
            <Button
              variant="primary"
              pending={action.pending}
              onClick={() => void resolve()}
              data-testid="alert-resolve-confirm"
            >
              Marcar como resuelta
            </Button>
            <Button variant="ghost" onClick={() => setResolving(false)}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : (
        <div className={s.actions}>
          <Button
            size="small"
            disabled={!isHuman}
            title={isHuman ? undefined : HUMAN_ONLY_REASON}
            onClick={() => setResolving(true)}
            data-testid="alert-resolve"
          >
            Resolver
          </Button>
          {isHuman ? null : (
            <span className={s.meta}>Solo una persona puede resolver alertas.</span>
          )}
        </div>
      )}
      {action.error ? <ErrorNote>{action.error}</ErrorNote> : null}
    </article>
  );
}
