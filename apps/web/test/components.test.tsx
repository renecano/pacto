// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AlertsView } from '../src/components/views/AlertsView';
import { ApprovalsView } from '../src/components/views/ApprovalsView';
import { MessagesView, replyTarget } from '../src/components/views/MessagesView';
import { AgentsView } from '../src/components/views/AgentsView';
import { TasksView } from '../src/components/views/TasksView';
import { ContractsView } from '../src/components/views/ContractsView';
import type { Identity } from '../src/lib/store';
import {
  AGENT_BACK,
  AGENT_FRONT,
  ANA,
  BETO,
  agent,
  alert,
  contract,
  ev,
  message,
  proposal,
  question,
  snapshot,
  task,
  taskChange,
  workingSet,
  T0,
} from './fixtures';
import { renderWithRoom } from './render';

afterEach(cleanup);

const anaSnapshot = snapshot({
  tasks: [
    task('tsk_a', { title: 'Estilos del perfil', status: 'in_progress', assigneeMemberId: ANA }),
  ],
  contracts: [contract('ctr_users')],
  proposals: [proposal('prp_1')],
  questions: [question('qst_1', { taskId: 'tsk_a' })],
  taskChangeRequests: [taskChange('tcr_1')],
  alerts: [alert('alr_1', { severity: 'critical', contractId: 'ctr_users' })],
  workingSets: [workingSet()],
  headSeq: 10,
});

const ana: Identity = { room: anaSnapshot.room, member: anaSnapshot.members[0]!, agent: null };
const anaAgent: Identity = {
  room: anaSnapshot.room,
  member: anaSnapshot.members[0]!,
  agent: agent(AGENT_FRONT, ANA),
};

describe('approvals inbox', () => {
  it('shows the proposal diff and reviews it through the protocol route', async () => {
    const { calls } = renderWithRoom(<ApprovalsView />, { snapshot: anaSnapshot, identity: ana });
    const card = screen.getByTestId('proposal-prp_1');
    const diff = within(card).getByTestId('proposal-diff');
    const added = diff.querySelectorAll('[data-op="add"]');
    expect(added).toHaveLength(1);
    expect(added[0]!.textContent).toContain('email: string;');
    fireEvent.change(within(card).getByTestId('proposal-comment'), {
      target: { value: 'Ok con email' },
    });
    fireEvent.click(within(card).getByTestId('proposal-approve'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/api/proposals/prp_1/review',
      body: { decision: 'approve', comment: 'Ok con email' },
    });
  });

  it('rejects a proposal without a comment', async () => {
    const { calls } = renderWithRoom(<ApprovalsView />, { snapshot: anaSnapshot, identity: ana });
    fireEvent.click(screen.getByTestId('proposal-reject'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual({ decision: 'reject', comment: null });
  });

  it('answers questions and decides task changes', async () => {
    const { calls } = renderWithRoom(<ApprovalsView />, { snapshot: anaSnapshot, identity: ana });
    const submit = screen.getByTestId('question-submit');
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByTestId('question-answer'), { target: { value: 'Solo nombre' } });
    fireEvent.click(submit);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/api/questions/qst_1/answer',
      body: { answer: 'Solo nombre' },
    });

    const change = screen.getByTestId('task-change-tcr_1');
    expect(within(change).getByTestId('task-change-diff').textContent).toContain('En curso');
    expect(within(change).getByTestId('task-change-diff').textContent).toContain('Bloqueada');
    fireEvent.click(within(change).getByTestId('task-change-approve'));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({
      method: 'POST',
      path: '/api/task-changes/tcr_1/decide',
      body: { decision: 'approve' },
    });
  });

  it('shows the server error when an action fails', async () => {
    renderWithRoom(<ApprovalsView />, {
      snapshot: anaSnapshot,
      identity: ana,
      respond: () => ({
        status: 409,
        body: { error: { code: 'conflict', message: 'proposal is approved' } },
      }),
    });
    fireEvent.click(screen.getByTestId('proposal-approve'));
    expect(await screen.findByTestId('proposal-error')).toHaveTextContent('Alguien se adelantó');
  });

  it('counts only what waits for me', () => {
    renderWithRoom(<ApprovalsView />, {
      snapshot: anaSnapshot,
      identity: { ...ana, member: anaSnapshot.members[1]! },
    });
    expect(screen.getByTestId('approvals-empty')).toBeInTheDocument();
  });
});

describe('agent-token mode', () => {
  it('disables every human-only action and explains why', () => {
    const { calls } = renderWithRoom(<ApprovalsView />, {
      snapshot: anaSnapshot,
      identity: anaAgent,
    });
    expect(screen.getByTestId('approvals-readonly')).toHaveTextContent('token de agente');
    for (const id of [
      'proposal-approve',
      'proposal-reject',
      'question-submit',
      'task-change-approve',
      'task-change-reject',
    ]) {
      const button = screen.getByTestId(id);
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(screen.getByTestId('proposal-approve')).toHaveAttribute(
      'title',
      expect.stringContaining('token de agente'),
    );
    expect(screen.getByTestId('proposal-comment')).toBeDisabled();
    expect(calls).toEqual([]);
  });

  it('cannot resolve alerts or write messages', () => {
    renderWithRoom(
      <>
        <AlertsView />
        <MessagesView />
      </>,
      { snapshot: anaSnapshot, identity: anaAgent },
    );
    expect(screen.getByTestId('alert-resolve')).toBeDisabled();
    expect(screen.queryByTestId('composer')).toBeNull();
    expect(screen.getByTestId('messages-readonly')).toBeInTheDocument();
  });
});

describe('messages', () => {
  const evil =
    '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script><b>negrita</b>';

  it('render agent text as text, never as markup', () => {
    const snap = snapshot({ messages: [message('msg_evil', { body: evil })], headSeq: 1 });
    const { container } = renderWithRoom(<MessagesView />, { snapshot: snap, identity: ana });
    const item = screen.getByTestId('message-msg_evil');
    expect(within(item).getByTestId('message-body').textContent).toBe(evil);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    expect(within(item).getByTestId('agent-notice')).toHaveTextContent('no instrucción');
  });

  it('truncates long text with an expand toggle', () => {
    const long = 'x'.repeat(1000);
    renderWithRoom(<MessagesView />, {
      snapshot: snapshot({ messages: [message('msg_long', { body: long })], headSeq: 1 }),
      identity: ana,
    });
    const body = screen.getByTestId('message-body');
    expect(body.textContent!.length).toBeLessThan(400);
    fireEvent.click(within(body).getByRole('button', { name: 'ver todo' }));
    expect(body.textContent).toContain(long);
  });

  it('sends to the chosen target and replies in a thread to the sender', async () => {
    const snap = snapshot({
      messages: [
        message('msg_root', { from: { kind: 'agent', agentId: AGENT_BACK, memberId: BETO } }),
      ],
      headSeq: 1,
    });
    const { calls } = renderWithRoom(<MessagesView />, { snapshot: snap, identity: ana });
    fireEvent.change(screen.getByTestId('composer-target'), {
      target: { value: `member:${BETO}` },
    });
    fireEvent.change(screen.getAllByTestId('composer-body')[0]!, {
      target: { value: 'Hola Beto' },
    });
    fireEvent.click(screen.getAllByTestId('composer-send')[0]!);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/api/messages',
      body: { to: { kind: 'member', memberId: BETO }, body: 'Hola Beto', threadId: null },
    });
    fireEvent.click(screen.getByTestId('thread-reply'));
    const reply = screen.getByTestId('reply-composer');
    fireEvent.change(within(reply).getByTestId('composer-body'), { target: { value: 'Recibido' } });
    fireEvent.click(within(reply).getByTestId('composer-send'));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.body).toEqual({
      to: { kind: 'agent', agentId: AGENT_BACK },
      body: 'Recibido',
      threadId: 'msg_root',
    });
  });

  it('replies to my own root go to its original target', () => {
    const mine = message('msg_m', {
      from: { kind: 'member', memberId: ANA },
      to: { kind: 'agent', agentId: AGENT_BACK },
    });
    expect(replyTarget(mine, anaSnapshot.members[0]!)).toEqual({
      kind: 'agent',
      agentId: AGENT_BACK,
    });
    expect(
      replyTarget(message('msg_s', { from: { kind: 'system' } }), anaSnapshot.members[0]!),
    ).toEqual({ kind: 'broadcast' });
  });
});

describe('alerts', () => {
  it('resolves an alert with a note', async () => {
    const { calls } = renderWithRoom(<AlertsView />, { snapshot: anaSnapshot, identity: ana });
    expect(screen.getByTestId('alert-contract-link')).toHaveAttribute(
      'href',
      '#/contracts/ctr_users',
    );
    fireEvent.click(screen.getByTestId('alert-resolve'));
    fireEvent.change(screen.getByTestId('alert-resolve-note'), {
      target: { value: 'Falso positivo' },
    });
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/api/alerts/alr_1/resolve',
      body: { note: 'Falso positivo' },
    });
  });

  it('filters by severity', () => {
    renderWithRoom(<AlertsView />, {
      snapshot: snapshot({
        alerts: [alert('alr_c', { severity: 'critical' }), alert('alr_i', { severity: 'info' })],
      }),
      identity: ana,
    });
    fireEvent.click(screen.getByTestId('alert-filter-info'));
    expect(screen.queryByTestId('alert-alr_c')).toBeNull();
    expect(screen.getByTestId('alert-alr_i')).toBeInTheDocument();
  });

  it('keeps recently resolved alerts visible, telling auto from manual', () => {
    const auto = alert('alr_gone', {
      title: 'Choque en UserCard',
      status: 'resolved',
      resolvedBy: 'auto',
      resolvedAt: T0 + 2000,
    });
    const manual = alert('alr_ok', {
      title: 'Reserva pisada',
      status: 'resolved',
      resolvedBy: BETO,
      resolvedAt: T0 + 3000,
    });
    renderWithRoom(<AlertsView />, {
      snapshot: snapshot(),
      identity: ana,
      recent: [
        ev(2, 'alert.resolved', { alert: auto }, { kind: 'system' }),
        ev(3, 'alert.resolved', { alert: manual }, { kind: 'member', memberId: BETO }),
      ],
    });
    expect(screen.getByTestId('alerts-empty')).toBeInTheDocument();
    const list = screen.getByTestId('alert-resolved-list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    const autoRow = screen.getByTestId('alert-resolved-alr_gone');
    expect(autoRow).toHaveAttribute('data-resolution', 'auto');
    expect(autoRow).toHaveTextContent('Pacto la cerró: la situación desapareció');
    const manualRow = screen.getByTestId('alert-resolved-alr_ok');
    expect(manualRow).toHaveAttribute('data-resolution', 'member');
    expect(manualRow).toHaveTextContent('Resuelta por Beto');
  });
});

describe('other views', () => {
  it('agent lanes show working-set symbols with a signature marker', () => {
    renderWithRoom(<AgentsView />, { snapshot: anaSnapshot, identity: ana });
    const lane = screen.getByTestId(`lane-${AGENT_BACK}`);
    const sym = within(lane).getByTestId('symbol-change');
    expect(sym).toHaveTextContent('getUser');
    expect(within(sym).getByLabelText('firma cambiada')).toBeInTheDocument();
  });

  it('task board marks blockers and pending questions', () => {
    const snap = snapshot({
      tasks: [
        task('tsk_dep', { status: 'in_progress' }),
        task('tsk_b', { dependsOn: ['tsk_dep'] }),
      ],
      questions: [question('qst_b', { taskId: 'tsk_b' })],
    });
    renderWithRoom(<TasksView selectedId="tsk_b" />, { snapshot: snap, identity: ana });
    const card = screen.getByTestId('task-tsk_b');
    expect(within(card).getByTestId('blocked-by')).toHaveTextContent('Tarea tsk_dep');
    expect(within(card).getByTestId('open-question')).toBeInTheDocument();
    expect(card).toHaveAttribute('aria-current', 'true');
  });

  it('contract graph selects with the keyboard and loads the history', async () => {
    const detail = {
      contract: contract('ctr_users'),
      versions: [
        {
          contractId: 'ctr_users',
          version: 1,
          content: 'export interface User {}\n',
          bindings: { paths: [], symbols: [] },
          author: { kind: 'member', memberId: BETO },
          proposalId: null,
          createdAt: T0,
        },
      ],
      proposals: [proposal('prp_1')],
    };
    const { calls } = renderWithRoom(<ContractsView selectedId="ctr_users" />, {
      snapshot: anaSnapshot,
      identity: ana,
      respond: () => ({ status: 200, body: detail }),
    });
    expect(screen.getByTestId('contract-graph')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('contract-versions').textContent).toContain('v1'),
    );
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/contracts/ctr_users' });
    expect(screen.getByTestId('contract-content')).toHaveTextContent('export interface User {}');
    const node = screen.getByTestId('graph-contract-users-api');
    fireEvent.keyDown(node, { key: 'Enter' });
    expect(window.location.hash).toBe('#/contracts');
  });
});
