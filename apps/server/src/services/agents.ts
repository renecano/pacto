import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  Agent,
  RegisterAgentRequest,
  ReportEditRequest,
  ReportProgressRequest,
  UpdateAgentRequest,
} from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import { toAgent } from '../db/mappers.js';
import { agents } from '../db/schema.js';
import { forbidden, humanRequired } from '../errors.js';
import { hashToken, newId, newToken } from '../ids.js';
import { getAgent, getTask } from './lookup.js';

/** Agents seen within this window are `active`; within IDLE_MS `idle`; else `offline`. */
export const ACTIVE_MS = 5 * 60_000;
export const IDLE_MS = 30 * 60_000;
/** lastSeenAt is refreshed at most this often, to keep writes cheap. */
export const TOUCH_INTERVAL_MS = 15_000;

export async function registerAgent(
  core: Core,
  auth: AuthCtx,
  input: z.output<typeof RegisterAgentRequest>,
) {
  if (auth.agent) throw humanRequired('agents cannot register other agents');
  const agentToken = newToken('agent');
  return core.write(auth.room.id, auth.actor, async (w) => {
    const agent: Agent = {
      id: newId('agent'),
      roomId: auth.room.id,
      memberId: auth.member.id,
      label: input.label,
      tool: input.tool,
      sessionId: input.sessionId ?? null,
      status: 'active',
      currentTaskId: null,
      lastSeenAt: w.now,
      createdAt: w.now,
    };
    await w.tx.insert(agents).values({ ...agent, tokenHash: hashToken(agentToken) });
    await w.emit('agent.registered', { agent });
    return { agent, agentToken };
  });
}

/** An agent may act on itself; a member on any of its own agents. */
function assertControls(auth: AuthCtx, agent: Agent) {
  if (auth.agent) {
    if (auth.agent.id !== agent.id) throw forbidden('an agent can only update itself');
  } else if (agent.memberId !== auth.member.id) {
    throw forbidden('you can only update your own agents');
  }
}

export async function updateAgent(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof UpdateAgentRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const agent = await getAgent(w.tx, auth.room.id, id);
    assertControls(auth, agent);
    if (input.currentTaskId) await getTask(w.tx, auth.room.id, input.currentTaskId);
    const next: Agent = {
      ...agent,
      ...(input.status !== undefined && { status: input.status }),
      ...(input.currentTaskId !== undefined && { currentTaskId: input.currentTaskId }),
      ...(input.label !== undefined && { label: input.label }),
      lastSeenAt: w.now,
    };
    await w.tx
      .update(agents)
      .set({
        status: next.status,
        currentTaskId: next.currentTaskId,
        label: next.label,
        lastSeenAt: next.lastSeenAt,
      })
      .where(eq(agents.id, id));
    await w.emit('agent.updated', { agent: next });
    return { agent: next };
  });
}

export async function reportEdit(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof ReportEditRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const agent = await getAgent(w.tx, auth.room.id, id);
    assertControls(auth, agent);
    await w.emit('agent.edit', { agentId: id, path: input.path, tool: input.tool });
    return { ok: true as const };
  });
}

export async function reportProgress(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof ReportProgressRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const agent = await getAgent(w.tx, auth.room.id, id);
    assertControls(auth, agent);
    const taskId = input.taskId ?? agent.currentTaskId;
    if (taskId) await getTask(w.tx, auth.room.id, taskId);
    await w.emit('agent.progress', { agentId: id, taskId: taskId ?? null, summary: input.summary });
    return { ok: true as const };
  });
}

/**
 * Record that an agent is alive. Cheap when nothing changes; emits
 * `agent.updated` only when the agent comes back from idle/offline.
 */
export async function touchAgent(core: Core, agent: Agent): Promise<void> {
  const now = core.clock();
  if (agent.status === 'active' && now - agent.lastSeenAt < TOUCH_INTERVAL_MS) return;
  await core.write(agent.roomId, { kind: 'system' }, async (w) => {
    const [row] = await w.tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, agent.id), eq(agents.roomId, agent.roomId)));
    if (!row) return;
    const current = toAgent(row);
    await w.tx
      .update(agents)
      .set({ lastSeenAt: w.now, status: 'active' })
      .where(eq(agents.id, agent.id));
    if (current.status !== 'active') {
      await w.emit('agent.updated', { agent: { ...current, status: 'active', lastSeenAt: w.now } });
    }
  });
}
