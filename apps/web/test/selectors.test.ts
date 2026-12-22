import { describe, expect, it } from 'vitest';
import {
  actorInfo,
  alertCounts,
  changedSymbols,
  describeActivity,
  isContractMetadataUpdate,
  selectAlerts,
  selectRecentlyResolved,
  selectApprovals,
  selectBoard,
  selectLanes,
  selectThreads,
  messageTargetLabel,
} from '../src/lib/selectors';
import { layoutContractGraph, GRAPH } from '../src/lib/graph';
import {
  AGENT_BACK,
  AGENT_FRONT,
  ANA,
  BETO,
  T0,
  agent,
  alert,
  backActor,
  claim,
  contract,
  ev,
  message,
  proposal,
  question,
  snapshot,
  task,
  taskChange,
  workingSet,
} from './fixtures';

describe('selectLanes', () => {
  const snap = snapshot({
    agents: [
      agent(AGENT_FRONT, ANA, { status: 'idle', currentTaskId: 'tsk_a' }),
      agent('agt_cursor', ANA, { label: 'Estilos', tool: 'cursor', status: 'active' }),
      agent(AGENT_BACK, BETO, { tool: 'codex' }),
    ],
    tasks: [task('tsk_a', { title: 'Pantalla de usuarios' })],
    claims: [
      claim('clm_1'),
      claim('clm_2', { agentId: null, pattern: 'docs/**' }),
      claim('clm_old', { expiresAt: T0 - 1 }),
    ],
    workingSets: [
      workingSet(),
      workingSet({ clientId: 'client-ana-0', memberId: ANA, agentId: null }),
    ],
  });
  const recent = [
    ev(1, 'agent.edit', { agentId: AGENT_FRONT, path: 'web/src/users.tsx', tool: 'Edit' }),
    ev(2, 'agent.progress', { agentId: AGENT_FRONT, taskId: 'tsk_a', summary: 'Lista lista' }),
    ev(3, 'task.updated', { task: task('tsk_a', { status: 'in_progress' }), changed: ['status'] }),
    ev(
      4,
      'agent.edit',
      { agentId: AGENT_BACK, path: 'api/src/users/service.ts', tool: 'apply_patch' },
      backActor,
    ),
    ev(5, 'room.created', { room: snap.room }, { kind: 'system' }),
  ];

  it('groups agents by human, me first, active agents first', () => {
    const lanes = selectLanes(snap, recent, T0, BETO);
    expect(lanes.map((l) => l.member.name)).toEqual(['Beto', 'Ana']);
    const ana = lanes[1]!;
    expect(ana.agents.map((a) => a.agent.label)).toEqual(['Estilos', 'Front']);
    expect(ana.memberClaims.map((c) => c.id)).toEqual(['clm_2']);
    expect(ana.workingSets).toHaveLength(1);
  });

  it('attaches current task, active claims, working set and newest-first activity', () => {
    const lanes = selectLanes(snap, recent, T0, ANA);
    const front = lanes[0]!.agents.find((a) => a.agent.id === AGENT_FRONT)!;
    expect(front.currentTask?.title).toBe('Pantalla de usuarios');
    expect(front.claims.map((c) => c.id)).toEqual(['clm_1']);
    expect(front.activity.map((a) => a.kind)).toEqual(['task', 'progress', 'edit']);
    expect(front.activity[0]!.text).toContain('En curso');
    expect(front.activity[2]!.path).toBe('web/src/users.tsx');
    const back = lanes[1]!.agents[0]!;
    expect(back.workingSets).toHaveLength(1);
    expect(back.activity).toHaveLength(1);
  });

  it('caps activity per agent', () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      ev(i + 1, 'agent.edit', { agentId: AGENT_FRONT, path: `f${i}.ts`, tool: 'Edit' }),
    );
    const lane = selectLanes(snap, many, T0, ANA)[0]!.agents.find(
      (a) => a.agent.id === AGENT_FRONT,
    )!;
    expect(lane.activity).toHaveLength(8);
    expect(lane.activity[0]!.path).toBe('f19.ts');
  });

  it('lists signature changes first', () => {
    const ws = workingSet();
    ws.files[0]!.symbols.push({
      ...ws.files[0]!.symbols[0]!,
      name: 'aHelper',
      signatureChanged: false,
    });
    expect(changedSymbols(ws).map((s) => s.name)).toEqual(['getUser', 'aHelper']);
  });
});

describe('selectBoard', () => {
  it('puts tasks in status columns with blockers, handoffs, questions and change requests', () => {
    const snap = snapshot({
      tasks: [
        task('tsk_api', { status: 'in_progress', assigneeAgentId: AGENT_BACK }),
        task('tsk_ui', {
          status: 'blocked',
          dependsOn: ['tsk_api', 'tsk_done', 'tsk_gone'],
          assigneeMemberId: ANA,
        }),
        task('tsk_done', { status: 'done' }),
      ],
      handoffs: [
        {
          id: 'hof_1',
          roomId: 'room_test',
          taskId: 'tsk_api',
          from: backActor,
          toAgentId: null,
          toMemberId: ANA,
          context: 'Falta auth',
          createdAt: T0,
          acceptedAt: null,
          acceptedBy: null,
        },
      ],
      questions: [
        question('qst_1', { taskId: 'tsk_ui' }),
        question('qst_2', { taskId: 'tsk_ui', status: 'answered', answer: 'sí', answeredAt: T0 }),
      ],
      taskChangeRequests: [taskChange('tcr_1', { taskId: 'tsk_ui' })],
    });
    const board = selectBoard(snap);
    expect(board.map((c) => c.status)).toEqual([
      'open',
      'claimed',
      'in_progress',
      'blocked',
      'review',
      'done',
      'cancelled',
    ]);
    const ui = board.find((c) => c.status === 'blocked')!.cards[0]!;
    expect(ui.blockedBy.map((b) => b.id)).toEqual(['tsk_api', 'tsk_gone']);
    expect(ui.blockedBy[1]!.task).toBeNull();
    expect(ui.assigneeMember?.name).toBe('Ana');
    expect(ui.openQuestions.map((q) => q.id)).toEqual(['qst_1']);
    expect(ui.pendingChanges).toHaveLength(1);
    const api = board.find((c) => c.status === 'in_progress')!.cards[0]!;
    expect(api.assigneeAgent?.id).toBe(AGENT_BACK);
    expect(api.pendingHandoffs).toHaveLength(1);
  });
});

describe('selectApprovals', () => {
  const snap = snapshot({
    contracts: [contract('ctr_users')],
    proposals: [
      proposal('prp_1'),
      proposal('prp_reviewed', {
        reviews: [{ memberId: ANA, decision: 'approve', comment: null, at: T0 }],
      }),
      proposal('prp_other', { requiredApprovers: [BETO] }),
      proposal('prp_done', { status: 'approved' }),
    ],
    questions: [
      question('qst_1', { createdAt: T0 + 5 }),
      question('qst_0'),
      question('qst_beto', { toMemberId: BETO }),
    ],
    taskChangeRequests: [
      taskChange('tcr_1'),
      taskChange('tcr_done', { status: 'approved', decidedAt: T0 }),
    ],
  });

  it('returns only what waits for this human, oldest first', () => {
    const a = selectApprovals(snap, ANA);
    expect(a.proposals.map((p) => p.id)).toEqual(['prp_1']);
    expect(a.questions.map((q) => q.id)).toEqual(['qst_0', 'qst_1']);
    expect(a.taskChanges.map((r) => r.id)).toEqual(['tcr_1']);
    expect(a.total).toBe(4);
    expect(selectApprovals(snap, BETO).proposals.map((p) => p.id)).toEqual(['prp_other']);
    expect(selectApprovals(snap, null).total).toBe(0);
  });
});

describe('selectAlerts', () => {
  it('sorts by severity, then newest first, and skips resolved ones', () => {
    const alerts = [
      alert('alr_info', { severity: 'info', createdAt: T0 + 9 }),
      alert('alr_w_old', { severity: 'warning', createdAt: T0 }),
      alert('alr_crit', { severity: 'critical', createdAt: T0 + 1 }),
      alert('alr_w_new', { severity: 'warning', createdAt: T0 + 5 }),
      alert('alr_res', {
        severity: 'critical',
        status: 'resolved',
        resolvedAt: T0,
        resolvedBy: 'auto',
      }),
    ];
    expect(selectAlerts(alerts).map((a) => a.id)).toEqual([
      'alr_crit',
      'alr_w_new',
      'alr_w_old',
      'alr_info',
    ]);
    expect(alertCounts(alerts)).toEqual({ critical: 1, warning: 2, info: 1 });
  });
});

describe('selectThreads and names', () => {
  it('groups replies under their root and orders threads by last activity', () => {
    const msgs = [
      message('msg_a', { createdAt: T0 }),
      message('msg_b', { createdAt: T0 + 10, to: { kind: 'agent', agentId: AGENT_FRONT } }),
      message('msg_a1', { createdAt: T0 + 20, threadId: 'msg_a' }),
      message('msg_x1', { createdAt: T0 + 5, threadId: 'msg_gone' }),
    ];
    const threads = selectThreads(msgs);
    expect(threads.map((t) => t.threadId)).toEqual(['msg_a', 'msg_b', 'msg_gone']);
    expect(threads[0]!.replies.map((m) => m.id)).toEqual(['msg_a1']);
    expect(threads[2]!.root).toBeNull();
    const snap = snapshot();
    expect(messageTargetLabel(snap, msgs[1]!)).toBe('Front (Claude Code)');
    expect(messageTargetLabel(snap, msgs[0]!)).toBe('todo el equipo');
  });

  it('labels actors, including agents with their human', () => {
    const snap = snapshot();
    expect(actorInfo(snap, backActor).label).toBe('Back (Codex) de Beto');
    expect(actorInfo(snap, { kind: 'member', memberId: ANA }).label).toBe('Ana');
    expect(actorInfo(snap, { kind: 'system' }).label).toBe('Pacto');
    expect(actorInfo(snap, { kind: 'member', memberId: 'mem_zzz' }).label).toBe(
      'integrante desconocido',
    );
  });
});

describe('layoutContractGraph', () => {
  const snap = snapshot({
    contracts: [
      contract('ctr_users'),
      contract('ctr_events', {
        name: 'order-events',
        kind: 'event',
        ownerAgentId: null,
        ownerMemberId: ANA,
        consumers: [
          { memberId: BETO, agentId: null },
          { memberId: ANA, agentId: AGENT_FRONT },
        ],
      }),
    ],
    proposals: [proposal('prp_1')],
  });

  it('places owners, contracts and consumers in three columns', () => {
    const g = layoutContractGraph(snap);
    expect(g.owners.map((o) => o.label)).toEqual(['Ana', 'Back']);
    expect(g.contracts.map((c) => c.contract.name)).toEqual(['order-events', 'users-api']);
    expect(g.contracts.find((c) => c.id === 'ctr_users')!.pendingProposals).toBe(1);
    expect(new Set(g.consumers.map((c) => c.label))).toEqual(new Set(['Beto', 'Front']));
    expect(g.edges.filter((e) => e.kind === 'owns')).toHaveLength(2);
    expect(g.edges.filter((e) => e.kind === 'consumes')).toHaveLength(3);
    expect(g.owners[0]!.x).toBeLessThan(g.contracts[0]!.x);
    expect(g.contracts[0]!.x).toBeLessThan(g.consumers[0]!.x);
    expect(g.width).toBe(g.consumers[0]!.x + GRAPH.partyWidth + GRAPH.padding);
  });

  it('is deterministic regardless of input order', () => {
    const reversed = {
      ...snap,
      contracts: [...snap.contracts].reverse(),
      members: [...snap.members].reverse(),
    };
    expect(layoutContractGraph(reversed)).toEqual(layoutContractGraph(snap));
  });

  it('handles an empty room', () => {
    const g = layoutContractGraph(snapshot());
    expect(g.contracts).toEqual([]);
    expect(g.edges).toEqual([]);
    expect(g.height).toBeGreaterThan(0);
  });
});

describe('contract.versioned as a metadata update', () => {
  const c = contract('ctr_users', { version: 2 });
  const snap = snapshot({ contracts: [c] });
  const consumersOnly = ev(5, 'contract.versioned', {
    contract: c,
    previousVersion: 2,
    proposalId: null,
  });
  const bump = ev(6, 'contract.versioned', {
    contract: c,
    previousVersion: 1,
    proposalId: 'prp_1',
  });

  it('tells a consumers-only change apart from a new version', () => {
    if (consumersOnly.type !== 'contract.versioned' || bump.type !== 'contract.versioned') {
      throw new Error('unreachable');
    }
    expect(isContractMetadataUpdate(consumersOnly)).toBe(true);
    expect(isContractMetadataUpdate(bump)).toBe(false);
  });

  it('describes each one accordingly in the agent lane', () => {
    expect(describeActivity(snap, consumersOnly)?.text).toBe(
      `Actualizó los consumidores de ${c.name}`,
    );
    expect(describeActivity(snap, bump)?.text).toBe(`Publicó ${c.name} v2`);
  });
});

describe('selectRecentlyResolved', () => {
  const system = { kind: 'system' } as const;
  const anaMember = { kind: 'member', memberId: ANA } as const;
  const autoClosed = alert('alr_auto', {
    status: 'resolved',
    resolvedBy: 'auto',
    resolvedAt: T0 + 3000,
  });
  const byHand = alert('alr_hand', {
    status: 'resolved',
    resolvedBy: ANA,
    resolvedAt: T0 + 4000,
  });
  const reopened = alert('alr_again', { status: 'resolved', resolvedBy: 'auto' });

  it('lists resolutions newest first, auto ones from the system actor', () => {
    const recent = [
      ev(3, 'alert.resolved', { alert: autoClosed }, system),
      ev(4, 'alert.resolved', { alert: byHand }, anaMember),
      ev(5, 'alert.resolved', { alert: reopened }, system),
    ];
    const snap = snapshot({ alerts: [alert('alr_again')] });
    const out = selectRecentlyResolved(snap, recent);
    expect(out.map((r) => r.alert.id)).toEqual(['alr_hand', 'alr_auto']);
    expect(out[0]).toMatchObject({ auto: false, memberId: ANA, at: T0 + 4000 });
    expect(out[1]).toMatchObject({ auto: true, memberId: null, at: T0 + 3000 });
  });

  it('dedupes by alert, respects the limit and ignores other events', () => {
    const recent = [
      ev(1, 'alert.raised', { alert: alert('alr_auto') }, system),
      ev(2, 'alert.resolved', { alert: autoClosed }, system),
      ev(3, 'alert.resolved', { alert: autoClosed }, system),
      ev(4, 'alert.resolved', { alert: byHand }, anaMember),
    ];
    expect(selectRecentlyResolved(snapshot(), recent)).toHaveLength(2);
    expect(selectRecentlyResolved(snapshot(), recent, 1).map((r) => r.alert.id)).toEqual([
      'alr_hand',
    ]);
  });

  it('falls back to the member actor when resolvedBy is missing', () => {
    const odd = alert('alr_odd', { status: 'resolved', resolvedBy: null, resolvedAt: null });
    const [entry] = selectRecentlyResolved(snapshot(), [
      ev(7, 'alert.resolved', { alert: odd }, anaMember),
    ]);
    expect(entry).toMatchObject({ auto: false, memberId: ANA, at: T0 + 7000 });
  });
});
