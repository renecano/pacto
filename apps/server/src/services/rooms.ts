import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { CreateRoomRequest, JoinRoomRequest, Member, Room } from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import { toAgent, toMember, toRoom } from '../db/mappers.js';
import { agents, members, rooms } from '../db/schema.js';
import { forbidden, notFound, unauthorized } from '../errors.js';
import { hashToken, newId, newInviteCode, newToken, normalizeInviteCode } from '../ids.js';

export async function createRoom(core: Core, input: z.output<typeof CreateRoomRequest>) {
  const roomId = newId('room');
  const memberId = newId('member');
  const memberToken = newToken('member');
  const inviteCode = newInviteCode();
  const actor = { kind: 'member', memberId } as const;
  return core.write(roomId, actor, async (w) => {
    const room: Room = { id: roomId, name: input.name, repo: input.repo ?? null, createdAt: w.now };
    const member: Member = {
      id: memberId,
      roomId,
      name: input.ownerName,
      role: 'owner',
      createdAt: w.now,
    };
    await w.tx.insert(rooms).values({ ...room, inviteCode });
    await w.tx.insert(members).values({ ...member, tokenHash: hashToken(memberToken) });
    await w.emit('room.created', { room });
    await w.emit('member.joined', { member });
    return { room, member, memberToken, inviteCode };
  });
}

export async function joinRoom(core: Core, input: z.output<typeof JoinRoomRequest>) {
  const code = normalizeInviteCode(input.inviteCode);
  const [roomRow] = await core.db.select().from(rooms).where(eq(rooms.inviteCode, code));
  // Same message for "no such code" and malformed codes: nothing to enumerate.
  if (!roomRow) throw notFound('invite code');
  const room = toRoom(roomRow);
  const memberId = newId('member');
  const memberToken = newToken('member');
  return core.write(room.id, { kind: 'member', memberId }, async (w) => {
    const member: Member = {
      id: memberId,
      roomId: room.id,
      name: input.name,
      role: 'member',
      createdAt: w.now,
    };
    await w.tx.insert(members).values({ ...member, tokenHash: hashToken(memberToken) });
    await w.emit('member.joined', { member });
    return { room, member, memberToken };
  });
}

export async function getInvite(core: Core, auth: AuthCtx) {
  if (auth.member.role !== 'owner') throw forbidden('only the room owner can see the invite code');
  const [row] = await core.db.select().from(rooms).where(eq(rooms.id, auth.room.id));
  if (!row) throw notFound('room');
  return { inviteCode: row.inviteCode };
}

/** Resolve a bearer token. Constant work per lookup: the hash is the index key. */
export async function authenticate(core: Core, token: string | null): Promise<AuthCtx> {
  if (!token || token.length < 10 || token.length > 200) throw unauthorized();
  const hash = hashToken(token);
  if (token.startsWith('pa_')) {
    const [row] = await core.db.select().from(agents).where(eq(agents.tokenHash, hash));
    if (!row) throw unauthorized();
    const agent = toAgent(row);
    const [m] = await core.db.select().from(members).where(eq(members.id, agent.memberId));
    const [r] = await core.db.select().from(rooms).where(eq(rooms.id, agent.roomId));
    if (!m || !r) throw unauthorized();
    return {
      room: toRoom(r),
      member: toMember(m),
      agent,
      actor: { kind: 'agent', agentId: agent.id, memberId: agent.memberId },
    };
  }
  if (token.startsWith('pm_')) {
    const [m] = await core.db.select().from(members).where(eq(members.tokenHash, hash));
    if (!m) throw unauthorized();
    const [r] = await core.db.select().from(rooms).where(eq(rooms.id, m.roomId));
    if (!r) throw unauthorized();
    return {
      room: toRoom(r),
      member: toMember(m),
      agent: null,
      actor: { kind: 'member', memberId: m.id },
    };
  }
  throw unauthorized();
}
