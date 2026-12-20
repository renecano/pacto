import { and, asc, desc, eq, gt, max } from 'drizzle-orm';
import type { RoomSnapshot } from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import * as m from '../db/mappers.js';
import * as s from '../db/schema.js';
import { activeClaims } from './claims.js';
import { SNAPSHOT_MESSAGE_LIMIT } from '@pacto/protocol';

/** Full room state plus the seq it reflects, read under the write lock. */
export async function snapshot(core: Core, auth: AuthCtx): Promise<RoomSnapshot> {
  const roomId = auth.room.id;
  return core.read(async (db) => {
    const now = core.clock();
    const [head] = await db
      .select({ m: max(s.events.seq) })
      .from(s.events)
      .where(eq(s.events.roomId, roomId));
    const [room] = await db.select().from(s.rooms).where(eq(s.rooms.id, roomId));
    const recent = await db
      .select()
      .from(s.messages)
      .where(eq(s.messages.roomId, roomId))
      .orderBy(desc(s.messages.seq))
      .limit(SNAPSHOT_MESSAGE_LIMIT);
    return {
      room: m.toRoom(room!),
      members: (await db.select().from(s.members).where(eq(s.members.roomId, roomId))).map(
        m.toMember,
      ),
      agents: (await db.select().from(s.agents).where(eq(s.agents.roomId, roomId))).map(m.toAgent),
      tasks: (
        await db
          .select()
          .from(s.tasks)
          .where(eq(s.tasks.roomId, roomId))
          .orderBy(asc(s.tasks.createdAt))
      ).map(m.toTask),
      handoffs: (await db.select().from(s.handoffs).where(eq(s.handoffs.roomId, roomId))).map(
        m.toHandoff,
      ),
      questions: (await db.select().from(s.questions).where(eq(s.questions.roomId, roomId))).map(
        m.toQuestion,
      ),
      taskChangeRequests: (
        await db.select().from(s.taskChangeRequests).where(eq(s.taskChangeRequests.roomId, roomId))
      ).map(m.toTaskChangeRequest),
      claims: await activeClaims(db, roomId, now),
      contracts: (await db.select().from(s.contracts).where(eq(s.contracts.roomId, roomId))).map(
        m.toContract,
      ),
      proposals: (await db.select().from(s.proposals).where(eq(s.proposals.roomId, roomId))).map(
        m.toProposal,
      ),
      alerts: (
        await db
          .select()
          .from(s.alerts)
          .where(and(eq(s.alerts.roomId, roomId), eq(s.alerts.status, 'open')))
      ).map(m.toAlert),
      workingSets: (await db.select().from(s.workingSets).where(eq(s.workingSets.roomId, roomId)))
        .map(m.toWorkingSet)
        .filter((w) => w.files.length > 0),
      messages: recent.reverse().map(m.toMessage),
      headSeq: head?.m ?? 0,
    };
  });
}

export async function headSeq(core: Core, roomId: string): Promise<number> {
  const [head] = await core.db
    .select({ m: max(s.events.seq) })
    .from(s.events)
    .where(eq(s.events.roomId, roomId));
  return head?.m ?? 0;
}

export async function eventsAfter(core: Core, roomId: string, after: number, limit: number) {
  const rows = await core.db
    .select()
    .from(s.events)
    .where(and(eq(s.events.roomId, roomId), gt(s.events.seq, after)))
    .orderBy(asc(s.events.seq))
    .limit(limit);
  return rows.map(m.toEvent);
}
