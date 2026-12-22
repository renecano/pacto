import { and, eq } from 'drizzle-orm';
import type { Alert, PactoEventType } from '@pacto/protocol';
import type { Core, Writer } from '../core.js';
import type { DbOrTx } from '../db/client.js';
import * as m from '../db/mappers.js';
import * as s from '../db/schema.js';
import { newId } from '../ids.js';
import { activeClaims } from '../services/claims.js';
import { crossCheck, type RadarState } from './engine.js';

/** Everything the engine needs, read inside the caller's transaction. */
export async function loadRadarState(db: DbOrTx, roomId: string, now: number): Promise<RadarState> {
  const [workingSets, claims, contracts, tasks, agents, members] = [
    (await db.select().from(s.workingSets).where(eq(s.workingSets.roomId, roomId)))
      .map(m.toWorkingSet)
      .filter((w) => w.files.length > 0),
    await activeClaims(db, roomId, now),
    (await db.select().from(s.contracts).where(eq(s.contracts.roomId, roomId))).map(m.toContract),
    (await db.select().from(s.tasks).where(eq(s.tasks.roomId, roomId))).map(m.toTask),
    (await db.select().from(s.agents).where(eq(s.agents.roomId, roomId))).map(m.toAgent),
    (await db.select().from(s.members).where(eq(s.members.roomId, roomId))).map(m.toMember),
  ];
  return { workingSets, claims, contracts, tasks, agents, members, now };
}

export async function openAlerts(db: DbOrTx, roomId: string): Promise<Alert[]> {
  return (
    await db
      .select()
      .from(s.alerts)
      .where(and(eq(s.alerts.roomId, roomId), eq(s.alerts.status, 'open')))
  ).map(m.toAlert);
}

const reconciled = new WeakSet<Writer>();

/**
 * Bring the room's alerts in line with what the engine finds now: raise the
 * new ones, auto-resolve the ones whose situation is gone, and keep quiet
 * about situations a human dismissed while they persist. Returns the open
 * alerts afterwards. Runs inside the caller's write transaction.
 */
export async function reconcileAlerts(w: Writer): Promise<Alert[]> {
  reconciled.add(w);
  const desired = crossCheck(await loadRadarState(w.tx, w.roomId, w.now));
  const wanted = new Set(desired.map((d) => d.fingerprint));
  const open = await openAlerts(w.tx, w.roomId);
  const openFps = new Set(open.map((a) => a.fingerprint));
  const suppressions = await w.tx
    .select()
    .from(s.alertSuppressions)
    .where(eq(s.alertSuppressions.roomId, w.roomId));
  const suppressed = new Set(suppressions.map((x) => x.fingerprint));

  const stillOpen: Alert[] = [];
  for (const alert of open) {
    if (wanted.has(alert.fingerprint)) {
      stillOpen.push(alert);
      continue;
    }
    const resolved: Alert = { ...alert, status: 'resolved', resolvedAt: w.now, resolvedBy: 'auto' };
    await w.tx
      .update(s.alerts)
      .set({ status: 'resolved', resolvedAt: w.now, resolvedBy: 'auto' })
      .where(eq(s.alerts.id, alert.id));
    await w.emit('alert.resolved', { alert: resolved }, { kind: 'system' });
  }

  for (const d of desired) {
    if (openFps.has(d.fingerprint) || suppressed.has(d.fingerprint)) continue;
    const alert: Alert = {
      ...d,
      id: newId('alert'),
      roomId: w.roomId,
      status: 'open',
      createdAt: w.now,
      resolvedAt: null,
      resolvedBy: null,
    };
    await w.tx.insert(s.alerts).values(alert);
    await w.emit('alert.raised', { alert }, { kind: 'system' });
    stillOpen.push(alert);
  }

  // A dismissed situation that went away may alert again if it comes back.
  for (const x of suppressions) {
    if (wanted.has(x.fingerprint)) continue;
    await w.tx
      .delete(s.alertSuppressions)
      .where(
        and(
          eq(s.alertSuppressions.roomId, w.roomId),
          eq(s.alertSuppressions.fingerprint, x.fingerprint),
        ),
      );
  }
  return stillOpen;
}

/** Changes that can create or clear an alert. */
export const RECONCILE_TRIGGERS: ReadonlySet<PactoEventType> = new Set<PactoEventType>([
  'task.created',
  'task.updated',
  'task.handoff',
  'handoff.accepted',
  'task_change.resolved',
  'claim.created',
  'claim.released',
  'contract.created',
  'contract.versioned',
  'radar.updated',
]);

/**
 * Reconcile at the end of any write that changed tasks, claims, contracts or
 * working sets (including claims expired by the periodic sweep), in the same
 * transaction. Writes that already reconciled are skipped.
 */
export function installReconciler(core: Core): void {
  core.addWriteHook(async (w) => {
    if (reconciled.has(w)) return;
    if (!w.events.some((e) => RECONCILE_TRIGGERS.has(e.type))) return;
    await reconcileAlerts(w);
  });
}
