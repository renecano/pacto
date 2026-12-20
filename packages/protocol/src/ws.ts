import { z } from 'zod';
import { RadarReport } from './api.js';
import { Agent, Alert, Member, Room } from './entities.js';
import { PactoEvent } from './events.js';
import { Id } from './primitives.js';

/**
 * WebSocket at `/ws`. The first client frame must be `auth`; the server then
 * replays every event after `lastSeq` (in order, without gaps) and streams new
 * ones live. A client that reconnects with its last seen seq never misses an
 * event. Heartbeat: clients send `ping` at least every 30 s; the server drops
 * connections silent for 90 s.
 */
export const WS_PATH = '/ws';
export const WS_HEARTBEAT_MS = 30_000;
export const WS_IDLE_TIMEOUT_MS = 90_000;
/** Close codes (4000-4999 are reserved for applications). */
export const WS_CLOSE = {
  unauthorized: 4001,
  badMessage: 4002,
  replaced: 4003,
  idle: 4008,
} as const;

export const ClientAuthFrame = z.object({
  type: z.literal('auth'),
  token: z.string().min(10).max(200),
  /** Last event seq the client has applied; 0 to receive the full log. */
  lastSeq: z.number().int().nonnegative().optional(),
  /** If false, no history is replayed and only live events are sent. */
  replay: z.boolean().optional(),
});

export const ClientPingFrame = z.object({ type: z.literal('ping'), t: z.number() });

export const ClientRadarFrame = z.object({
  type: z.literal('radar.report'),
  /** Echoed back in the `radar.ack` frame. */
  ref: z.string().max(64),
  report: RadarReport,
});

export const ClientHeartbeatFrame = z.object({
  type: z.literal('agent.heartbeat'),
  agentId: Id,
});

export const ClientFrame = z.discriminatedUnion('type', [
  ClientAuthFrame,
  ClientPingFrame,
  ClientRadarFrame,
  ClientHeartbeatFrame,
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

export const ServerReadyFrame = z.object({
  type: z.literal('ready'),
  room: Room,
  member: Member,
  agent: Agent.nullable(),
  /** Seq of the newest event at the time of authentication. */
  headSeq: z.number().int().nonnegative(),
});

export const ServerEventFrame = z.object({ type: z.literal('event'), event: PactoEvent });

export const ServerPongFrame = z.object({ type: z.literal('pong'), t: z.number() });

export const ServerRadarAckFrame = z.object({
  type: z.literal('radar.ack'),
  ref: z.string().max(64),
  alerts: z.array(Alert),
});

export const ServerErrorFrame = z.object({
  type: z.literal('error'),
  code: z.string(),
  message: z.string(),
  ref: z.string().optional(),
});

export const ServerFrame = z.discriminatedUnion('type', [
  ServerReadyFrame,
  ServerEventFrame,
  ServerPongFrame,
  ServerRadarAckFrame,
  ServerErrorFrame,
]);
export type ServerFrame = z.infer<typeof ServerFrame>;
