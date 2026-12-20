import type {
  Agent,
  Alert,
  Claim,
  Contract,
  ContractVersion,
  Handoff,
  Member,
  Message,
  PactoEvent,
  Proposal,
  Question,
  Room,
  Task,
  TaskChangeRequest,
  WorkingSet,
} from '@pacto/protocol';
import type * as s from './schema.js';

type Row<T extends { $inferSelect: unknown }> = T['$inferSelect'];

export const toRoom = (r: Row<typeof s.rooms>): Room => ({
  id: r.id,
  name: r.name,
  repo: r.repo,
  createdAt: r.createdAt,
});

export const toMember = (r: Row<typeof s.members>): Member => ({
  id: r.id,
  roomId: r.roomId,
  name: r.name,
  role: r.role,
  createdAt: r.createdAt,
});

export const toAgent = (r: Row<typeof s.agents>): Agent => ({
  id: r.id,
  roomId: r.roomId,
  memberId: r.memberId,
  label: r.label,
  tool: r.tool,
  sessionId: r.sessionId,
  status: r.status,
  currentTaskId: r.currentTaskId,
  lastSeenAt: r.lastSeenAt,
  createdAt: r.createdAt,
});

export const toTask = (r: Row<typeof s.tasks>): Task => ({
  id: r.id,
  roomId: r.roomId,
  title: r.title,
  description: r.description,
  status: r.status,
  assigneeAgentId: r.assigneeAgentId,
  assigneeMemberId: r.assigneeMemberId,
  dependsOn: r.dependsOn,
  createdBy: r.createdBy,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  version: r.version,
});

export const toHandoff = (r: Row<typeof s.handoffs>): Handoff => ({
  id: r.id,
  roomId: r.roomId,
  taskId: r.taskId,
  from: r.from,
  toAgentId: r.toAgentId,
  toMemberId: r.toMemberId,
  context: r.context,
  createdAt: r.createdAt,
  acceptedAt: r.acceptedAt,
  acceptedBy: r.acceptedBy ?? null,
});

export const toQuestion = (r: Row<typeof s.questions>): Question => ({
  id: r.id,
  roomId: r.roomId,
  taskId: r.taskId,
  askedBy: r.askedBy,
  toMemberId: r.toMemberId,
  body: r.body,
  status: r.status,
  answer: r.answer,
  answeredAt: r.answeredAt,
  createdAt: r.createdAt,
});

export const toTaskChangeRequest = (r: Row<typeof s.taskChangeRequests>): TaskChangeRequest => ({
  id: r.id,
  roomId: r.roomId,
  taskId: r.taskId,
  requestedBy: r.requestedBy,
  approverMemberId: r.approverMemberId,
  change: r.change,
  reason: r.reason,
  status: r.status,
  decidedAt: r.decidedAt,
  createdAt: r.createdAt,
});

export const toClaim = (r: Row<typeof s.claims>): Claim => ({
  id: r.id,
  roomId: r.roomId,
  memberId: r.memberId,
  agentId: r.agentId,
  kind: r.kind,
  pattern: r.pattern,
  fileGlob: r.fileGlob,
  taskId: r.taskId,
  reason: r.reason,
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
  releasedAt: r.releasedAt,
});

export const toContract = (r: Row<typeof s.contracts>): Contract => ({
  id: r.id,
  roomId: r.roomId,
  name: r.name,
  kind: r.kind,
  description: r.description,
  ownerMemberId: r.ownerMemberId,
  ownerAgentId: r.ownerAgentId,
  consumers: r.consumers,
  version: r.version,
  content: r.content,
  bindings: r.bindings,
  declarations: r.declarations,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

export const toContractVersion = (r: Row<typeof s.contractVersions>): ContractVersion => ({
  contractId: r.contractId,
  version: r.version,
  content: r.content,
  bindings: r.bindings,
  author: r.author,
  proposalId: r.proposalId,
  createdAt: r.createdAt,
});

export const toProposal = (r: Row<typeof s.proposals>): Proposal => ({
  id: r.id,
  roomId: r.roomId,
  contractId: r.contractId,
  baseVersion: r.baseVersion,
  content: r.content,
  bindings: r.bindings,
  summary: r.summary,
  proposedBy: r.proposedBy,
  status: r.status,
  requiredApprovers: r.requiredApprovers,
  reviews: r.reviews,
  createdAt: r.createdAt,
  resolvedAt: r.resolvedAt,
});

export const toMessage = (r: Row<typeof s.messages>): Message => ({
  id: r.id,
  roomId: r.roomId,
  from: r.from,
  to: r.to,
  threadId: r.threadId,
  body: r.body,
  taskChangeRequestId: r.taskChangeRequestId,
  createdAt: r.createdAt,
});

export const toWorkingSet = (r: Row<typeof s.workingSets>): WorkingSet => ({
  roomId: r.roomId,
  memberId: r.memberId,
  clientId: r.clientId,
  agentId: r.agentId,
  branch: r.branch,
  baseCommit: r.baseCommit,
  files: r.files,
  generatedAt: r.generatedAt,
  receivedAt: r.receivedAt,
});

export const toAlert = (r: Row<typeof s.alerts>): Alert => ({
  id: r.id,
  roomId: r.roomId,
  kind: r.kind,
  severity: r.severity,
  fingerprint: r.fingerprint,
  title: r.title,
  detail: r.detail,
  memberIds: r.memberIds,
  agentIds: r.agentIds,
  files: r.files,
  symbols: r.symbols,
  contractId: r.contractId,
  claimId: r.claimId,
  taskId: r.taskId,
  status: r.status,
  createdAt: r.createdAt,
  resolvedAt: r.resolvedAt,
  resolvedBy: (r.resolvedBy as Alert['resolvedBy']) ?? null,
});

export const toEvent = (r: Row<typeof s.events>): PactoEvent =>
  ({
    seq: r.seq,
    id: r.id,
    roomId: r.roomId,
    type: r.type,
    actor: r.actor,
    at: r.at,
    data: r.data,
  }) as PactoEvent;
