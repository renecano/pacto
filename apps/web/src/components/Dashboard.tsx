'use client';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { alertCounts, selectApprovals } from '../lib/selectors';
import { formatRoute, parseRoute, VIEWS, type Route, type View } from '../lib/route';
import { maskToken, type Session } from '../lib/session';
import {
  createRoomStore,
  type RoomState,
  type RoomStore,
  type RoomStoreOptions,
} from '../lib/store';
import { Logo, NavIcon } from './icons';
import { HUMAN_ONLY_REASON, RoomProvider, useNow, useRoom, useRoomState } from './room-context';
import { Avatar, Badge, Button, ErrorNote, Spinner } from './ui';
import { AgentsView } from './views/AgentsView';
import { AlertsView } from './views/AlertsView';
import { ApprovalsView } from './views/ApprovalsView';
import { ContractsView } from './views/ContractsView';
import { MessagesView } from './views/MessagesView';
import { TasksView } from './views/TasksView';
import s from './shell.module.css';

const VIEW_LABEL: Record<View, string> = {
  agents: 'Agentes',
  tasks: 'Tareas',
  contracts: 'Contratos',
  alerts: 'Alertas',
  approvals: 'Aprobaciones',
  messages: 'Mensajes',
};

function subscribeHash(cb: () => void): () => void {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

function useHashRoute(): Route {
  const hash = useSyncExternalStore(
    subscribeHash,
    () => window.location.hash,
    () => '',
  );
  return useMemo(() => parseRoute(hash), [hash]);
}

export interface DashboardProps {
  session: Session;
  /** Without it (the public demo) there is no session to leave. */
  onSignOut?(notice?: string | null): void;
  /** Another transport: fakes in tests, the in-page room in the demo. */
  storeOptions?: Partial<RoomStoreOptions>;
}

export function Dashboard({ session, onSignOut, storeOptions }: DashboardProps) {
  // Creating the store has no side effects; the effect below starts and stops it.
  const store = useMemo(
    () => createRoomStore({ serverUrl: session.serverUrl, token: session.token, ...storeOptions }),
    // storeOptions never changes during a session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session],
  );

  useEffect(() => {
    store.start();
    const online = () => store.setOnline(true);
    const offline = () => store.setOnline(false);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) store.setOnline(false);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      store.stop();
    };
  }, [store]);

  return <DashboardBody store={store} session={session} onSignOut={onSignOut} />;
}

function DashboardBody({
  store,
  session,
  onSignOut,
}: {
  store: RoomStore;
  session: Session;
  onSignOut?(notice?: string | null): void;
}) {
  const state = useRoomState(store);
  const route = useHashRoute();
  const now = useNow(5_000);

  if (state.status === 'unauthorized') {
    return (
      <div className={s.center} data-testid="unauthorized">
        <h1>El servidor rechazó el token</h1>
        <p>
          {session.serverUrl} no reconoce <code>{maskToken(session.token)}</code>. Puede que la room
          se haya borrado o que el token sea de otro servidor.
        </p>
        <Button
          variant="primary"
          onClick={() => onSignOut?.(null)}
          data-testid="unauthorized-signout"
        >
          Conectar con otro token
        </Button>
      </div>
    );
  }

  if (!state.snapshot || !state.identity) {
    return (
      <div className={s.center} data-testid="dashboard-loading">
        <Spinner label="Conectando" />
        <h1>{onSignOut ? `Conectando con ${session.serverUrl}` : 'Preparando la demo'}</h1>
        <ConnectionIndicator state={state} store={store} now={now} />
        {state.error ? <ErrorNote>{state.error}</ErrorNote> : null}
        {onSignOut ? (
          <Button variant="ghost" onClick={() => onSignOut(null)}>
            Cambiar de servidor o token
          </Button>
        ) : null}
      </div>
    );
  }

  const snapshot = state.snapshot;
  const identity = state.identity;
  const isHuman = identity.agent === null;

  return (
    <RoomProvider value={{ store, state, snapshot, identity, isHuman, now }}>
      <Shell route={route} onSignOut={onSignOut && (() => onSignOut(null))} />
    </RoomProvider>
  );
}

function ConnectionIndicator({
  state,
  store,
  now,
}: {
  state: RoomState;
  store: RoomStore;
  now: number;
}) {
  const retryIn = state.nextRetryAt
    ? Math.max(0, Math.ceil((state.nextRetryAt - now) / 1000))
    : null;
  let text: string;
  switch (state.status) {
    case 'connecting':
      text = 'Conectando…';
      break;
    case 'live':
      text = 'En vivo';
      break;
    case 'reconnecting':
      text = `Reconectando${retryIn !== null && retryIn > 0 ? ` en ${retryIn} s` : '…'}`;
      break;
    case 'offline':
      text = `Sin conexión${retryIn !== null && retryIn > 0 ? ` · reintento en ${retryIn} s` : ''}`;
      break;
    case 'unauthorized':
      text = 'Token rechazado';
      break;
    case 'stopped':
      text = 'Detenido';
      break;
  }
  return (
    <span
      className={s.conn}
      data-status={state.status}
      data-testid="connection-status"
      role="status"
      aria-live="polite"
      title={
        state.status === 'live'
          ? `Sincronizado hasta el evento #${state.snapshot?.headSeq ?? 0}`
          : (state.error ?? undefined)
      }
    >
      <span className={s.connDot} aria-hidden="true" />
      {text}
      {state.status === 'reconnecting' || state.status === 'offline' ? (
        <button
          type="button"
          className={s.connRetry}
          onClick={() => store.retryNow()}
          data-testid="connection-retry"
        >
          Reintentar
        </button>
      ) : null}
    </span>
  );
}

function Shell({ route, onSignOut }: { route: Route; onSignOut?: (() => void) | undefined }) {
  const { store, state, snapshot, identity, isHuman, now } = useRoom();
  const approvals = useMemo(
    () => selectApprovals(snapshot, identity.member.id),
    [snapshot, identity.member.id],
  );
  const alerts = useMemo(() => alertCounts(snapshot.alerts), [snapshot.alerts]);
  const activeAgents = snapshot.agents.filter((a) => a.status === 'active').length;
  const openTasks = snapshot.tasks.filter(
    (t) => t.status !== 'done' && t.status !== 'cancelled',
  ).length;
  const pendingProposals = snapshot.proposals.filter((p) => p.status === 'pending').length;
  const openAlerts = alerts.critical + alerts.warning + alerts.info;

  const counts: Record<View, { n: number; tone?: 'accent' | 'crit' | 'warn'; label: string }> = {
    agents: { n: activeAgents, label: `${activeAgents} agentes activos` },
    tasks: { n: openTasks, label: `${openTasks} tareas abiertas` },
    contracts: {
      n: pendingProposals,
      tone: pendingProposals ? 'accent' : undefined,
      label: `${pendingProposals} propuestas pendientes`,
    },
    alerts: {
      n: openAlerts,
      tone: alerts.critical ? 'crit' : alerts.warning ? 'warn' : undefined,
      label: `${openAlerts} alertas abiertas`,
    },
    approvals: {
      n: approvals.total,
      tone: approvals.total ? 'accent' : undefined,
      label: `${approvals.total} pendientes para ti`,
    },
    messages: { n: 0, label: '' },
  };

  useEffect(() => {
    document.title = `${approvals.total ? `(${approvals.total}) ` : ''}${snapshot.room.name} · Pacto`;
  }, [approvals.total, snapshot.room.name]);

  return (
    <div className={s.shell} data-testid="dashboard">
      <header className={s.topbar}>
        <div className={s.brand}>
          <Logo className={s.logo} />
          <span>Pacto</span>
        </div>
        <span className={s.sep} aria-hidden="true">
          /
        </span>
        <div className={s.roomName} data-testid="room-name">
          <span>{snapshot.room.name}</span>
          {snapshot.room.repo ? <code>{snapshot.room.repo}</code> : null}
        </div>
        <div className={s.spacer} />
        <ConnectionIndicator state={state} store={store} now={now} />
        <div className={s.identity} data-testid="identity">
          <Avatar name={identity.member.name} agent={!isHuman} />
          <span>
            <strong>{identity.agent ? identity.agent.label : identity.member.name}</strong>
            {identity.agent
              ? ` · agente de ${identity.member.name}`
              : identity.member.role === 'owner'
                ? ' · dueña/o'
                : ''}
          </span>
          {isHuman ? null : <Badge tone="agent">solo lectura</Badge>}
        </div>
        {onSignOut ? (
          <Button variant="ghost" size="small" onClick={onSignOut} data-testid="signout">
            Salir
          </Button>
        ) : null}
      </header>
      {isHuman ? null : (
        <div className={s.banner} role="note" data-testid="agent-mode-banner">
          {HUMAN_ONLY_REASON}
        </div>
      )}
      {state.status !== 'live' && state.error ? (
        <div
          className={`${s.banner} ${s.bannerError}`}
          role="status"
          data-testid="connection-banner"
        >
          {state.error} Los datos pueden estar desactualizados hasta que vuelva la conexión.
        </div>
      ) : null}
      <div className={s.body}>
        <nav className={s.sidebar} aria-label="Secciones">
          {VIEWS.map((v) => {
            const c = counts[v];
            return (
              <a
                key={v}
                href={formatRoute({ view: v, id: null })}
                className={s.navLink}
                aria-current={route.view === v ? 'page' : undefined}
                data-testid={`nav-${v}`}
              >
                <NavIcon view={v} className={s.navIcon} />
                <span className={s.navLabel}>{VIEW_LABEL[v]}</span>
                {c.n > 0 ? (
                  <span
                    className={s.navCount}
                    data-tone={c.tone}
                    aria-label={c.label}
                    data-testid={`nav-${v}-count`}
                  >
                    {c.n}
                  </span>
                ) : null}
              </a>
            );
          })}
          <div className={s.sidebarFooter}>
            Evento #{snapshot.headSeq} · {snapshot.members.length} personas ·{' '}
            {snapshot.agents.length} agentes
          </div>
        </nav>
        <main className={s.main} id="main" data-testid={`view-${route.view}`}>
          {route.view === 'agents' ? <AgentsView /> : null}
          {route.view === 'tasks' ? <TasksView selectedId={route.id} /> : null}
          {route.view === 'contracts' ? <ContractsView selectedId={route.id} /> : null}
          {route.view === 'alerts' ? <AlertsView /> : null}
          {route.view === 'approvals' ? <ApprovalsView /> : null}
          {route.view === 'messages' ? <MessagesView /> : null}
        </main>
      </div>
    </div>
  );
}
