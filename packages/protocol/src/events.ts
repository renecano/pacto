import { z } from 'zod';
import {
  Agent,
  Alert,
  Claim,
  Contract,
  Handoff,
  Member,
  Message,
  Proposal,
  ProposalReview,
  Question,
  Room,
  Task,
  TaskChangeRequest,
  WorkingSet,
} from './entities.js';
import { ActorRef, Id, RepoPath, Text, Timestamp } from './primitives.js';

/**
 * Every state change in a room appends exactly one event to an immutable,
 * gap-free log (`seq` starts at 1 per room). Clients rebuild or catch up
 * their state by replaying events after the last `seq` they saw.
 */
function event<T extends string, D extends z.ZodType>(type: T, data: D) {
  return z.object({
    seq: z.number().int().positive(),
    id: Id,
    roomId: Id,
    type: z.literal(type),
    actor: ActorRef,
    at: Timestamp,
    data,
  });
}

export const RoomCreatedEvent = event('room.created', z.object({ room: Room }));
export const MemberJoinedEvent = event('member.joined', z.object({ member: Member }));
export const AgentRegisteredEvent = event('agent.registered', z.object({ agent: Agent }));
export const AgentUpdatedEvent = event('agent.updated', z.object({ agent: Agent }));
/** PostToolUse: an agent edited a file. Only the path leaves the laptop. */
export const AgentEditEvent = event(
  'agent.edit',
  z.object({ agentId: Id, path: RepoPath, tool: z.string().max(100) }),
);
/** Stop: an agent finished a turn and summarized its progress. */
export const AgentProgressEvent = event(
  'agent.progress',
  z.object({ agentId: Id, taskId: Id.nullable(), summary: Text }),
);
export const TaskCreatedEvent = event('task.created', z.object({ task: Task }));
export const TaskUpdatedEvent = event(
  'task.updated',
  z.object({ task: Task, changed: z.array(z.string()) }),
);
export const TaskHandoffEvent = event('task.handoff', z.object({ handoff: Handoff, task: Task }));
export const HandoffAcceptedEvent = event(
  'handoff.accepted',
  z.object({ handoff: Handoff, task: Task }),
);
export const QuestionAskedEvent = event('question.asked', z.object({ question: Question }));
export const QuestionAnsweredEvent = event('question.answered', z.object({ question: Question }));
export const ClaimCreatedEvent = event('claim.created', z.object({ claim: Claim }));
export const ClaimReleasedEvent = event('claim.released', z.object({ claim: Claim }));
export const ContractCreatedEvent = event('contract.created', z.object({ contract: Contract }));
export const ContractVersionedEvent = event(
  'contract.versioned',
  z.object({
    contract: Contract,
    previousVersion: z.number().int().positive(),
    proposalId: Id.nullable(),
  }),
);
export const ProposalCreatedEvent = event('proposal.created', z.object({ proposal: Proposal }));
export const ProposalReviewedEvent = event(
  'proposal.reviewed',
  z.object({ proposal: Proposal, review: ProposalReview }),
);
export const ProposalResolvedEvent = event('proposal.resolved', z.object({ proposal: Proposal }));
export const MessageSentEvent = event('message.sent', z.object({ message: Message }));
export const TaskChangeRequestedEvent = event(
  'task_change.requested',
  z.object({ request: TaskChangeRequest }),
);
export const TaskChangeResolvedEvent = event(
  'task_change.resolved',
  z.object({ request: TaskChangeRequest, task: Task.nullable() }),
);
export const RadarUpdatedEvent = event('radar.updated', z.object({ workingSet: WorkingSet }));
export const AlertRaisedEvent = event('alert.raised', z.object({ alert: Alert }));
export const AlertResolvedEvent = event('alert.resolved', z.object({ alert: Alert }));

export const PactoEvent = z.discriminatedUnion('type', [
  RoomCreatedEvent,
  MemberJoinedEvent,
  AgentRegisteredEvent,
  AgentUpdatedEvent,
  AgentEditEvent,
  AgentProgressEvent,
  TaskCreatedEvent,
  TaskUpdatedEvent,
  TaskHandoffEvent,
  HandoffAcceptedEvent,
  QuestionAskedEvent,
  QuestionAnsweredEvent,
  ClaimCreatedEvent,
  ClaimReleasedEvent,
  ContractCreatedEvent,
  ContractVersionedEvent,
  ProposalCreatedEvent,
  ProposalReviewedEvent,
  ProposalResolvedEvent,
  MessageSentEvent,
  TaskChangeRequestedEvent,
  TaskChangeResolvedEvent,
  RadarUpdatedEvent,
  AlertRaisedEvent,
  AlertResolvedEvent,
]);
export type PactoEvent = z.infer<typeof PactoEvent>;
export type PactoEventType = PactoEvent['type'];
export type EventOf<T extends PactoEventType> = Extract<PactoEvent, { type: T }>;
export type EventData<T extends PactoEventType> = EventOf<T>['data'];

export const EVENT_TYPES = PactoEvent.options.map((o) => o.shape.type.value) as PactoEventType[];
