'use client';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { RoomSnapshot } from '@pacto/protocol';
import { describeActionError } from '../lib/errors';
import type { Identity, RoomState, RoomStore } from '../lib/store';

export interface RoomContextValue {
  store: RoomStore;
  state: RoomState;
  snapshot: RoomSnapshot;
  identity: Identity;
  /** True for a member token; agent tokens can only look. */
  isHuman: boolean;
  /** Clock for relative times, refreshed every few seconds. */
  now: number;
}

const RoomContext = createContext<RoomContextValue | null>(null);

export function RoomProvider({
  value,
  children,
}: {
  value: RoomContextValue;
  children: ReactNode;
}) {
  return <RoomContext.Provider value={value}>{children}</RoomContext.Provider>;
}

export function useRoom(): RoomContextValue {
  const v = useContext(RoomContext);
  if (!v) throw new Error('useRoom must be used inside <RoomProvider>');
  return v;
}

export function useRoomState(store: RoomStore): RoomState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

export function useNow(intervalMs = 10_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** Text the UI shows next to every disabled human-only action. */
export const HUMAN_ONLY_REASON =
  'Estás conectado con un token de agente. Aprobar, contestar, decidir, resolver y escribir son acciones humanas: usa tu token de integrante (pm_…).';

export interface Action {
  pending: boolean;
  error: string | null;
  /** Runs `fn`; resolves true on success. Errors are kept in `error`. */
  run(fn: () => Promise<unknown>): Promise<boolean>;
  clearError(): void;
}

export function useAction(): Action {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setPending(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      if (mounted.current) setError(describeActionError(err));
      return false;
    } finally {
      if (mounted.current) setPending(false);
    }
  }, []);
  const clearError = useCallback(() => setError(null), []);
  return { pending, error, run, clearError };
}
