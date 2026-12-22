import {
  RoomSnapshot,
  type ActorRef,
  type Agent,
  type Alert,
  type Claim,
  type Contract,
  type Member,
  type Message,
  type PactoEvent,
  type Proposal,
  type Question,
  type Task,
  type TaskChangeRequest,
  type WorkingSet,
} from '@pacto/protocol';

/** Small, valid protocol objects for tests. Every factory output passes the zod schemas. */

export const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
export const ROOM_ID = 'room_test';
export const ANA = 'mem_ana';
export const BETO = 'mem_beto';
export const AGENT_FRONT = 'agt_front';
export const AGENT_BACK = 'agt_back';

export const anaActor: ActorRef = { kind: 'member', memberId: ANA };
export const frontActor: ActorRef = { kind: 'agent', agentId: AGENT_FRONT, memberId: ANA };
export const backActor: ActorRef = { kind: 'agent', agentId: AGENT_BACK, memberId: BETO };

export function member(id: string, name: string, role: Member['role'] = 'member'): Member {
  return { id, roomId: ROOM_ID, name, role, createdAt: T0 };
}

export function agent(id: string, memberId: string, patch: Partial<Agent> = {}): Agent {
  return {
    id,
    roomId: ROOM_ID,
    memberId,
    label: id === AGENT_FRONT ? 'Front' : 'Back',
    tool: 'claude-code',
    sessionId: null,
    status: 'active',
    currentTaskId: null,
    lastSeenAt: T0,
    createdAt: T0,
    ...patch,
  };
}

export function task(id: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    roomId: ROOM_ID,
    title: `Tarea ${id}`,
    description: '',
    status: 'open',
    assigneeAgentId: null,
    assigneeMemberId: null,
    dependsOn: [],
    createdBy: anaActor,
    createdAt: T0,
    updatedAt: T0,
    version: 1,
    ...patch,
  };
}

export function claim(id: string, patch: Partial<Claim> = {}): Claim {
  return {
    id,
    roomId: ROOM_ID,
    memberId: ANA,
    agentId: AGENT_FRONT,
    kind: 'path',
    pattern: 'web/src/**',
    fileGlob: null,
    taskId: null,
    reason: null,
    createdAt: T0,
    expiresAt: null,
    releasedAt: null,
    ...patch,
  };
}

export const USERS_V1 = 'export interface User {\n  id: string;\n  name: string;\n}\n';
export const USERS_V2 =
  'export interface User {\n  id: string;\n  name: string;\n  email: string;\n}\n';

export function contract(id: string, patch: Partial<Contract> = {}): Contract {
  return {
    id,
    roomId: ROOM_ID,
    name: 'users-api',
    kind: 'typescript',
    description: 'Forma del usuario',
    ownerMemberId: BETO,
    ownerAgentId: AGENT_BACK,
    consumers: [{ memberId: ANA, agentId: AGENT_FRONT }],
    version: 1,
    content: USERS_V1,
    bindings: { paths: ['api/src/users/**'], symbols: ['User'] },
    declarations: [{ name: 'User', kind: 'interface', signatureHash: 'aaaaaaaaaaaaaaaaaaaaaaaa' }],
    createdAt: T0,
    updatedAt: T0,
    ...patch,
  };
}

export function proposal(id: string, patch: Partial<Proposal> = {}): Proposal {
  return {
    id,
    roomId: ROOM_ID,
    contractId: 'ctr_users',
    baseVersion: 1,
    content: USERS_V2,
    bindings: { paths: ['api/src/users/**'], symbols: ['User'] },
    summary: 'Agregar email',
    proposedBy: backActor,
    status: 'pending',
    requiredApprovers: [ANA],
    reviews: [],
    createdAt: T0,
    resolvedAt: null,
    ...patch,
  };
}

export function question(id: string, patch: Partial<Question> = {}): Question {
  return {
    id,
    roomId: ROOM_ID,
    taskId: null,
    askedBy: backActor,
    toMemberId: ANA,
    body: '¿Paginamos /users?',
    status: 'open',
    answer: null,
    answeredAt: null,
    createdAt: T0,
    ...patch,
  };
}

export function taskChange(id: string, patch: Partial<TaskChangeRequest> = {}): TaskChangeRequest {
  return {
    id,
    roomId: ROOM_ID,
    taskId: 'tsk_a',
    requestedBy: backActor,
    approverMemberId: ANA,
    change: { status: 'blocked' },
    reason: 'Espera el endpoint',
    status: 'pending',
    decidedAt: null,
    createdAt: T0,
    ...patch,
  };
}

export function alert(id: string, patch: Partial<Alert> = {}): Alert {
  return {
    id,
    roomId: ROOM_ID,
    kind: 'symbol_collision',
    severity: 'warning',
    fingerprint: `fp:${id}`,
    title: 'Dos copias modifican getUser',
    detail: '',
    memberIds: [ANA, BETO],
    agentIds: [AGENT_FRONT, AGENT_BACK],
    files: ['api/src/users/service.ts'],
    symbols: ['getUser'],
    contractId: null,
    claimId: null,
    taskId: null,
    status: 'open',
    createdAt: T0,
    resolvedAt: null,
    resolvedBy: null,
    ...patch,
  };
}

export function message(id: string, patch: Partial<Message> = {}): Message {
  return {
    id,
    roomId: ROOM_ID,
    from: backActor,
    to: { kind: 'broadcast' },
    threadId: null,
    body: 'Hola equipo',
    taskChangeRequestId: null,
    createdAt: T0,
    ...patch,
  };
}

export function workingSet(patch: Partial<WorkingSet> = {}): WorkingSet {
  return {
    roomId: ROOM_ID,
    memberId: BETO,
    clientId: 'client-beto-1',
    agentId: AGENT_BACK,
    branch: 'feat/users',
    baseCommit: 'abc1234',
    files: [
      {
        path: 'api/src/users/service.ts',
        status: 'modified',
        previousPath: null,
        language: 'typescript',
        symbols: [
          {
            name: 'getUser',
            kind: 'function',
            exported: true,
            change: 'modified',
            signatureChanged: true,
            signatureHash: 'bbbbbbbbbbbbbbbbbbbbbbbb',
            previousSignatureHash: 'cccccccccccccccccccccccc',
          },
        ],
        imports: [],
      },
    ],
    generatedAt: T0,
    receivedAt: T0,
    ...patch,
  };
}

export function snapshot(patch: Partial<RoomSnapshot> = {}): RoomSnapshot {
  const s: RoomSnapshot = {
    room: { id: ROOM_ID, name: 'Hackatón', repo: 'github.com/equipo/app', createdAt: T0 },
    members: [member(ANA, 'Ana', 'owner'), member(BETO, 'Beto')],
    agents: [agent(AGENT_FRONT, ANA), agent(AGENT_BACK, BETO, { tool: 'codex' })],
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
    headSeq: 0,
    ...patch,
  };
  return RoomSnapshot.parse(s);
}

let evtCounter = 0;
/** Build an event of any type with the given seq. */
export function ev<T extends PactoEvent['type']>(
  seq: number,
  type: T,
  data: Extract<PactoEvent, { type: T }>['data'],
  actor: ActorRef = frontActor,
): PactoEvent {
  evtCounter++;
  return {
    seq,
    id: `evt_${seq}x${evtCounter}`,
    roomId: ROOM_ID,
    type,
    actor,
    at: T0 + seq * 1000,
    data,
  } as PactoEvent;
}
