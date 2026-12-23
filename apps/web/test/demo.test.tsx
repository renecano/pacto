// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PactoClient } from '@pacto/protocol';
import { DemoApp } from '../src/components/DemoApp';
import { createDemoRoom, type DemoRoom } from '../mock/browser';

/** The public demo: the real dashboard over a room that lives in the page. */

const network = vi.fn();

beforeEach(() => {
  network.mockReset();
  vi.stubGlobal('fetch', network);
  vi.stubGlobal('WebSocket', network);
  window.location.hash = '';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const client = (demo: DemoRoom, role: keyof DemoRoom['sessions']) => {
  const { serverUrl, token } = demo.sessions[role];
  return new PactoClient({ baseUrl: serverUrl, token, fetch: demo.transport.fetch! });
};

async function live() {
  await screen.findByTestId('dashboard', undefined, { timeout: 10_000 });
  await waitFor(() =>
    expect(screen.getByTestId('connection-status')).toHaveAttribute('data-status', 'live'),
  );
}

describe('in-page room', () => {
  it('answers the typed client, with the same rules as the server', async () => {
    const demo = createDemoRoom();
    const { member, agent } = await client(demo, 'ana').call('me');
    expect(member.name).toBe('Ana');
    expect(agent).toBeNull();
    await client(demo, 'ana').call('sendMessage', {
      body: { to: { kind: 'broadcast' }, body: 'hola' },
    });
    expect(demo.room.state.messages.at(-1)?.body).toBe('hola');
    const contractId = demo.room.state.contracts[0]!.id;
    await expect(
      client(demo, 'front').call('reviewProposal', {
        params: { id: contractId },
        body: { decision: 'approve' },
      }),
    ).rejects.toMatchObject({ code: 'human_required' });
  });

  it('delivers nothing on a socket closed before it opened', async () => {
    const demo = createDemoRoom();
    const socket = demo.transport.createWebSocket!('');
    socket.onopen = vi.fn();
    socket.close();
    await Promise.resolve();
    expect(socket.onopen).not.toHaveBeenCalled();
  });
});

describe('DemoApp', () => {
  it('runs live without touching the network or storage, and switches sides', async () => {
    render(<DemoApp />);
    await live();
    expect(screen.getByTestId('identity')).toHaveTextContent('Ana');
    expect(screen.queryByTestId('signout')).toBeNull();
    fireEvent.change(screen.getByTestId('demo-role'), { target: { value: 'front' } });
    await live();
    expect(screen.getByTestId('agent-mode-banner')).toBeInTheDocument();
    expect(network).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
  });

  it('starts over with a new room', async () => {
    render(<DemoApp />);
    await live();
    await act(async () => {
      window.location.hash = '#/messages';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    fireEvent.click(screen.getByTestId('demo-restart'));
    await live();
    expect(screen.getByTestId('view-messages')).toBeInTheDocument();
  });
});
