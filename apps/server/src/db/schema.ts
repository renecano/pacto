import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type {
  ActorRef,
  AgentStatus,
  AgentTool,
  AlertKind,
  ClaimKind,
  ContractBindings,
  ContractConsumer,
  ContractDeclaration,
  ContractKind,
  FileChange,
  MemberRole,
  MessageTarget,
  ProposalReview,
  ProposalStatus,
  Severity,
  TaskChange,
  TaskStatus,
} from '@pacto/protocol';

const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();

export const rooms = sqliteTable('rooms', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  repo: text('repo'),
  inviteCode: text('invite_code').notNull().unique(),
  createdAt: integer('created_at').notNull(),
});

export const members = sqliteTable(
  'members',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    name: text('name').notNull(),
    role: text('role').$type<MemberRole>().notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('members_room').on(t.roomId)],
);

export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    memberId: text('member_id')
      .notNull()
      .references(() => members.id),
    label: text('label').notNull(),
    tool: text('tool').$type<AgentTool>().notNull(),
    sessionId: text('session_id'),
    status: text('status').$type<AgentStatus>().notNull(),
    currentTaskId: text('current_task_id'),
    tokenHash: text('token_hash').notNull().unique(),
    lastSeenAt: integer('last_seen_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('agents_room').on(t.roomId)],
);

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    title: text('title').notNull(),
    description: text('description').notNull(),
    status: text('status').$type<TaskStatus>().notNull(),
    assigneeAgentId: text('assignee_agent_id'),
    assigneeMemberId: text('assignee_member_id'),
    dependsOn: json<string[]>('depends_on').notNull(),
    createdBy: json<ActorRef>('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    version: integer('version').notNull(),
  },
  (t) => [index('tasks_room').on(t.roomId)],
);

export const handoffs = sqliteTable(
  'handoffs',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id),
    from: json<ActorRef>('from_actor').notNull(),
    toAgentId: text('to_agent_id'),
    toMemberId: text('to_member_id'),
    context: text('context').notNull(),
    createdAt: integer('created_at').notNull(),
    acceptedAt: integer('accepted_at'),
    acceptedBy: json<ActorRef>('accepted_by'),
  },
  (t) => [index('handoffs_room').on(t.roomId)],
);

export const questions = sqliteTable(
  'questions',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    taskId: text('task_id'),
    askedBy: json<ActorRef>('asked_by').notNull(),
    toMemberId: text('to_member_id').notNull(),
    body: text('body').notNull(),
    status: text('status').$type<'open' | 'answered'>().notNull(),
    answer: text('answer'),
    answeredAt: integer('answered_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('questions_room').on(t.roomId)],
);

export const taskChangeRequests = sqliteTable(
  'task_change_requests',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    taskId: text('task_id').notNull(),
    requestedBy: json<ActorRef>('requested_by').notNull(),
    approverMemberId: text('approver_member_id').notNull(),
    change: json<TaskChange>('change').notNull(),
    reason: text('reason').notNull(),
    status: text('status').$type<'pending' | 'approved' | 'rejected'>().notNull(),
    decidedAt: integer('decided_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('tcr_room').on(t.roomId)],
);

export const claims = sqliteTable(
  'claims',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    memberId: text('member_id').notNull(),
    agentId: text('agent_id'),
    kind: text('kind').$type<ClaimKind>().notNull(),
    pattern: text('pattern').notNull(),
    fileGlob: text('file_glob'),
    taskId: text('task_id'),
    reason: text('reason'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at'),
    releasedAt: integer('released_at'),
  },
  (t) => [index('claims_room_active').on(t.roomId, t.releasedAt)],
);

export const contracts = sqliteTable(
  'contracts',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    name: text('name').notNull(),
    kind: text('kind').$type<ContractKind>().notNull(),
    description: text('description').notNull(),
    ownerMemberId: text('owner_member_id').notNull(),
    ownerAgentId: text('owner_agent_id'),
    consumers: json<ContractConsumer[]>('consumers').notNull(),
    version: integer('version').notNull(),
    content: text('content').notNull(),
    bindings: json<ContractBindings>('bindings').notNull(),
    declarations: json<ContractDeclaration[]>('declarations').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('contracts_room_name').on(t.roomId, t.name)],
);

export const contractVersions = sqliteTable(
  'contract_versions',
  {
    contractId: text('contract_id')
      .notNull()
      .references(() => contracts.id),
    version: integer('version').notNull(),
    content: text('content').notNull(),
    bindings: json<ContractBindings>('bindings').notNull(),
    author: json<ActorRef>('author').notNull(),
    proposalId: text('proposal_id'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.contractId, t.version] })],
);

export const proposals = sqliteTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    contractId: text('contract_id')
      .notNull()
      .references(() => contracts.id),
    baseVersion: integer('base_version').notNull(),
    content: text('content').notNull(),
    bindings: json<ContractBindings>('bindings').notNull(),
    summary: text('summary').notNull(),
    proposedBy: json<ActorRef>('proposed_by').notNull(),
    status: text('status').$type<ProposalStatus>().notNull(),
    requiredApprovers: json<string[]>('required_approvers').notNull(),
    reviews: json<ProposalReview[]>('reviews').notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (t) => [index('proposals_room').on(t.roomId)],
);

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    /** Seq of the `message.sent` event: the inbox cursor. */
    seq: integer('seq').notNull(),
    from: json<ActorRef>('from_actor').notNull(),
    to: json<MessageTarget>('to_target').notNull(),
    toKind: text('to_kind').$type<MessageTarget['kind']>().notNull(),
    toId: text('to_id'),
    threadId: text('thread_id'),
    body: text('body').notNull(),
    taskChangeRequestId: text('task_change_request_id'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('messages_room_seq').on(t.roomId, t.seq)],
);

export const workingSets = sqliteTable(
  'working_sets',
  {
    roomId: text('room_id').notNull(),
    clientId: text('client_id').notNull(),
    memberId: text('member_id').notNull(),
    agentId: text('agent_id'),
    branch: text('branch'),
    baseCommit: text('base_commit'),
    files: json<FileChange[]>('files').notNull(),
    generatedAt: integer('generated_at').notNull(),
    receivedAt: integer('received_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.clientId] })],
);

export const alerts = sqliteTable(
  'alerts',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    kind: text('kind').$type<AlertKind>().notNull(),
    severity: text('severity').$type<Severity>().notNull(),
    fingerprint: text('fingerprint').notNull(),
    title: text('title').notNull(),
    detail: text('detail').notNull(),
    memberIds: json<string[]>('member_ids').notNull(),
    agentIds: json<string[]>('agent_ids').notNull(),
    files: json<string[]>('files').notNull(),
    symbols: json<string[]>('symbols').notNull(),
    contractId: text('contract_id'),
    claimId: text('claim_id'),
    taskId: text('task_id'),
    status: text('status').$type<'open' | 'resolved'>().notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
    resolvedBy: text('resolved_by'),
  },
  (t) => [
    index('alerts_room_status').on(t.roomId, t.status),
    // The same situation never has two open alerts.
    uniqueIndex('alerts_open_fingerprint')
      .on(t.roomId, t.fingerprint)
      .where(sql`status = 'open'`),
  ],
);

/**
 * Fingerprints a human dismissed by hand. While the radar keeps finding the
 * same situation, its alert is not raised again; the row is dropped as soon as
 * the situation disappears, so a later recurrence alerts normally.
 */
export const alertSuppressions = sqliteTable(
  'alert_suppressions',
  {
    roomId: text('room_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    alertId: text('alert_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.fingerprint] })],
);

/** Append-only. UPDATE and DELETE are rejected by triggers (see migrations). */
export const events = sqliteTable(
  'events',
  {
    roomId: text('room_id').notNull(),
    seq: integer('seq').notNull(),
    id: text('id').notNull().unique(),
    type: text('type').notNull(),
    actor: json<ActorRef>('actor').notNull(),
    at: integer('at').notNull(),
    data: json<unknown>('data').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.seq] })],
);
