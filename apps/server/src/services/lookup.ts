import { and, eq } from 'drizzle-orm';
import type { Agent, Member, Task } from '@pacto/protocol';
import type { DbOrTx } from '../db/client.js';
import { toAgent, toMember, toTask } from '../db/mappers.js';
import { agents, members, tasks } from '../db/schema.js';
import { notFound } from '../errors.js';

export async function findTask(db: DbOrTx, roomId: string, id: string): Promise<Task | null> {
  const [row] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.roomId, roomId), eq(tasks.id, id)));
  return row ? toTask(row) : null;
}

export async function getTask(db: DbOrTx, roomId: string, id: string): Promise<Task> {
  const t = await findTask(db, roomId, id);
  if (!t) throw notFound(`task ${id}`);
  return t;
}

export async function findAgent(db: DbOrTx, roomId: string, id: string): Promise<Agent | null> {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.roomId, roomId), eq(agents.id, id)));
  return row ? toAgent(row) : null;
}

export async function getAgent(db: DbOrTx, roomId: string, id: string): Promise<Agent> {
  const a = await findAgent(db, roomId, id);
  if (!a) throw notFound(`agent ${id}`);
  return a;
}

export async function findMember(db: DbOrTx, roomId: string, id: string): Promise<Member | null> {
  const [row] = await db
    .select()
    .from(members)
    .where(and(eq(members.roomId, roomId), eq(members.id, id)));
  return row ? toMember(row) : null;
}

export async function getMember(db: DbOrTx, roomId: string, id: string): Promise<Member> {
  const m = await findMember(db, roomId, id);
  if (!m) throw notFound(`member ${id}`);
  return m;
}
