import { z } from 'zod';
import * as api from './api.js';
import { Agent } from './entities.js';

/**
 * Single source of truth for the REST surface. The server mounts exactly these
 * routes, and `PactoClient` is generated from the same table, so the two can
 * not drift apart.
 *
 * `auth`:
 *  - `none`: no token.
 *  - `any`: member or agent token.
 *  - `member`: member token only (human-in-the-loop actions).
 */
export type RouteAuth = 'none' | 'any' | 'member';

export interface RouteDef<
  M extends 'GET' | 'POST' | 'PATCH' | 'PUT' = 'GET' | 'POST' | 'PATCH' | 'PUT',
  B extends z.ZodType | null = z.ZodType | null,
  Q extends z.ZodType | null = z.ZodType | null,
  R extends z.ZodType = z.ZodType,
  P extends string = string,
> {
  method: M;
  /** Path with `:param` placeholders, relative to the server origin. */
  path: P;
  auth: RouteAuth;
  body: B;
  query: Q;
  response: R;
}

function route<
  M extends 'GET' | 'POST' | 'PATCH' | 'PUT',
  B extends z.ZodType | null,
  Q extends z.ZodType | null,
  R extends z.ZodType,
  const P extends string,
>(def: RouteDef<M, B, Q, R, P>): RouteDef<M, B, Q, R, P> {
  return def;
}

const InboxQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0) });

export const routes = {
  health: route({
    method: 'GET',
    path: '/api/health',
    auth: 'none',
    body: null,
    query: null,
    response: api.HealthResponse,
  }),
  createRoom: route({
    method: 'POST',
    path: '/api/rooms',
    auth: 'none',
    body: api.CreateRoomRequest,
    query: null,
    response: api.CreateRoomResponse,
  }),
  joinRoom: route({
    method: 'POST',
    path: '/api/rooms/join',
    auth: 'none',
    body: api.JoinRoomRequest,
    query: null,
    response: api.JoinRoomResponse,
  }),
  getInvite: route({
    method: 'GET',
    path: '/api/invite',
    auth: 'member',
    body: null,
    query: null,
    response: api.InviteResponse,
  }),
  me: route({
    method: 'GET',
    path: '/api/me',
    auth: 'any',
    body: null,
    query: null,
    response: api.MeResponse,
  }),
  state: route({
    method: 'GET',
    path: '/api/state',
    auth: 'any',
    body: null,
    query: null,
    response: api.RoomSnapshot,
  }),
  events: route({
    method: 'GET',
    path: '/api/events',
    auth: 'any',
    body: null,
    query: api.EventsQuery,
    response: api.EventsResponse,
  }),
  registerAgent: route({
    method: 'POST',
    path: '/api/agents',
    auth: 'member',
    body: api.RegisterAgentRequest,
    query: null,
    response: api.RegisterAgentResponse,
  }),
  updateAgent: route({
    method: 'PATCH',
    path: '/api/agents/:id',
    auth: 'any',
    body: api.UpdateAgentRequest,
    query: null,
    response: z.object({ agent: Agent }),
  }),
  reportEdit: route({
    method: 'POST',
    path: '/api/agents/:id/edits',
    auth: 'any',
    body: api.ReportEditRequest,
    query: null,
    response: z.object({ ok: z.literal(true) }),
  }),
  reportProgress: route({
    method: 'POST',
    path: '/api/agents/:id/progress',
    auth: 'any',
    body: api.ReportProgressRequest,
    query: null,
    response: z.object({ ok: z.literal(true) }),
  }),
  createTask: route({
    method: 'POST',
    path: '/api/tasks',
    auth: 'any',
    body: api.CreateTaskRequest,
    query: null,
    response: api.TaskResponse,
  }),
  updateTask: route({
    method: 'PATCH',
    path: '/api/tasks/:id',
    auth: 'any',
    body: api.UpdateTaskRequest,
    query: null,
    response: api.TaskResponse,
  }),
  claimTask: route({
    method: 'POST',
    path: '/api/tasks/:id/claim',
    auth: 'any',
    body: null,
    query: null,
    response: api.TaskResponse,
  }),
  handoffTask: route({
    method: 'POST',
    path: '/api/tasks/:id/handoff',
    auth: 'any',
    body: api.HandoffRequest,
    query: null,
    response: api.HandoffResponse,
  }),
  acceptHandoff: route({
    method: 'POST',
    path: '/api/handoffs/:id/accept',
    auth: 'any',
    body: null,
    query: null,
    response: api.HandoffResponse,
  }),
  askQuestion: route({
    method: 'POST',
    path: '/api/questions',
    auth: 'any',
    body: api.AskQuestionRequest,
    query: null,
    response: api.QuestionResponse,
  }),
  answerQuestion: route({
    method: 'POST',
    path: '/api/questions/:id/answer',
    auth: 'member',
    body: api.AnswerQuestionRequest,
    query: null,
    response: api.QuestionResponse,
  }),
  requestTaskChange: route({
    method: 'POST',
    path: '/api/task-changes',
    auth: 'any',
    body: api.RequestTaskChangeRequest,
    query: null,
    response: api.TaskChangeRequestResponse,
  }),
  decideTaskChange: route({
    method: 'POST',
    path: '/api/task-changes/:id/decide',
    auth: 'member',
    body: api.DecideTaskChangeRequest,
    query: null,
    response: api.TaskChangeRequestResponse,
  }),
  createClaim: route({
    method: 'POST',
    path: '/api/claims',
    auth: 'any',
    body: api.CreateClaimRequest,
    query: null,
    response: api.ClaimResponse,
  }),
  releaseClaim: route({
    method: 'POST',
    path: '/api/claims/:id/release',
    auth: 'any',
    body: null,
    query: null,
    response: api.ClaimResponse.pick({ claim: true }),
  }),
  sendMessage: route({
    method: 'POST',
    path: '/api/messages',
    auth: 'any',
    body: api.SendMessageRequest,
    query: null,
    response: api.MessageResponse,
  }),
  inbox: route({
    method: 'GET',
    path: '/api/inbox',
    auth: 'any',
    body: null,
    query: InboxQuery,
    response: api.InboxResponse,
  }),
  createContract: route({
    method: 'POST',
    path: '/api/contracts',
    auth: 'any',
    body: api.CreateContractRequest,
    query: null,
    response: api.ContractResponse,
  }),
  getContract: route({
    method: 'GET',
    path: '/api/contracts/:id',
    auth: 'any',
    body: null,
    query: null,
    response: api.ContractDetailResponse,
  }),
  updateConsumers: route({
    method: 'PUT',
    path: '/api/contracts/:id/consumers',
    auth: 'member',
    body: api.UpdateConsumersRequest,
    query: null,
    response: api.ContractResponse,
  }),
  proposeChange: route({
    method: 'POST',
    path: '/api/contracts/:id/proposals',
    auth: 'any',
    body: api.ProposeChangeRequest,
    query: null,
    response: api.ProposalResponse,
  }),
  reviewProposal: route({
    method: 'POST',
    path: '/api/proposals/:id/review',
    auth: 'member',
    body: api.ReviewProposalRequest,
    query: null,
    response: api.ProposalResponse,
  }),
  withdrawProposal: route({
    method: 'POST',
    path: '/api/proposals/:id/withdraw',
    auth: 'any',
    body: null,
    query: null,
    response: api.ProposalResponse,
  }),
  radarReport: route({
    method: 'POST',
    path: '/api/radar/report',
    auth: 'any',
    body: api.RadarReport,
    query: null,
    response: api.RadarReportResponse,
  }),
  checkEdit: route({
    method: 'POST',
    path: '/api/radar/check-edit',
    auth: 'any',
    body: api.CheckEditRequest,
    query: null,
    response: api.CheckEditResponse,
  }),
  resolveAlert: route({
    method: 'POST',
    path: '/api/alerts/:id/resolve',
    auth: 'member',
    body: api.ResolveAlertRequest,
    query: null,
    response: api.AlertResponse,
  }),
} as const;

export type Routes = typeof routes;
export type RouteName = keyof Routes;

/** Fill `:param` placeholders. Throws if one is missing. */
export function buildPath(path: string, params: Record<string, string> = {}): string {
  return path.replace(/:([a-zA-Z]+)/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`missing path param "${key}" for ${path}`);
    return encodeURIComponent(value);
  });
}
