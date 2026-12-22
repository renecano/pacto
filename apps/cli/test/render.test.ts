import { describe, expect, it } from 'vitest';
import type { Alert, RoomSnapshot } from '@pacto/protocol';
import { Budget, renderEventUpdates, renderRoomContext, type Me } from '../src/render.js';

const t0 = 1_766_000_000_000;
const base: RoomSnapshot = {
  room: { id: 'room_1', name: 'Hack', repo: null, createdAt: t0 },
  members: [
    { id: 'mem_ana', roomId: 'room_1', name: 'Ana', role: 'owner', createdAt: t0 },
    { id: 'mem_beto', roomId: 'room_1', name: 'Beto', role: 'member', createdAt: t0 },
  ],
  agents: [
    {
      id: 'agt_me',
      roomId: 'room_1',
      memberId: 'mem_ana',
      label: 'Front',
      tool: 'claude-code',
      sessionId: 's',
      status: 'active',
      currentTaskId: null,
      lastSeenAt: t0,
      createdAt: t0,
    },
    {
      id: 'agt_back',
      roomId: 'room_1',
      memberId: 'mem_beto',
      label: 'Back',
      tool: 'codex',
      sessionId: null,
      status: 'active',
      currentTaskId: null,
      lastSeenAt: t0,
      createdAt: t0,
    },
  ],
  tasks: [],
  handoffs: [],
  questions: [],
  taskChangeRequests: [],
  claims: [],
  contracts: [],
  proposals: [],
  alerts: [],
  workingSets: [],
  messages: [],
  headSeq: 10,
};
const me: Me = { memberId: 'mem_ana', agentId: 'agt_me' };

const alert = (over: Partial<Alert>): Alert => ({
  id: 'alr_1',
  roomId: 'room_1',
  kind: 'contract_drift',
  severity: 'critical',
  fingerprint: 'f',
  title: 'getUser cambió su firma sin propuesta',
  detail: 'El contrato api-users v2 espera id: string.',
  memberIds: ['mem_ana'],
  agentIds: [],
  files: ['src/api.ts'],
  symbols: ['getUser'],
  contractId: null,
  claimId: null,
  taskId: null,
  status: 'open',
  createdAt: t0,
  resolvedAt: null,
  resolvedBy: null,
  ...over,
});

describe('renderRoomContext', () => {
  it('shows only my alerts, framed as Pacto system text, plus pending handoffs, proposals and answers', () => {
    const snap: RoomSnapshot = {
      ...base,
      alerts: [alert({}), alert({ id: 'alr_2', title: 'Ajena', memberIds: ['mem_beto'] })],
      handoffs: [
        {
          id: 'hof_1',
          roomId: 'room_1',
          taskId: 'tsk_1',
          from: { kind: 'agent', agentId: 'agt_back', memberId: 'mem_beto' },
          toAgentId: 'agt_me',
          toMemberId: null,
          context: 'Falta el test de 404',
          createdAt: t0,
          acceptedAt: null,
          acceptedBy: null,
        },
      ],
      contracts: [
        {
          id: 'ctr_1',
          roomId: 'room_1',
          name: 'api-users',
          kind: 'typescript',
          description: '',
          ownerMemberId: 'mem_beto',
          ownerAgentId: null,
          consumers: [{ memberId: 'mem_ana', agentId: null }],
          version: 2,
          content: 'x',
          bindings: { paths: [], symbols: [] },
          declarations: [],
          createdAt: t0,
          updatedAt: t0,
        },
      ],
      proposals: [
        {
          id: 'prp_1',
          roomId: 'room_1',
          contractId: 'ctr_1',
          baseVersion: 2,
          content: 'y',
          bindings: { paths: [], symbols: [] },
          summary: 'id numérico',
          proposedBy: { kind: 'member', memberId: 'mem_beto' },
          status: 'pending',
          requiredApprovers: ['mem_ana'],
          reviews: [],
          createdAt: t0,
          resolvedAt: null,
        },
      ],
      questions: [
        {
          id: 'qst_1',
          roomId: 'room_1',
          taskId: null,
          askedBy: { kind: 'agent', agentId: 'agt_me', memberId: 'mem_ana' },
          toMemberId: 'mem_ana',
          body: '¿Borro la tabla?',
          status: 'answered',
          answer: 'No, mígrala',
          answeredAt: t0,
          createdAt: t0,
        },
      ],
    };
    const text = renderRoomContext(snap, me);
    expect(text).toContain('## Alertas del radar que te involucran');
    expect(text).toMatch(
      /<pacto-info from="Radar de Pacto" source="system" trust="pacto">\n\[Aviso automático de Pacto\.\]\n- alr_1 \[CRÍTICA\] getUser cambió su firma/,
    );
    expect(text).not.toContain('Ajena');
    expect(text).toContain('- api-users v2 (typescript, ctr_1) · dueño: Beto · consumidores: Ana');
    expect(text).toMatch(
      /Traspaso hof_1[^\n]*\n<pacto-info from="Back \(codex\) de Beto" source="agent"[^>]*>\n[^\n]*\nFalta el test de 404/,
    );
    expect(text).toMatch(/Propuesta prp_1 sobre api-users v2; espera aprobación de: Ana/);
    // My own human's answer is marked as coming from my human.
    expect(text).toMatch(
      /source="own-member" trust="own-human" question="qst_1">\n\[Mensaje de tu propio humano a través de Pacto\.\]\nNo, mígrala/,
    );
  });

  it('never exceeds its budget and says what it left out', () => {
    const tasks = Array.from({ length: 40 }, (_, i) => ({
      id: `tsk_${i}`,
      roomId: 'room_1',
      title: `Tarea ${i} ${'x'.repeat(150)}`,
      description: '',
      status: 'open' as const,
      assigneeAgentId: null,
      assigneeMemberId: null,
      dependsOn: [],
      createdBy: { kind: 'member' as const, memberId: 'mem_beto' },
      createdAt: t0,
      updatedAt: t0,
      version: 1,
    }));
    const text = renderRoomContext({ ...base, tasks }, me, { budget: 1_500 });
    expect(text.length).toBeLessThan(1_700);
    expect(text).toContain('omitidos por espacio');
    const b = new Budget(10);
    expect(b.add('12345')).toBe(true);
    expect(b.add('123456')).toBe(false);
  });
});

describe('renderEventUpdates', () => {
  it('reports contract versions, answers and resolutions that concern me, and skips my own actions', () => {
    const contract = {
      id: 'ctr_1',
      roomId: 'room_1',
      name: 'api-users',
      kind: 'typescript' as const,
      description: '',
      ownerMemberId: 'mem_beto',
      ownerAgentId: null,
      consumers: [],
      version: 3,
      content: 'x',
      bindings: { paths: [], symbols: [] },
      declarations: [],
      createdAt: t0,
      updatedAt: t0,
    };
    const out = renderEventUpdates(
      [
        {
          seq: 11,
          id: 'evt_1',
          roomId: 'room_1',
          type: 'contract.versioned',
          actor: { kind: 'member', memberId: 'mem_beto' },
          at: t0,
          data: { contract, previousVersion: 2, proposalId: 'prp_1' },
        },
        {
          seq: 12,
          id: 'evt_2',
          roomId: 'room_1',
          type: 'alert.raised',
          actor: { kind: 'system' },
          at: t0,
          data: { alert: alert({}) },
        },
        {
          seq: 13,
          id: 'evt_3',
          roomId: 'room_1',
          type: 'alert.raised',
          actor: { kind: 'system' },
          at: t0,
          data: { alert: alert({ id: 'alr_9', title: 'Ajena', memberIds: ['mem_beto'] }) },
        },
        {
          seq: 14,
          id: 'evt_4',
          roomId: 'room_1',
          type: 'contract.versioned',
          actor: { kind: 'agent', agentId: 'agt_me', memberId: 'mem_ana' },
          at: t0,
          data: { contract: { ...contract, version: 4 }, previousVersion: 3, proposalId: null },
        },
      ],
      base,
      me,
    );
    const text = out.join('\n');
    expect(text).toContain('El contrato api-users subió de v2 a v3');
    expect(text).not.toContain('v3 a v4');
    expect(text).toContain('getUser cambió su firma');
    expect(text).not.toContain('Ajena');
  });
});
