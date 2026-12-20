import { and, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import { claimsOverlap, isClaimActive, type Claim, type CreateClaimRequest } from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import type { DbOrTx } from '../db/client.js';
import { toClaim } from '../db/mappers.js';
import { claims } from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { newId } from '../ids.js';
import { getTask } from './lookup.js';

export async function activeClaims(db: DbOrTx, roomId: string, now: number): Promise<Claim[]> {
  const rows = await db
    .select()
    .from(claims)
    .where(and(eq(claims.roomId, roomId), isNull(claims.releasedAt)));
  return rows.map(toClaim).filter((c) => isClaimActive(c, now));
}

export async function createClaim(
  core: Core,
  auth: AuthCtx,
  input: z.output<typeof CreateClaimRequest>,
) {
  if (input.kind === 'path' && input.fileGlob) {
    throw badRequest('fileGlob only applies to symbol claims');
  }
  if (input.kind === 'path' && (input.pattern.startsWith('/') || input.pattern.includes('\\'))) {
    throw badRequest('path claims use repo-relative globs with forward slashes');
  }
  return core.write(auth.room.id, auth.actor, async (w) => {
    if (input.taskId) await getTask(w.tx, auth.room.id, input.taskId);
    const claim: Claim = {
      id: newId('claim'),
      roomId: auth.room.id,
      memberId: auth.member.id,
      agentId: auth.agent?.id ?? null,
      kind: input.kind,
      pattern: input.pattern,
      fileGlob: input.fileGlob ?? null,
      taskId: input.taskId ?? null,
      reason: input.reason ?? null,
      createdAt: w.now,
      expiresAt: input.ttlMinutes ? w.now + input.ttlMinutes * 60_000 : null,
      releasedAt: null,
    };
    // Overlaps are reported, not refused: two people may legitimately need the
    // same area, but both should know before they start.
    const overlaps = (await activeClaims(w.tx, auth.room.id, w.now)).filter(
      (c) => c.memberId !== auth.member.id && claimsOverlap(c, claim),
    );
    await w.tx.insert(claims).values(claim);
    await w.emit('claim.created', { claim });
    return { claim, overlaps };
  });
}

export async function releaseClaim(core: Core, auth: AuthCtx, id: string) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const [row] = await w.tx
      .select()
      .from(claims)
      .where(and(eq(claims.roomId, auth.room.id), eq(claims.id, id)));
    if (!row) throw notFound(`claim ${id}`);
    const claim = toClaim(row);
    if (claim.releasedAt !== null) throw conflict('claim already released');
    const allowed = auth.agent
      ? claim.agentId === auth.agent.id ||
        (claim.agentId === null && claim.memberId === auth.member.id)
      : claim.memberId === auth.member.id;
    if (!allowed) throw forbidden("you cannot release someone else's claim");
    const released: Claim = { ...claim, releasedAt: w.now };
    await w.tx.update(claims).set({ releasedAt: w.now }).where(eq(claims.id, id));
    await w.emit('claim.released', { claim: released });
    return { claim: released };
  });
}
