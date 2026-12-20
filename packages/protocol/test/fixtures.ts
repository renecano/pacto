import type { Agent, Claim, Member, Room, RoomSnapshot, Task } from '../src/index.js';

export const T0 = 1_766_000_000_000;

export const room: Room = {
  id: 'room_r1',
  name: 'Hackatón',
  repo: 'github.com/acme/app',
  createdAt: T0,
};
export const ana: Member = {
  id: 'mem_ana',
  roomId: room.id,
  name: 'Ana',
  role: 'owner',
  createdAt: T0,
};
export const beto: Member = {
  id: 'mem_beto',
  roomId: room.id,
  name: 'Beto',
  role: 'member',
  createdAt: T0,
};
export const front: Agent = {
  id: 'agt_front',
  roomId: room.id,
  memberId: ana.id,
  label: 'Front',
  tool: 'claude-code',
  sessionId: 'sess-1',
  status: 'active',
  currentTaskId: null,
  lastSeenAt: T0,
  createdAt: T0,
};

export function task(over: Partial<Task> = {}): Task {
  return {
    id: 'tsk_1',
    roomId: room.id,
    title: 'API de usuarios',
    description: '',
    status: 'open',
    assigneeAgentId: null,
    assigneeMemberId: null,
    dependsOn: [],
    createdBy: { kind: 'member', memberId: ana.id },
    createdAt: T0,
    updatedAt: T0,
    version: 1,
    ...over,
  };
}

export function claim(over: Partial<Claim> = {}): Claim {
  return {
    id: 'clm_1',
    roomId: room.id,
    memberId: ana.id,
    agentId: front.id,
    kind: 'path',
    pattern: 'src/api/**',
    fileGlob: null,
    taskId: null,
    reason: null,
    createdAt: T0,
    expiresAt: null,
    releasedAt: null,
    ...over,
  };
}

export function emptySnapshot(headSeq = 0): RoomSnapshot {
  return {
    room,
    members: [ana],
    agents: [],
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
    headSeq,
  };
}
