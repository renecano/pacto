import { z } from 'zod';
import { ActorRef, Id, LIMITS, RepoPath, ShortName, Text, Timestamp, Title } from './primitives.js';

// ---------------------------------------------------------------------------
// Room, members and agents
// ---------------------------------------------------------------------------

export const Room = z.object({
  id: Id,
  name: ShortName,
  /** Free-form repo identifier, e.g. `github.com/acme/app`. */
  repo: z.string().max(300).nullable(),
  createdAt: Timestamp,
});
export type Room = z.infer<typeof Room>;

export const MemberRole = z.enum(['owner', 'member']);
export type MemberRole = z.infer<typeof MemberRole>;

/** A human on the team. Only members can approve, answer and decide. */
export const Member = z.object({
  id: Id,
  roomId: Id,
  name: ShortName,
  role: MemberRole,
  createdAt: Timestamp,
});
export type Member = z.infer<typeof Member>;

export const AgentTool = z.enum(['claude-code', 'codex', 'cursor', 'other']);
export type AgentTool = z.infer<typeof AgentTool>;

export const AgentStatus = z.enum(['active', 'idle', 'offline']);
export type AgentStatus = z.infer<typeof AgentStatus>;

/** One AI coding session, owned by exactly one human member. */
export const Agent = z.object({
  id: Id,
  roomId: Id,
  memberId: Id,
  label: ShortName,
  tool: AgentTool,
  /** The tool's own session id (e.g. Claude Code `session_id`), if known. */
  sessionId: z.string().max(200).nullable(),
  status: AgentStatus,
  currentTaskId: Id.nullable(),
  lastSeenAt: Timestamp,
  createdAt: Timestamp,
});
export type Agent = z.infer<typeof Agent>;

// ---------------------------------------------------------------------------
// Tasks, handoffs, questions, change requests
// ---------------------------------------------------------------------------

export const TaskStatus = z.enum([
  'open',
  'claimed',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const Task = z.object({
  id: Id,
  roomId: Id,
  title: Title,
  description: Text,
  status: TaskStatus,
  assigneeAgentId: Id.nullable(),
  assigneeMemberId: Id.nullable(),
  dependsOn: z.array(Id).max(LIMITS.dependsOn),
  createdBy: ActorRef,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** Optimistic-concurrency counter, incremented on every change. */
  version: z.number().int().positive(),
});
export type Task = z.infer<typeof Task>;

export const Handoff = z.object({
  id: Id,
  roomId: Id,
  taskId: Id,
  from: ActorRef,
  toAgentId: Id.nullable(),
  toMemberId: Id.nullable(),
  /** What the next owner needs to know: state, decisions, open ends. */
  context: z.string().min(1).max(LIMITS.textLength),
  createdAt: Timestamp,
  acceptedAt: Timestamp.nullable(),
  acceptedBy: ActorRef.nullable(),
});
export type Handoff = z.infer<typeof Handoff>;

export const QuestionStatus = z.enum(['open', 'answered']);

/** A blocking question from an agent (or member) to a specific human. */
export const Question = z.object({
  id: Id,
  roomId: Id,
  taskId: Id.nullable(),
  askedBy: ActorRef,
  toMemberId: Id,
  body: z.string().min(1).max(LIMITS.textLength),
  status: QuestionStatus,
  answer: Text.nullable(),
  answeredAt: Timestamp.nullable(),
  createdAt: Timestamp,
});
export type Question = z.infer<typeof Question>;

/** Fields of a task that someone else may ask to change. */
export const TaskChange = z
  .object({
    title: Title.optional(),
    description: Text.optional(),
    status: TaskStatus.optional(),
    assigneeAgentId: Id.nullable().optional(),
    assigneeMemberId: Id.nullable().optional(),
    dependsOn: z.array(Id).max(LIMITS.dependsOn).optional(),
  })
  .refine((c) => Object.keys(c).length > 0, 'empty change');
export type TaskChange = z.infer<typeof TaskChange>;

export const DecisionStatus = z.enum(['pending', 'approved', 'rejected']);

/**
 * A request, by an agent, to change a task owned by another human. It only
 * takes effect once that human approves it.
 */
export const TaskChangeRequest = z.object({
  id: Id,
  roomId: Id,
  taskId: Id,
  requestedBy: ActorRef,
  approverMemberId: Id,
  change: TaskChange,
  reason: z.string().min(1).max(LIMITS.textLength),
  status: DecisionStatus,
  decidedAt: Timestamp.nullable(),
  createdAt: Timestamp,
});
export type TaskChangeRequest = z.infer<typeof TaskChangeRequest>;

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

export const ClaimKind = z.enum(['path', 'symbol']);
export type ClaimKind = z.infer<typeof ClaimKind>;

/**
 * A reservation. `path` claims hold a glob of repo paths; `symbol` claims hold
 * a symbol name (glob allowed, e.g. `User*` or `UserService.*`), optionally
 * restricted to files matching `fileGlob`.
 */
export const Claim = z.object({
  id: Id,
  roomId: Id,
  memberId: Id,
  agentId: Id.nullable(),
  kind: ClaimKind,
  pattern: z.string().min(1).max(500),
  fileGlob: z.string().min(1).max(500).nullable(),
  taskId: Id.nullable(),
  reason: Text.nullable(),
  createdAt: Timestamp,
  expiresAt: Timestamp.nullable(),
  releasedAt: Timestamp.nullable(),
});
export type Claim = z.infer<typeof Claim>;

// ---------------------------------------------------------------------------
// Radar: symbols extracted from uncommitted changes (never file contents)
// ---------------------------------------------------------------------------

export const SymbolKind = z.enum([
  'function',
  'class',
  'method',
  'property',
  'interface',
  'type',
  'enum',
  'variable',
  'namespace',
]);
export type SymbolKind = z.infer<typeof SymbolKind>;

/** Hex digest identifying a normalized declaration shape. */
export const Hash = z.string().regex(/^[0-9a-f]{16,64}$/);

export const SymbolChangeKind = z.enum(['added', 'modified', 'removed']);
export type SymbolChangeKind = z.infer<typeof SymbolChangeKind>;

export const SymbolChange = z.object({
  /** Qualified name, e.g. `getUser` or `UserService.getUser`. */
  name: z.string().min(1).max(300),
  kind: SymbolKind,
  exported: z.boolean(),
  change: SymbolChangeKind,
  /** True when the declaration's signature (not only its body) changed. */
  signatureChanged: z.boolean(),
  signatureHash: Hash.nullable(),
  previousSignatureHash: Hash.nullable(),
});
export type SymbolChange = z.infer<typeof SymbolChange>;

export const ImportRef = z.object({
  /** Module specifier as written, e.g. `../api/types` or `zod`. */
  from: z.string().min(1).max(500),
  names: z.array(z.string().min(1).max(300)).max(LIMITS.importsPerFile),
});
export type ImportRef = z.infer<typeof ImportRef>;

export const SourceLanguage = z.enum(['typescript', 'tsx', 'javascript']);
export type SourceLanguage = z.infer<typeof SourceLanguage>;

export const FileChangeStatus = z.enum(['added', 'modified', 'deleted', 'renamed']);

export const FileChange = z.object({
  path: RepoPath,
  status: FileChangeStatus,
  previousPath: RepoPath.nullable(),
  /** `null` when the file is not analyzed (non TS/JS, binary, too large). */
  language: SourceLanguage.nullable(),
  symbols: z.array(SymbolChange).max(LIMITS.symbolsPerFile),
  imports: z.array(ImportRef).max(LIMITS.importsPerFile),
});
export type FileChange = z.infer<typeof FileChange>;

/** What one working copy has changed but not committed, as last reported. */
export const WorkingSet = z.object({
  roomId: Id,
  memberId: Id,
  /** Stable id of the reporting daemon (one per working copy). */
  clientId: z.string().min(8).max(64),
  agentId: Id.nullable(),
  branch: z.string().max(300).nullable(),
  baseCommit: z.string().max(64).nullable(),
  files: z.array(FileChange).max(LIMITS.filesPerReport),
  generatedAt: Timestamp,
  receivedAt: Timestamp,
});
export type WorkingSet = z.infer<typeof WorkingSet>;

// ---------------------------------------------------------------------------
// Contracts and proposals
// ---------------------------------------------------------------------------

export const ContractKind = z.enum(['openapi', 'typescript', 'json-schema', 'event']);
export type ContractKind = z.infer<typeof ContractKind>;

export const ContractConsumer = z.object({
  memberId: Id,
  agentId: Id.nullable(),
});
export type ContractConsumer = z.infer<typeof ContractConsumer>;

/** Where in the code a contract is implemented or consumed. */
export const ContractBindings = z.object({
  paths: z.array(z.string().min(1).max(500)).max(LIMITS.bindings),
  symbols: z.array(z.string().min(1).max(300)).max(LIMITS.bindings),
});
export type ContractBindings = z.infer<typeof ContractBindings>;

/** A declaration found in a `typescript` contract, computed by the server. */
export const ContractDeclaration = z.object({
  name: z.string().min(1).max(300),
  kind: SymbolKind,
  signatureHash: Hash,
});
export type ContractDeclaration = z.infer<typeof ContractDeclaration>;

export const ContractName = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'use lowercase letters, digits, dot, dash or underscore');

export const Contract = z.object({
  id: Id,
  roomId: Id,
  name: ContractName,
  kind: ContractKind,
  description: Text,
  ownerMemberId: Id,
  ownerAgentId: Id.nullable(),
  consumers: z.array(ContractConsumer).max(LIMITS.consumers),
  version: z.number().int().positive(),
  content: z.string().min(1).max(LIMITS.contractContentLength),
  bindings: ContractBindings,
  declarations: z.array(ContractDeclaration),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Contract = z.infer<typeof Contract>;

export const ContractVersion = z.object({
  contractId: Id,
  version: z.number().int().positive(),
  content: z.string().min(1).max(LIMITS.contractContentLength),
  bindings: ContractBindings,
  author: ActorRef,
  proposalId: Id.nullable(),
  createdAt: Timestamp,
});
export type ContractVersion = z.infer<typeof ContractVersion>;

export const ProposalStatus = z.enum([
  'pending',
  'approved',
  'rejected',
  'superseded',
  'withdrawn',
]);
export type ProposalStatus = z.infer<typeof ProposalStatus>;

export const ReviewDecision = z.enum(['approve', 'reject']);
export type ReviewDecision = z.infer<typeof ReviewDecision>;

export const ProposalReview = z.object({
  memberId: Id,
  decision: ReviewDecision,
  comment: Text.nullable(),
  at: Timestamp,
});
export type ProposalReview = z.infer<typeof ProposalReview>;

export const Proposal = z.object({
  id: Id,
  roomId: Id,
  contractId: Id,
  /** Contract version the proposal was written against. */
  baseVersion: z.number().int().positive(),
  content: z.string().min(1).max(LIMITS.contractContentLength),
  bindings: ContractBindings,
  summary: z.string().min(1).max(LIMITS.textLength),
  proposedBy: ActorRef,
  status: ProposalStatus,
  /** Human members whose approval is required (owners of the consumers). */
  requiredApprovers: z.array(Id),
  reviews: z.array(ProposalReview),
  createdAt: Timestamp,
  resolvedAt: Timestamp.nullable(),
});
export type Proposal = z.infer<typeof Proposal>;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export const MessageTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('broadcast') }),
  z.object({ kind: z.literal('member'), memberId: Id }),
  z.object({ kind: z.literal('agent'), agentId: Id }),
]);
export type MessageTarget = z.infer<typeof MessageTarget>;

export const Message = z.object({
  id: Id,
  roomId: Id,
  from: ActorRef,
  to: MessageTarget,
  /** Id of the root message of the thread, or null for a root message. */
  threadId: Id.nullable(),
  body: z.string().min(1).max(LIMITS.textLength),
  /** Set when the message carries a request to change someone's task. */
  taskChangeRequestId: Id.nullable(),
  createdAt: Timestamp,
});
export type Message = z.infer<typeof Message>;

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export const AlertKind = z.enum([
  /** Someone edits a path or symbol that another member's agent claimed. */
  'claim_conflict',
  /** Two working copies modify the same symbol at the same time. */
  'symbol_collision',
  /** A change makes code diverge from an approved contract. */
  'contract_violation',
  /** A symbol bound to a contract changed its signature without a proposal. */
  'contract_drift',
  /** A working copy changes the signature of a symbol another one imports. */
  'dependency_break',
  /** Work started on a task whose dependencies are not done. */
  'task_dependency',
]);
export type AlertKind = z.infer<typeof AlertKind>;

export const Severity = z.enum(['info', 'warning', 'critical']);
export type Severity = z.infer<typeof Severity>;

export const AlertStatus = z.enum(['open', 'resolved']);

export const Alert = z.object({
  id: Id,
  roomId: Id,
  kind: AlertKind,
  severity: Severity,
  /** Stable key: the same situation never raises two open alerts. */
  fingerprint: z.string().min(1).max(500),
  title: z.string().min(1).max(LIMITS.titleLength),
  detail: Text,
  memberIds: z.array(Id),
  agentIds: z.array(Id),
  files: z.array(RepoPath),
  symbols: z.array(z.string()),
  contractId: Id.nullable(),
  claimId: Id.nullable(),
  taskId: Id.nullable(),
  status: AlertStatus,
  createdAt: Timestamp,
  resolvedAt: Timestamp.nullable(),
  /** `auto` when the situation disappeared, otherwise the resolving member. */
  resolvedBy: z.union([z.literal('auto'), Id]).nullable(),
});
export type Alert = z.infer<typeof Alert>;
