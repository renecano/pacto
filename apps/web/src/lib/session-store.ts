import {
  SESSION_STORAGE_KEY,
  clearSession,
  consumeFragment,
  defaultServerUrl,
  loadSession,
  saveSession,
  type Session,
} from './session';

/**
 * The browser session as an external store for `useSyncExternalStore`.
 *
 * The server render of the static export (and hydration) sees `booting`;
 * the first client read consumes a `#token=` fragment, loads localStorage and
 * starts listening to other tabs. Nothing touches `window` before that.
 */

export type BootState =
  | { kind: 'booting' }
  | { kind: 'signed-out'; defaultServer: string; notice: string | null }
  | { kind: 'signed-in'; defaultServer: string; session: Session };

const BOOTING: BootState = { kind: 'booting' };

export interface SessionStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): BootState;
  getServerSnapshot(): BootState;
  signIn(session: Session): void;
  signOut(notice?: string | null): void;
}

export function createSessionStore(win: Window, envServer: string | undefined): SessionStore {
  let state: BootState | null = null;
  const listeners = new Set<() => void>();
  let fallback = '';

  const emit = (next: BootState) => {
    state = next;
    for (const l of listeners) l();
  };

  function init(): BootState {
    fallback = defaultServerUrl(win.location.origin, envServer);
    const outcome = consumeFragment(win.location, win.history, win.localStorage, fallback);
    const session = loadSession(win.localStorage);
    win.addEventListener('storage', (e: StorageEvent) => {
      if (e.key !== SESSION_STORAGE_KEY && e.key !== null) return;
      const next = loadSession(win.localStorage);
      const current = state;
      if (next) {
        if (
          current?.kind === 'signed-in' &&
          current.session.token === next.token &&
          current.session.serverUrl === next.serverUrl
        )
          return;
        emit({ kind: 'signed-in', defaultServer: fallback, session: next });
      } else if (current?.kind === 'signed-in') {
        emit({
          kind: 'signed-out',
          defaultServer: fallback,
          notice: 'Se cerró la sesión en otra pestaña.',
        });
      }
    });
    return session
      ? { kind: 'signed-in', defaultServer: fallback, session }
      : {
          kind: 'signed-out',
          defaultServer: fallback,
          notice: outcome.kind === 'invalid' ? outcome.reason : null,
        };
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      if (!state) state = init();
      return state;
    },
    getServerSnapshot: () => BOOTING,
    signIn(session) {
      saveSession(win.localStorage, session);
      emit({ kind: 'signed-in', defaultServer: fallback, session });
    },
    signOut(notice = null) {
      clearSession(win.localStorage);
      emit({ kind: 'signed-out', defaultServer: fallback, notice });
    },
  };
}
