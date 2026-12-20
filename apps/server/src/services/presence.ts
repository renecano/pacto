import { and, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm';
import type { Agent, AgentStatus } from '@pacto/protocol';
import type { Core } from '../core.js';
import { toAgent, toClaim } from '../db/mappers.js';
import { agents, claims } from '../db/schema.js';
import { ACTIVE_MS, IDLE_MS } from './agents.js';

export function statusFor(lastSeenAt: number, now: number): AgentStatus {
  const age = now - lastSeenAt;
  if (age < ACTIVE_MS) return 'active';
  if (age < IDLE_MS) return 'idle';
  return 'offline';
}

/**
 * Periodic housekeeping: agents fade to idle/offline when silent, and expired
 * claims are released, each with an event so every client sees it.
 */
export async function sweep(core: Core): Promise<{ agents: number; claims: number }> {
  const now = core.clock();
  const stale = (
    await core.db
      .select()
      .from(agents)
      .where(
        and(inArray(agents.status, ['active', 'idle']), lt(agents.lastSeenAt, now - ACTIVE_MS)),
      )
  ).map(toAgent);
  const expired = (
    await core.db
      .select()
      .from(claims)
      .where(
        and(isNull(claims.releasedAt), isNotNull(claims.expiresAt), lt(claims.expiresAt, now + 1)),
      )
  ).map(toClaim);

  const byRoom = new Map<string, { agents: Agent[]; claims: typeof expired }>();
  for (const a of stale) {
    const e = byRoom.get(a.roomId) ?? { agents: [], claims: [] };
    e.agents.push(a);
    byRoom.set(a.roomId, e);
  }
  for (const c of expired) {
    const e = byRoom.get(c.roomId) ?? { agents: [], claims: [] };
    e.claims.push(c);
    byRoom.set(c.roomId, e);
  }

  let agentChanges = 0;
  let claimChanges = 0;
  for (const [roomId, work] of byRoom) {
    await core.write(roomId, { kind: 'system' }, async (w) => {
      for (const a of work.agents) {
        // Re-read: the agent may have come back while we were sweeping.
        const [row] = await w.tx.select().from(agents).where(eq(agents.id, a.id));
        if (!row) continue;
        const current = toAgent(row);
        const status = statusFor(current.lastSeenAt, w.now);
        if (status === current.status) continue;
        await w.tx.update(agents).set({ status }).where(eq(agents.id, a.id));
        await w.emit('agent.updated', { agent: { ...current, status } });
        agentChanges++;
      }
      for (const c of work.claims) {
        const [row] = await w.tx.select().from(claims).where(eq(claims.id, c.id));
        if (!row || row.releasedAt !== null) continue;
        const releasedAt = c.expiresAt ?? w.now;
        await w.tx.update(claims).set({ releasedAt }).where(eq(claims.id, c.id));
        await w.emit('claim.released', { claim: { ...toClaim(row), releasedAt } });
        claimChanges++;
      }
    });
  }
  return { agents: agentChanges, claims: claimChanges };
}
