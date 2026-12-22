// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { App } from '../src/components/App';
import { Dashboard } from '../src/components/Dashboard';
import type { WebSocketLike } from '../src/lib/store';
import { MockRoom } from '../mock/engine';
import { runScenario, seedScenario, type ScenarioCast } from '../mock/scenario';
import { startMockServer, type MockServer } from '../mock/server';

/**
 * The whole dashboard against the mock server over real HTTP and WebSocket:
 * snapshot, live events, navigation and a human action end to end.
 */

let server: MockServer | null = null;
let stop: (() => void) | null = null;
let room: MockRoom;
let cast: ScenarioCast;

beforeEach(async () => {
  room = new MockRoom();
  cast = seedScenario(room);
  const queue: Array<() => void> = [];
  const scenario = runScenario(room, cast, {
    stepMs: 1,
    ambientMs: 0,
    reactionMs: 1,
    scheduler: { after: (_ms, fn) => void queue.push(fn), clear: () => (queue.length = 0) },
  });
  // Play the whole script synchronously.
  for (let i = 0; i < 100 && queue.length; i++) queue.shift()!();
  stop = scenario.stop;
  server = await startMockServer({ room, port: 0 });
  window.location.hash = '';
});

afterEach(async () => {
  cleanup();
  stop?.();
  await server?.close();
  server = null;
});

const createWebSocket = (url: string) => new WebSocket(url) as unknown as WebSocketLike;

async function go(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

describe('dashboard against the mock server', () => {
  it('syncs, navigates every view and applies a human approval live', async () => {
    render(
      <Dashboard
        session={{ serverUrl: server!.url, token: cast.tokens.ana }}
        onSignOut={() => {}}
        storeOptions={{ createWebSocket }}
      />,
    );
    await screen.findByTestId('dashboard', undefined, { timeout: 10_000 });
    await waitFor(() =>
      expect(screen.getByTestId('connection-status')).toHaveAttribute('data-status', 'live'),
    );
    expect(screen.getByTestId('room-name')).toHaveTextContent('Hackatón Pacto');
    expect(screen.getByTestId('nav-approvals-count')).toHaveTextContent('3');

    // Agents
    expect(screen.getByTestId(`lane-${cast.front.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`lane-${cast.api.id}`)).toHaveTextContent('Codex');

    await go('#/tasks');
    expect(screen.getByTestId('task-board')).toBeInTheDocument();
    expect(screen.getByTestId(`task-${cast.tasks.profile.id}`)).toHaveTextContent(
      'Pantalla de perfil',
    );

    await go('#/alerts');
    expect(
      within(screen.getByTestId('alert-list')).getAllByRole('article').length,
    ).toBeGreaterThanOrEqual(3);

    await go('#/messages');
    expect(screen.getByTestId('message-threads')).toHaveTextContent('ProfileHeader');

    await go(`#/contracts/${cast.contracts.usersApi}`);
    await waitFor(() => expect(screen.getByTestId('contract-versions')).toHaveTextContent('v1'));

    await go('#/approvals');
    const proposal = within(screen.getByTestId('approvals-proposals')).getAllByRole('article')[0]!;
    fireEvent.click(within(proposal).getByTestId('proposal-approve'));
    // The approval comes back as events over the WebSocket.
    await waitFor(() => expect(screen.queryByTestId('approvals-proposals')).toBeNull(), {
      timeout: 5000,
    });
    expect(screen.getByTestId('nav-approvals-count')).toHaveTextContent('2');
    expect(room.contract(cast.contracts.usersApi).version).toBe(2);

    await go(`#/contracts/${cast.contracts.usersApi}`);
    await waitFor(() => expect(screen.getByTestId('contract-versions')).toHaveTextContent('v2'), {
      timeout: 5000,
    });
    expect(screen.getByTestId('contract-version-diff')).toHaveTextContent('firstName');
  }, 30_000);

  it('gives an agent token a read-only dashboard', async () => {
    render(
      <Dashboard
        session={{ serverUrl: server!.url, token: cast.tokens.front }}
        onSignOut={() => {}}
        storeOptions={{ createWebSocket }}
      />,
    );
    await screen.findByTestId('dashboard', undefined, { timeout: 10_000 });
    expect(screen.getByTestId('agent-mode-banner')).toBeInTheDocument();
    expect(screen.getByTestId('identity')).toHaveTextContent('Front');
    await go('#/approvals');
    expect(screen.getByTestId('proposal-approve')).toBeDisabled();
  }, 30_000);

  it('shows the unauthorized screen for an unknown token', async () => {
    let signedOut = false;
    render(
      <Dashboard
        session={{ serverUrl: server!.url, token: 'pm_' + 'n'.repeat(43) }}
        onSignOut={() => {
          signedOut = true;
        }}
        storeOptions={{ createWebSocket }}
      />,
    );
    fireEvent.click(
      await screen.findByTestId('unauthorized-signout', undefined, { timeout: 10_000 }),
    );
    expect(signedOut).toBe(true);
  }, 30_000);

  it('boots the App from a #token= link using the global WebSocket', async () => {
    // jsdom has no usable WebSocket; the global one is played by `ws`, so this
    // covers the store's default factory (`new WebSocket(url)`).
    vi.stubGlobal('WebSocket', WebSocket);
    window.history.replaceState(
      null,
      '',
      `/#/alerts&token=${cast.tokens.ana}&server=${encodeURIComponent(server!.url)}`,
    );
    render(<App />);
    await screen.findByTestId('dashboard', undefined, { timeout: 10_000 });
    expect(window.location.href).not.toContain(cast.tokens.ana);
    expect(screen.getByTestId('view-alerts')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('connection-status')).toHaveAttribute('data-status', 'live'),
    );
    fireEvent.click(screen.getByTestId('signout'));
    expect(await screen.findByTestId('connect-screen')).toBeInTheDocument();
    expect(localStorage.length).toBe(0);
    vi.unstubAllGlobals();
  }, 30_000);
});
