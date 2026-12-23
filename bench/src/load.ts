/**
 * Concurrent clients on one room, at two paces, against the built server:
 *
 * - `equipo`: a large hackathon team working at an agent's pace
 *   (5 humans, 15 agents, one operation every 1–5 s per agent).
 * - `saturacion`: far beyond a team (10 humans, 30 agents, one operation
 *   every 50–400 ms each), to find where the server queues.
 *
 * The simulation is the one the e2e suite asserts on (tests/e2e/src/sim.ts):
 * every client folds the live events into its own copy of the room and must
 * end equal to the server; deliberate races must have exactly one winner.
 *
 *   pnpm build && pnpm --filter @pacto/bench load
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { ROOT, assertBuilt, rmrf, startBuiltServer, stopAll, tempDir } from '@pacto/e2e/harness';
import { percentile, simulate, type SimOptions, type SimResult } from '@pacto/e2e/sim';

interface Profile {
  id: string;
  title: string;
  options: Omit<SimOptions, 'serverUrl'>;
}

const PROFILES: Profile[] = [
  {
    id: 'equipo',
    title: 'Equipo grande al ritmo de agentes',
    options: {
      members: 5,
      agentsPerMember: 3,
      durationMs: 120_000,
      thinkMs: [1000, 5000],
      seed: 11,
    },
  },
  {
    id: 'saturacion',
    title: 'Saturación: 40 clientes sin pausa',
    options: { members: 10, agentsPerMember: 3, durationMs: 60_000, thinkMs: [50, 400], seed: 12 },
  },
];

const fmt = (ms: number) => (ms >= 100 ? `${Math.round(ms)} ms` : `${ms.toFixed(1)} ms`);

function render(
  results: { profile: Profile; result: SimResult }[],
  meta: Record<string, string>,
): string {
  const lines: string[] = [];
  lines.push(`# Carga de Pacto · ${meta.date} · ${meta.platform}`, '');
  lines.push(
    `${meta.node} · ${meta.cpu} · ${meta.mem} · commit \`${meta.commit}\` · servidor compilado sobre un archivo libSQL local · una room.`,
    '',
  );
  lines.push(
    '| Perfil | Humanos · agentes · sockets | Operaciones/s | Eventos/s | Latencia de operación (mediana de p50 · de p95) | Evento → cada cliente p50 · p95 · p99 | Orden (huecos · duplicados · desorden) | Clientes iguales al servidor | Carreras con un solo ganador | Errores no documentados |',
  );
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const { profile, result: r } of results) {
    const p50s = r.ops.map((o) => o.p50);
    const p95s = r.ops.map((o) => o.p95);
    const okRaces = r.races.filter((x) => x.winners === 1 && x.wrongErrors.length === 0).length;
    lines.push(
      `| **${profile.title}** | ${r.members} · ${r.agents} · ${r.sockets} | ${r.opsPerSecond.toFixed(1)} | ${r.eventsPerSecond.toFixed(1)} | ${fmt(percentile(p50s, 50))} · ${fmt(percentile(p95s, 50))} | ${fmt(r.fanoutMs.p50)} · ${fmt(r.fanoutMs.p95)} · ${fmt(r.fanoutMs.p99)} | ${r.ordering.gaps} · ${r.ordering.duplicates} · ${r.ordering.outOfOrder} | ${r.consistency.clientsChecked - r.consistency.mismatches.length} / ${r.consistency.clientsChecked} | ${okRaces} / ${r.races.length} | ${r.unexpectedErrors.length} |`,
    );
  }
  lines.push('');
  for (const { profile, result: r } of results) {
    lines.push(`## ${profile.title}`, '');
    lines.push(
      `${Math.round(r.durationMs / 1000)} s · ${r.totalOps} operaciones · ${r.events} eventos · ${r.deliveries} entregas por WebSocket.`,
      '',
    );
    lines.push(
      '| Operación | Veces | Errores documentados | p50 | p95 | máx |',
      '|---|---|---|---|---|---|',
    );
    for (const o of r.ops) {
      lines.push(
        `| \`${o.op}\` | ${o.count} | ${o.expectedErrors} | ${fmt(o.p50)} | ${fmt(o.p95)} | ${fmt(o.max)} |`,
      );
    }
    lines.push('');
    lines.push(
      'Eventos por tipo: ' +
        Object.entries(r.eventTypes)
          .map(([t, n]) => `\`${t}\` ${n}`)
          .join(' · ') +
        '.',
      '',
    );
    if (r.consistency.mismatches.length > 0) {
      lines.push(
        'Diferencias con el servidor:',
        ...r.consistency.mismatches.map((m) => `- ${m}`),
        '',
      );
    }
    if (r.unexpectedErrors.length > 0) {
      lines.push('Errores no documentados:', ...r.unexpectedErrors.map((m) => `- ${m}`), '');
    }
  }
  lines.push(
    '**Errores documentados** son los que el protocolo define para esa situación: perder una carrera (`conflict`), escribir sobre una versión vieja (`version_mismatch`), revisar una propuesta que otra aprobación ya reemplazó.',
    '',
    '**Evento → cada cliente** va desde la marca de tiempo del servidor hasta que el evento llega a cada socket: el servidor y los clientes comparten el reloj de la máquina.',
    '',
  );
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const only = process.argv.includes('--only')
    ? process.argv[process.argv.indexOf('--only') + 1]
    : null;
  const outDir = process.argv.includes('--out')
    ? join(process.cwd(), process.argv[process.argv.indexOf('--out') + 1]!)
    : join(ROOT, 'bench', 'results');
  assertBuilt();
  const results: { profile: Profile; result: SimResult }[] = [];
  for (const profile of PROFILES.filter((p) => !only || p.id === only)) {
    const dir = tempDir(`pacto-load-${profile.id}-`);
    const server = await startBuiltServer(dir);
    try {
      process.stdout.write(`${profile.title}…\n`);
      const result = await simulate({ ...profile.options, serverUrl: server.url });
      results.push({ profile, result });
      process.stdout.write(
        `  ${result.opsPerSecond.toFixed(1)} ops/s · evento→cliente p95 ${result.fanoutMs.p95} ms · iguales ${result.consistency.clientsChecked - result.consistency.mismatches.length}/${result.consistency.clientsChecked}\n`,
      );
    } finally {
      await server.stop();
      await stopAll();
      rmrf(dir);
    }
  }
  const { execSync } = await import('node:child_process');
  const date = new Date().toISOString().slice(0, 10);
  const meta = {
    date,
    platform: `${process.platform}-${process.arch}`,
    node: `Node ${process.version}`,
    cpu: `${cpus()[0]?.model.trim() ?? 'CPU'} ×${cpus().length}`,
    mem: `${Math.round(totalmem() / 2 ** 30)} GB`,
    commit: execSync('git rev-parse --short HEAD', { cwd: ROOT, encoding: 'utf8' }).trim(),
  };
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, `load-${date}-${process.platform}`);
  writeFileSync(`${base}.json`, `${JSON.stringify({ meta, results }, null, 2)}\n`);
  writeFileSync(`${base}.md`, render(results, meta));
  process.stdout.write(`\n${base}.md\n`);
  const broken = results.some(
    ({ result: r }) =>
      r.consistency.mismatches.length > 0 ||
      r.ordering.gaps + r.ordering.duplicates + r.ordering.outOfOrder > 0 ||
      r.races.some((x) => x.winners !== 1 || x.wrongErrors.length > 0) ||
      r.unexpectedErrors.length > 0,
  );
  if (broken) {
    process.stderr.write('Correctness check failed: see the report.\n');
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});
