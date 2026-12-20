import { describe, expect, it } from 'vitest';
import { applyEvent, EVENT_TYPES, PactoEvent, type PactoEvent as Ev } from '../src/index.js';
import { T0, ana, claim, emptySnapshot, front, room, task } from './fixtures.js';

let seq = 0;
function ev<T extends Ev['type']>(type: T, data: Extract<Ev, { type: T }>['data']): Ev {
  seq += 1;
  return PactoEvent.parse({
    seq,
    id: `evt_${seq}`,
    roomId: room.id,
    type,
    actor: { kind: 'member', memberId: ana.id },
    at: T0 + seq,
    data,
  });
}

describe('applyEvent', () => {
  it('folds a sequence of events into a snapshot', () => {
    seq = 0;
    let s = emptySnapshot();
    const events = [
      ev('agent.registered', { agent: front }),
      ev('task.created', { task: task() }),
      ev('task.updated', {
        task: task({ status: 'in_progress', version: 2 }),
        changed: ['status'],
      }),
      ev('claim.created', { claim: claim() }),
      ev('claim.released', { claim: claim({ releasedAt: T0 + 9 }) }),
    ];
    for (const e of events) {
      const r = applyEvent(s, e);
      expect(r.status).toBe('applied');
      s = r.state;
    }
    expect(s.headSeq).toBe(5);
    expect(s.agents).toEqual([front]);
    expect(s.tasks).toHaveLength(1);
    expect(s.tasks[0]?.status).toBe('in_progress');
    expect(s.claims).toHaveLength(0);
  });

  it('ignores duplicates and reports gaps', () => {
    seq = 0;
    const first = ev('task.created', { task: task() });
    const s1 = applyEvent(emptySnapshot(), first).state;
    expect(applyEvent(s1, first).status).toBe('duplicate');
    seq = 5;
    const late = ev('task.created', { task: task({ id: 'tsk_2' }) });
    const r = applyEvent(s1, late);
    expect(r.status).toBe('gap');
    expect(r.state).toBe(s1);
  });

  it('does not mutate the input snapshot', () => {
    seq = 0;
    const s0 = emptySnapshot();
    applyEvent(s0, ev('task.created', { task: task() }));
    expect(s0.tasks).toEqual([]);
    expect(s0.headSeq).toBe(0);
  });

  it('drops empty working sets and keeps one per client', () => {
    seq = 0;
    const ws = (files: number) => ({
      roomId: room.id,
      memberId: ana.id,
      clientId: 'client-abcdef',
      agentId: null,
      branch: 'main',
      baseCommit: null,
      files: Array.from({ length: files }, (_, i) => ({
        path: `src/f${i}.ts`,
        status: 'modified' as const,
        previousPath: null,
        language: 'typescript' as const,
        symbols: [],
        imports: [],
      })),
      generatedAt: T0,
      receivedAt: T0,
    });
    let s = applyEvent(emptySnapshot(), ev('radar.updated', { workingSet: ws(2) })).state;
    s = applyEvent(s, ev('radar.updated', { workingSet: ws(3) })).state;
    expect(s.workingSets).toHaveLength(1);
    expect(s.workingSets[0]?.files).toHaveLength(3);
    s = applyEvent(s, ev('radar.updated', { workingSet: ws(0) })).state;
    expect(s.workingSets).toHaveLength(0);
  });

  it('knows every event type', () => {
    expect(new Set(EVENT_TYPES).size).toBe(EVENT_TYPES.length);
    expect(EVENT_TYPES.length).toBeGreaterThanOrEqual(25);
  });
});
