// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectScreen } from '../src/components/ConnectScreen';
import { SESSION_STORAGE_KEY } from '../src/lib/session';
import { createSessionStore } from '../src/lib/session-store';
import { snapshot } from './fixtures';

const TOKEN = 'pm_' + 'k'.repeat(43);

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(cleanup);

describe('session store (browser)', () => {
  it('moves a #token= fragment to localStorage and out of the URL', () => {
    window.history.replaceState(
      null,
      '',
      `/#/tasks&token=${TOKEN}&server=http%3A%2F%2Flocalhost%3A8790`,
    );
    const store = createSessionStore(window, undefined);
    expect(store.getServerSnapshot()).toEqual({ kind: 'booting' });
    const s = store.getSnapshot();
    expect(s).toMatchObject({
      kind: 'signed-in',
      session: { token: TOKEN, serverUrl: 'http://localhost:8790' },
    });
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.location.hash).toBe('#/tasks');
    expect(JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY)!).token).toBe(TOKEN);
    // Stable snapshot for useSyncExternalStore.
    expect(store.getSnapshot()).toBe(s);
  });

  it('starts signed out with the env server, and signs in and out', () => {
    const store = createSessionStore(window, 'http://127.0.0.1:8790');
    expect(store.getSnapshot()).toEqual({
      kind: 'signed-out',
      defaultServer: 'http://127.0.0.1:8790',
      notice: null,
    });
    const listener = vi.fn();
    store.subscribe(listener);
    store.signIn({ serverUrl: 'http://127.0.0.1:8790', token: TOKEN });
    expect(store.getSnapshot().kind).toBe('signed-in');
    store.signOut('adiós');
    expect(store.getSnapshot()).toMatchObject({ kind: 'signed-out', notice: 'adiós' });
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('explains a malformed link', () => {
    window.history.replaceState(null, '', '/#token=nope');
    const store = createSessionStore(window, undefined);
    expect(store.getSnapshot()).toMatchObject({
      kind: 'signed-out',
      notice: expect.stringContaining('formato'),
    });
    expect(window.location.hash).toBe('');
  });

  it('follows sign-out in another tab', () => {
    const store = createSessionStore(window, undefined);
    store.getSnapshot();
    store.signIn({ serverUrl: 'http://localhost', token: TOKEN });
    localStorage.removeItem(SESSION_STORAGE_KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY }));
    expect(store.getSnapshot()).toMatchObject({
      kind: 'signed-out',
      notice: expect.stringContaining('otra pestaña'),
    });
  });
});

describe('connect screen', () => {
  it('validates input before calling the server', () => {
    const onConnected = vi.fn();
    render(
      <ConnectScreen
        defaultServer="http://localhost:8787"
        notice={null}
        onConnected={onConnected}
      />,
    );
    fireEvent.change(screen.getByTestId('connect-token'), { target: { value: 'hola' } });
    fireEvent.click(screen.getByTestId('connect-submit'));
    expect(screen.getByTestId('connect-error')).toHaveTextContent('pm_');
    fireEvent.change(screen.getByTestId('connect-server'), { target: { value: 'ftp://x' } });
    fireEvent.change(screen.getByTestId('connect-token'), { target: { value: TOKEN } });
    fireEvent.click(screen.getByTestId('connect-submit'));
    expect(screen.getByTestId('connect-error')).toHaveTextContent('URL');
    expect(onConnected).not.toHaveBeenCalled();
  });

  it('checks the token with GET /api/me before storing it', async () => {
    const snap = snapshot();
    const fetchImpl = vi.fn(async (input: string | URL) => {
      expect(String(input)).toBe('http://localhost:8787/api/me');
      return new Response(
        JSON.stringify({ room: snap.room, member: snap.members[0], agent: null }),
      );
    }) as unknown as typeof fetch;
    const onConnected = vi.fn();
    render(
      <ConnectScreen
        defaultServer="http://localhost:8787/"
        notice="Sesión cerrada"
        onConnected={onConnected}
        fetchImpl={fetchImpl}
      />,
    );
    expect(screen.getByTestId('connect-notice')).toHaveTextContent('Sesión cerrada');
    fireEvent.change(screen.getByTestId('connect-token'), { target: { value: ` ${TOKEN} ` } });
    fireEvent.click(screen.getByTestId('connect-submit'));
    await waitFor(() =>
      expect(onConnected).toHaveBeenCalledWith({
        serverUrl: 'http://localhost:8787',
        token: TOKEN,
      }),
    );
  });

  it('shows why the server rejected the token', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'invalid token' } }), {
        status: 401,
      })) as typeof fetch;
    render(
      <ConnectScreen
        defaultServer="http://localhost:8787"
        notice={null}
        onConnected={vi.fn()}
        fetchImpl={fetchImpl}
      />,
    );
    fireEvent.change(screen.getByTestId('connect-token'), { target: { value: TOKEN } });
    fireEvent.click(screen.getByTestId('connect-submit'));
    expect(await screen.findByTestId('connect-error')).toHaveTextContent('no reconoce tu token');
  });
});
