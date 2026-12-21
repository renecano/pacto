import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  Alert,
  CheckEditRequest,
  CheckEditResponse,
  FileChange,
  RadarReport,
  ResolveAlertRequest,
  WorkingSet,
} from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import { toAlert, toContract, toMember, toWorkingSet } from '../db/mappers.js';
import * as s from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { activeClaims } from '../services/claims.js';
import { findAgent } from '../services/lookup.js';
import { insertMessage } from '../services/tasks.js';
import { checkEditVerdict } from './check-edit.js';
import { reconcileAlerts } from './reconcile.js';
import { clip } from './shared.js';
import { LIMITS } from '@pacto/protocol';

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Canonical order, so identical working copies compare equal whatever the daemon's order. */
function normalizeFiles(files: readonly FileChange[]): FileChange[] {
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) throw badRequest(`duplicate path in report: ${f.path}`);
    seen.add(f.path);
  }
  return files
    .map((f) => ({
      path: f.path,
      status: f.status,
      previousPath: f.previousPath,
      language: f.language,
      symbols: [...f.symbols]
        .map((x) => ({
          name: x.name,
          kind: x.kind,
          exported: x.exported,
          change: x.change,
          signatureChanged: x.signatureChanged,
          signatureHash: x.signatureHash,
          previousSignatureHash: x.previousSignatureHash,
        }))
        .sort((a, b) => byString(a.name, b.name)),
      imports: [...f.imports]
        .map((i) => ({ from: i.from, names: [...i.names].sort(byString) }))
        .sort((a, b) =>
          byString(`${a.from}\0${a.names.join(',')}`, `${b.from}\0${b.names.join(',')}`),
        ),
    }))
    .sort((a, b) => byString(a.path, b.path));
}

/**
 * Store what one working copy has changed and re-run the cross-check. Shared
 * by `POST /api/radar/report` and the WebSocket `radar.report` frame.
 *
 * Only paths, symbol names, kinds, hashes and imports are stored: the
 * protocol has no field for file contents, and zod drops unknown keys.
 */
export async function radarReport(
  core: Core,
  auth: AuthCtx,
  report: RadarReport,
): Promise<{ workingSet: WorkingSet; alerts: Alert[] }> {
  const files = normalizeFiles(report.files);
  const agentId = report.agentId ?? auth.agent?.id ?? null;
  return core.write(auth.room.id, auth.actor, async (w) => {
    if (agentId !== null) {
      const agent = await findAgent(w.tx, auth.room.id, agentId);
      if (!agent || agent.memberId !== auth.member.id) {
        throw forbidden('the report names an agent that is not yours');
      }
    }
    const [row] = await w.tx
      .select()
      .from(s.workingSets)
      .where(
        and(eq(s.workingSets.roomId, auth.room.id), eq(s.workingSets.clientId, report.clientId)),
      );
    const existing = row ? toWorkingSet(row) : null;
    if (existing && existing.memberId !== auth.member.id) {
      throw forbidden('this clientId belongs to another member');
    }

    let workingSet: WorkingSet = {
      roomId: auth.room.id,
      memberId: auth.member.id,
      clientId: report.clientId,
      agentId,
      branch: report.branch ?? null,
      baseCommit: report.baseCommit ?? null,
      files,
      generatedAt: report.generatedAt,
      receivedAt: w.now,
    };
    if (existing && report.generatedAt < existing.generatedAt) {
      // A late retry of an older snapshot: the stored one is newer.
      workingSet = existing;
    } else {
      const changed = existing
        ? JSON.stringify(existing.files) !== JSON.stringify(files) ||
          existing.agentId !== agentId ||
          existing.branch !== workingSet.branch ||
          existing.baseCommit !== workingSet.baseCommit
        : files.length > 0;
      if (!changed) {
        // Identical report: no write, no event (daemons report often).
        if (existing) workingSet = existing;
      } else {
        if (files.length === 0) {
          await w.tx
            .delete(s.workingSets)
            .where(
              and(
                eq(s.workingSets.roomId, auth.room.id),
                eq(s.workingSets.clientId, report.clientId),
              ),
            );
        } else {
          await w.tx
            .insert(s.workingSets)
            .values(workingSet)
            .onConflictDoUpdate({
              target: [s.workingSets.roomId, s.workingSets.clientId],
              set: {
                memberId: workingSet.memberId,
                agentId: workingSet.agentId,
                branch: workingSet.branch,
                baseCommit: workingSet.baseCommit,
                files: workingSet.files,
                generatedAt: workingSet.generatedAt,
                receivedAt: workingSet.receivedAt,
              },
            });
        }
        await w.emit('radar.updated', { workingSet });
      }
    }
    const open = await reconcileAlerts(w);
    return { workingSet, alerts: open.filter((a) => a.memberIds.includes(auth.member.id)) };
  });
}

/** PreToolUse check. Read-only: nothing is stored about a prospective edit. */
export async function checkEdit(
  core: Core,
  auth: AuthCtx,
  req: CheckEditRequest,
): Promise<CheckEditResponse> {
  return core.read(async (db) => {
    const roomId = auth.room.id;
    const now = core.clock();
    return checkEditVerdict(
      {
        claims: await activeClaims(db, roomId, now),
        contracts: (await db.select().from(s.contracts).where(eq(s.contracts.roomId, roomId))).map(
          toContract,
        ),
        workingSets: (
          await db.select().from(s.workingSets).where(eq(s.workingSets.roomId, roomId))
        ).map(toWorkingSet),
        members: (await db.select().from(s.members).where(eq(s.members.roomId, roomId))).map(
          toMember,
        ),
        now,
      },
      auth.member.id,
      req,
    );
  });
}

/**
 * A human dismisses an alert (a false alarm, or handled outside Pacto). Only
 * a member the alert involves, or the room owner, may do it. The same
 * situation will not alert again while it persists.
 */
export async function resolveAlert(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof ResolveAlertRequest>,
) {
  if (auth.agent) throw forbidden('only humans resolve alerts');
  return core.write(auth.room.id, auth.actor, async (w) => {
    const [row] = await w.tx
      .select()
      .from(s.alerts)
      .where(and(eq(s.alerts.roomId, auth.room.id), eq(s.alerts.id, id)));
    if (!row) throw notFound(`alert ${id}`);
    const alert = toAlert(row);
    if (alert.status !== 'open') throw conflict('alert is already resolved');
    if (!alert.memberIds.includes(auth.member.id) && auth.member.role !== 'owner') {
      throw forbidden('only a member involved in the alert, or the room owner, can resolve it');
    }
    const resolved: Alert = {
      ...alert,
      status: 'resolved',
      resolvedAt: w.now,
      resolvedBy: auth.member.id,
    };
    await w.tx
      .update(s.alerts)
      .set({ status: 'resolved', resolvedAt: w.now, resolvedBy: auth.member.id })
      .where(eq(s.alerts.id, id));
    await w.tx
      .insert(s.alertSuppressions)
      .values({
        roomId: auth.room.id,
        fingerprint: alert.fingerprint,
        alertId: id,
        createdAt: w.now,
      })
      .onConflictDoUpdate({
        target: [s.alertSuppressions.roomId, s.alertSuppressions.fingerprint],
        set: { alertId: id, createdAt: w.now },
      });
    await w.emit('alert.resolved', { alert: resolved });
    const note = input.note?.trim();
    if (note) {
      // The note is the member's own words, so it goes out as their message.
      await insertMessage(w, {
        from: auth.actor,
        to: { kind: 'broadcast' },
        threadId: null,
        body: clip(`Marqué como resuelta la alerta "${alert.title}": ${note}`, LIMITS.textLength),
        taskChangeRequestId: null,
      });
    }
    return { alert: resolved };
  });
}
