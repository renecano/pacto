'use client';
import { useSyncExternalStore } from 'react';
import { createSessionStore, type BootState, type SessionStore } from '../lib/session-store';
import { ConnectScreen } from './ConnectScreen';
import { Dashboard } from './Dashboard';
import { Spinner } from './ui';
import shell from './shell.module.css';

let browserStore: SessionStore | null = null;

/** One session store per page, created on the client only. */
function sessionStore(): SessionStore {
  browserStore ??= createSessionStore(window, process.env.NEXT_PUBLIC_PACTO_SERVER);
  return browserStore;
}

const subscribe = (l: () => void) => sessionStore().subscribe(l);
const getSnapshot = (): BootState => sessionStore().getSnapshot();
const getServerSnapshot = (): BootState => ({ kind: 'booting' });
const BOOTING = getServerSnapshot();

/**
 * Root of the static dashboard: the connect screen or the live dashboard.
 * The static HTML (and hydration) renders the `booting` state; the client
 * then reads the session, which moves a `#token=` fragment into localStorage
 * and out of the address bar.
 */
export function App() {
  const boot = useSyncExternalStore(subscribe, getSnapshot, () => BOOTING);

  if (boot.kind === 'booting') {
    return (
      <div className={shell.center} data-testid="boot">
        <Spinner label="Cargando" />
      </div>
    );
  }
  if (boot.kind === 'signed-out') {
    return (
      <ConnectScreen
        defaultServer={boot.defaultServer}
        notice={boot.notice}
        onConnected={(session) => sessionStore().signIn(session)}
      />
    );
  }
  return (
    <Dashboard
      key={`${boot.session.serverUrl}|${boot.session.token}`}
      session={boot.session}
      onSignOut={(notice) => sessionStore().signOut(notice ?? null)}
    />
  );
}
