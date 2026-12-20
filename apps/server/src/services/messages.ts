import { and, asc, eq, gt, or } from 'drizzle-orm';
import type { z } from 'zod';
import type { Message, SendMessageRequest } from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import { toMessage } from '../db/mappers.js';
import { messages } from '../db/schema.js';
import { badRequest, notFound } from '../errors.js';
import { getAgent, getMember } from './lookup.js';
import { insertMessage } from './tasks.js';

export const INBOX_PAGE = 200;

export async function sendMessage(
  core: Core,
  auth: AuthCtx,
  input: z.output<typeof SendMessageRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    if (input.to.kind === 'agent') await getAgent(w.tx, auth.room.id, input.to.agentId);
    if (input.to.kind === 'member') await getMember(w.tx, auth.room.id, input.to.memberId);
    let threadId: string | null = null;
    if (input.threadId) {
      const [parent] = await w.tx
        .select()
        .from(messages)
        .where(and(eq(messages.roomId, auth.room.id), eq(messages.id, input.threadId)));
      if (!parent) throw notFound(`message ${input.threadId}`);
      // Replies always point at the root, so threads stay flat.
      threadId = parent.threadId ?? parent.id;
    }
    if (input.to.kind === 'agent' && auth.agent?.id === input.to.agentId) {
      throw badRequest('an agent cannot message itself');
    }
    const message = await insertMessage(w, {
      from: auth.actor,
      to: input.to,
      threadId,
      body: input.body,
      taskChangeRequestId: null,
    });
    return { message };
  });
}

/**
 * Messages addressed to the caller after `after` (an event seq): direct ones
 * and broadcasts, excluding the caller's own. An agent's inbox holds messages
 * to that agent; a member's inbox holds messages to the member.
 */
export async function inbox(core: Core, auth: AuthCtx, after: number) {
  const mine = auth.agent
    ? and(eq(messages.toKind, 'agent'), eq(messages.toId, auth.agent.id))
    : and(eq(messages.toKind, 'member'), eq(messages.toId, auth.member.id));
  const rows = await core.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.roomId, auth.room.id),
        gt(messages.seq, after),
        or(mine, eq(messages.toKind, 'broadcast')),
      ),
    )
    .orderBy(asc(messages.seq))
    .limit(INBOX_PAGE);
  const own = (m: Message) =>
    auth.agent
      ? m.from.kind === 'agent' && m.from.agentId === auth.agent.id
      : m.from.kind === 'member' && m.from.memberId === auth.member.id;
  const cursor = rows.length ? rows[rows.length - 1]!.seq : after;
  return { messages: rows.map(toMessage).filter((m) => !own(m)), cursor };
}
