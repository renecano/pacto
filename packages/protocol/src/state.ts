import type { RoomSnapshot } from './api.js';
import type { PactoEvent } from './events.js';

/** How many messages a snapshot keeps in memory. */
export const SNAPSHOT_MESSAGE_LIMIT = 500;

export type ApplyResult =
  | { status: 'applied'; state: RoomSnapshot }
  /** Event already reflected in the snapshot (replay overlap). */
  | { status: 'duplicate'; state: RoomSnapshot }
  /** Events are missing between headSeq and this one: refetch the snapshot. */
  | { status: 'gap'; state: RoomSnapshot };

function upsert<T extends { id: string }>(list: readonly T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

/**
 * Pure reducer: the state after `event`. Clients keep a snapshot from
 * `GET /api/state` and fold live WebSocket events into it with this function,
 * so every client derives state the same way.
 */
export function applyEvent(state: RoomSnapshot, event: PactoEvent): ApplyResult {
  if (event.seq <= state.headSeq) return { status: 'duplicate', state };
  if (event.seq !== state.headSeq + 1) return { status: 'gap', state };
  const s: RoomSnapshot = { ...state, headSeq: event.seq };
  switch (event.type) {
    case 'room.created':
      s.room = event.data.room;
      break;
    case 'member.joined':
      s.members = upsert(s.members, event.data.member);
      break;
    case 'agent.registered':
    case 'agent.updated':
      s.agents = upsert(s.agents, event.data.agent);
      break;
    case 'agent.edit':
    case 'agent.progress':
      break;
    case 'task.created':
    case 'task.updated':
      s.tasks = upsert(s.tasks, event.data.task);
      break;
    case 'task.handoff':
    case 'handoff.accepted':
      s.tasks = upsert(s.tasks, event.data.task);
      s.handoffs = upsert(s.handoffs, event.data.handoff);
      break;
    case 'question.asked':
    case 'question.answered':
      s.questions = upsert(s.questions, event.data.question);
      break;
    case 'claim.created':
      s.claims = upsert(s.claims, event.data.claim);
      break;
    case 'claim.released':
      s.claims = s.claims.filter((c) => c.id !== event.data.claim.id);
      break;
    case 'contract.created':
    case 'contract.versioned':
      s.contracts = upsert(s.contracts, event.data.contract);
      break;
    case 'proposal.created':
    case 'proposal.reviewed':
    case 'proposal.resolved':
      s.proposals = upsert(s.proposals, event.data.proposal);
      break;
    case 'message.sent':
      s.messages = [...s.messages, event.data.message].slice(-SNAPSHOT_MESSAGE_LIMIT);
      break;
    case 'task_change.requested':
      s.taskChangeRequests = upsert(s.taskChangeRequests, event.data.request);
      break;
    case 'task_change.resolved':
      s.taskChangeRequests = upsert(s.taskChangeRequests, event.data.request);
      if (event.data.task) s.tasks = upsert(s.tasks, event.data.task);
      break;
    case 'radar.updated': {
      const ws = event.data.workingSet;
      const rest = s.workingSets.filter((w) => w.clientId !== ws.clientId);
      s.workingSets = ws.files.length > 0 ? [...rest, ws] : rest;
      break;
    }
    case 'alert.raised':
      s.alerts = upsert(s.alerts, event.data.alert);
      break;
    case 'alert.resolved':
      s.alerts = s.alerts.filter((a) => a.id !== event.data.alert.id);
      break;
    default: {
      const never: never = event;
      throw new Error(`unhandled event ${(never as PactoEvent).type}`);
    }
  }
  return { status: 'applied', state: s };
}
