import { z } from 'zod';
import {
  Agent,
  AgentStatus,
  AgentTool,
  Alert,
  Claim,
  ClaimKind,
  Contract,
  ContractBindings,
  ContractConsumer,
  ContractKind,
  ContractName,
  ContractVersion,
  FileChange,
  Handoff,
  Member,
  Message,
  MessageTarget,
  Proposal,
  Question,
  ReviewDecision,
  Room,
  SymbolKind,
  Hash,
  Task,
  TaskChange,
  TaskChangeRequest,
  TaskStatus,
  WorkingSet,
} from './entities.js';
import { PactoEvent } from './events.js';
import { Id, LIMITS, RepoPath, ShortName, Text, Title } from './primitives.js';

/**
 * REST API. Every route lives under `/api`, takes and returns JSON, and
 * (except room creation and joining) needs `Authorization: Bearer <token>`.
 * Tokens are scoped to one room, so no route carries a room id.
 *
 * Token kinds:
 *  - member token (`pm_...`): a human. Can do everything, including approvals.
 *  - agent token (`pa_...`): one agent session acting for its member. Cannot
 *    approve proposals, answer questions or decide change requests.
 */
export const TOKEN_PREFIX = { member: 'pm_', agent: 'pa_' } as const;

export const ErrorCode = z.enum([
  'bad_request',
  'unauthorized',
  'forbidden',
  'human_required',
  'not_found',
  'conflict',
  'version_mismatch',
  'rate_limited',
  'internal',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ApiError = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    /** Optional machine-readable hints, e.g. the id of a change request. */
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;

// --- rooms & identity -------------------------------------------------------

export const CreateRoomRequest = z.object({
  name: ShortName,
  repo: z.string().max(300).nullable().optional(),
  ownerName: ShortName,
});
export const CreateRoomResponse = z.object({
  room: Room,
  member: Member,
  memberToken: z.string(),
  inviteCode: z.string(),
});

export const JoinRoomRequest = z.object({
  inviteCode: z.string().min(6).max(64),
  name: ShortName,
});
export const JoinRoomResponse = z.object({
  room: Room,
  member: Member,
  memberToken: z.string(),
});

export const InviteResponse = z.object({ inviteCode: z.string() });

export const MeResponse = z.object({
  room: Room,
  member: Member,
  agent: Agent.nullable(),
});

// --- agents -----------------------------------------------------------------

export const RegisterAgentRequest = z.object({
  label: ShortName,
  tool: AgentTool,
  sessionId: z.string().max(200).nullable().optional(),
});
export const RegisterAgentResponse = z.object({ agent: Agent, agentToken: z.string() });

export const UpdateAgentRequest = z
  .object({
    status: AgentStatus.optional(),
    currentTaskId: Id.nullable().optional(),
    label: ShortName.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'empty update');

export const ReportEditRequest = z.object({ path: RepoPath, tool: z.string().min(1).max(100) });
export const ReportProgressRequest = z.object({
  taskId: Id.nullable().optional(),
  summary: z.string().min(1).max(LIMITS.textLength),
});

// --- tasks ------------------------------------------------------------------

export const CreateTaskRequest = z.object({
  title: Title,
  description: Text.optional(),
  dependsOn: z.array(Id).max(LIMITS.dependsOn).optional(),
  /** Assign to the caller (its agent, or the member itself). */
  assignToSelf: z.boolean().optional(),
});

export const UpdateTaskRequest = z
  .object({
    title: Title.optional(),
    description: Text.optional(),
    status: TaskStatus.optional(),
    dependsOn: z.array(Id).max(LIMITS.dependsOn).optional(),
    assigneeAgentId: Id.nullable().optional(),
    assigneeMemberId: Id.nullable().optional(),
    /** If set, the update fails with `version_mismatch` when stale. */
    expectedVersion: z.number().int().positive().optional(),
  })
  .refine((v) => Object.keys(v).filter((k) => k !== 'expectedVersion').length > 0, 'empty update');

export const TaskResponse = z.object({ task: Task });

export const HandoffRequest = z
  .object({
    toAgentId: Id.nullable().optional(),
    toMemberId: Id.nullable().optional(),
    context: z.string().min(1).max(LIMITS.textLength),
  })
  .refine((v) => !(v.toAgentId && v.toMemberId), 'choose an agent or a member, not both');
export const HandoffResponse = z.object({ handoff: Handoff, task: Task });

export const AskQuestionRequest = z.object({
  taskId: Id.nullable().optional(),
  toMemberId: Id,
  body: z.string().min(1).max(LIMITS.textLength),
});
export const AnswerQuestionRequest = z.object({ answer: z.string().min(1).max(LIMITS.textLength) });
export const QuestionResponse = z.object({ question: Question });

export const RequestTaskChangeRequest = z.object({
  taskId: Id,
  change: TaskChange,
  reason: z.string().min(1).max(LIMITS.textLength),
});
export const DecideTaskChangeRequest = z.object({ decision: z.enum(['approve', 'reject']) });
export const TaskChangeRequestResponse = z.object({
  request: TaskChangeRequest,
  task: Task.nullable(),
});

// --- claims -----------------------------------------------------------------

export const CreateClaimRequest = z.object({
  kind: ClaimKind,
  pattern: z.string().min(1).max(500),
  fileGlob: z.string().min(1).max(500).nullable().optional(),
  taskId: Id.nullable().optional(),
  reason: Text.nullable().optional(),
  /** Minutes until the claim expires on its own. Default: no expiry. */
  ttlMinutes: z
    .number()
    .int()
    .positive()
    .max(60 * 24 * 14)
    .optional(),
});
export const ClaimResponse = z.object({
  claim: Claim,
  /** Active claims of other members that overlap the new one. */
  overlaps: z.array(Claim),
});

// --- messages ---------------------------------------------------------------

export const SendMessageRequest = z.object({
  to: MessageTarget,
  body: z.string().min(1).max(LIMITS.textLength),
  threadId: Id.nullable().optional(),
});
export const MessageResponse = z.object({ message: Message });

export const InboxResponse = z.object({
  messages: z.array(Message),
  /** Pass as `after` next time to get only newer messages. */
  cursor: z.number().int().nonnegative(),
});

// --- contracts & proposals --------------------------------------------------

export const CreateContractRequest = z.object({
  name: ContractName,
  kind: ContractKind,
  description: Text.optional(),
  content: z.string().min(1).max(LIMITS.contractContentLength),
  consumers: z.array(ContractConsumer).max(LIMITS.consumers).optional(),
  bindings: ContractBindings.optional(),
});
export const ContractResponse = z.object({ contract: Contract });
export const ContractDetailResponse = z.object({
  contract: Contract,
  versions: z.array(ContractVersion),
  proposals: z.array(Proposal),
});

export const ProposeChangeRequest = z.object({
  baseVersion: z.number().int().positive(),
  content: z.string().min(1).max(LIMITS.contractContentLength),
  bindings: ContractBindings.optional(),
  summary: z.string().min(1).max(LIMITS.textLength),
});
export const ReviewProposalRequest = z.object({
  decision: ReviewDecision,
  comment: Text.nullable().optional(),
});
export const ProposalResponse = z.object({
  proposal: Proposal,
  contract: Contract,
});

export const UpdateConsumersRequest = z.object({
  consumers: z.array(ContractConsumer).max(LIMITS.consumers),
});

// --- radar ------------------------------------------------------------------

/** Sent by the daemon: a full snapshot of the working copy's changes. */
export const RadarReport = z.object({
  clientId: z.string().min(8).max(64),
  agentId: Id.nullable().optional(),
  branch: z.string().max(300).nullable().optional(),
  baseCommit: z.string().max(64).nullable().optional(),
  files: z.array(FileChange).max(LIMITS.filesPerReport),
  generatedAt: z.number().int().nonnegative(),
});
export type RadarReport = z.infer<typeof RadarReport>;

export const RadarReportResponse = z.object({
  workingSet: WorkingSet,
  /** Open alerts that involve the reporting member. */
  alerts: z.array(Alert),
});

/** A symbol as it would look after a pending edit (computed locally). */
export const ProspectiveSymbol = z.object({
  name: z.string().min(1).max(300),
  kind: SymbolKind,
  exported: z.boolean(),
  signatureHash: Hash,
  /** Signature hash before the edit, or null if the symbol is new. */
  previousSignatureHash: Hash.nullable(),
});
export type ProspectiveSymbol = z.infer<typeof ProspectiveSymbol>;

/** PreToolUse: may this edit go ahead? Only path and symbol hashes are sent. */
export const CheckEditRequest = z.object({
  path: RepoPath,
  /** Symbols whose declaration the edit touches (added, changed or removed). */
  symbols: z.array(ProspectiveSymbol).max(LIMITS.symbolsPerFile),
  removedSymbols: z.array(z.string().min(1).max(300)).max(LIMITS.symbolsPerFile).optional(),
});
export type CheckEditRequest = z.infer<typeof CheckEditRequest>;

export const EditVerdictReason = z.object({
  kind: z.enum(['claim', 'contract', 'collision']),
  severity: z.enum(['info', 'warning', 'critical']),
  message: z.string(),
  claimId: Id.nullable(),
  contractId: Id.nullable(),
  symbols: z.array(z.string()),
});
export type EditVerdictReason = z.infer<typeof EditVerdictReason>;

export const CheckEditResponse = z.object({
  /** `deny` only for contract violations; foreign claims produce `warn`. */
  decision: z.enum(['allow', 'warn', 'deny']),
  reasons: z.array(EditVerdictReason),
});
export type CheckEditResponse = z.infer<typeof CheckEditResponse>;

export const ResolveAlertRequest = z.object({ note: Text.optional() });
export const AlertResponse = z.object({ alert: Alert });

// --- snapshot & events ------------------------------------------------------

export const RoomSnapshot = z.object({
  room: Room,
  members: z.array(Member),
  agents: z.array(Agent),
  tasks: z.array(Task),
  handoffs: z.array(Handoff),
  questions: z.array(Question),
  taskChangeRequests: z.array(TaskChangeRequest),
  claims: z.array(Claim),
  contracts: z.array(Contract),
  proposals: z.array(Proposal),
  alerts: z.array(Alert),
  workingSets: z.array(WorkingSet),
  /** Recent messages visible to the caller, oldest first. */
  messages: z.array(Message),
  /** The snapshot reflects every event up to and including this seq. */
  headSeq: z.number().int().nonnegative(),
});
export type RoomSnapshot = z.infer<typeof RoomSnapshot>;

export const EventsQuery = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().positive().max(LIMITS.eventPage).default(200),
});
export const EventsResponse = z.object({
  events: z.array(PactoEvent),
  headSeq: z.number().int().nonnegative(),
});

export const HealthResponse = z.object({
  ok: z.literal(true),
  version: z.string(),
  protocol: z.string(),
});
