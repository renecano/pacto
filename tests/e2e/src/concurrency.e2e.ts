/**
 * Concurrent clients against the built server (see sim.ts): 4 humans with 3
 * agents each, every one on its own WebSocket, working at once for 25 s with
 * deliberate races in between. Correctness is asserted exactly; latency gets
 * a loose bound, since CI runners vary (the bench measures it properly).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ROOT,
  assertBuilt,
  rmrf,
  startBuiltServer,
  stopAll,
  tempDir,
  type RunningServer,
} from './harness.js';
import { simulate, type SimResult } from './sim.js';

let work: string;
let server: RunningServer;
let result: SimResult;

beforeAll(async () => {
  assertBuilt();
  work = tempDir('pacto-e2e-concurrency-');
  server = await startBuiltServer(work);
  result = await simulate({
    serverUrl: server.url,
    members: 4,
    agentsPerMember: 3,
    durationMs: 25_000,
    thinkMs: [200, 1500],
    raceRounds: 3,
    seed: 7,
  });
  const dir = join(ROOT, 'tests', 'e2e', '.results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'concurrency.json'),
    `${JSON.stringify({ at: new Date().toISOString(), platform: process.platform, node: process.version, result }, null, 2)}\n`,
  );
});

afterAll(async () => {
  await stopAll();
  rmrf(work);
});

describe('concurrent clients on one room', () => {
  it('every socket gets every event exactly once, in order', () => {
    expect(result.sockets).toBe(16);
    expect(result.events).toBeGreaterThan(100);
    expect(result.ordering).toEqual({ gaps: 0, duplicates: 0, outOfOrder: 0 });
  });

  it("each client's folded state equals the server snapshot for that client", () => {
    expect(result.consistency.clientsChecked).toBe(16);
    expect(result.consistency.mismatches).toEqual([]);
  });

  it('simultaneous writers: exactly one wins and the rest get the documented error', () => {
    expect(result.races.length).toBe(9);
    for (const r of result.races) {
      expect(r.winners, r.kind).toBe(1);
      expect(r.wrongErrors, r.kind).toEqual([]);
    }
  });

  it('no request fails except in the ways the protocol documents', () => {
    expect(result.unexpectedErrors).toEqual([]);
    expect(result.totalOps).toBeGreaterThan(100);
  });

  it('events reach every client quickly', () => {
    // Loose on purpose: shared CI runners. Locally p95 is tens of ms.
    expect(result.fanoutMs.p95).toBeLessThan(1000);
  });
});
