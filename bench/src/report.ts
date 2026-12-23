/** Markdown rendering of a bench result (Spanish, for people). */
import type { BenchResult, CaseResult, Outcome } from './run.js';

const LABEL: Record<Outcome, string> = {
  TP: 'detectado',
  FN: 'no detectado',
  FP: 'falsa alarma',
  TN: 'sin aviso (correcto)',
};

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}

function s(ms: number | null): string {
  return ms === null ? '—' : `${(ms / 1000).toFixed(2)} s`;
}

/** The outcome every repetition agreed on, or a visible disagreement. */
function pactoOutcome(c: CaseResult): string {
  const set = new Set(c.pacto.outcomes);
  if (set.size === 1) return LABEL[c.pacto.outcomes[0]!];
  const counts = [...set].map(
    (o) =>
      `${LABEL[o]} ${c.pacto.outcomes.filter((x) => x === o).length}/${c.pacto.outcomes.length}`,
  );
  return `variable: ${counts.join(', ')}`;
}

function gitOutcome(c: CaseResult): string {
  if (c.git.textualConflict) {
    return c.truth === 'conflict'
      ? 'conflicto en el merge'
      : 'conflicto en el merge (falsa alarma)';
  }
  if (c.git.buildBrokenAfterMerge) return 'merge limpio, build roto';
  return 'merge limpio';
}

export interface Summary {
  conflicts: number;
  independent: number;
  git: Record<Outcome, number>;
  pacto: Record<Outcome, number>;
  pactoUnstable: string[];
  latencies: number[];
  denyLatencies: number[];
  alertLatencies: number[];
}

export function summarize(r: BenchResult): Summary {
  const zero = (): Record<Outcome, number> => ({ TP: 0, FN: 0, FP: 0, TN: 0 });
  const sum: Summary = {
    conflicts: r.cases.filter((c) => c.truth === 'conflict').length,
    independent: r.cases.filter((c) => c.truth === 'independent').length,
    git: zero(),
    pacto: zero(),
    pactoUnstable: [],
    latencies: [],
    denyLatencies: [],
    alertLatencies: [],
  };
  for (const c of r.cases) {
    sum.git[c.git.outcome]++;
    // A case counts for Pacto only if every repetition agreed; otherwise it is
    // counted as the worse outcome and listed as unstable.
    const set = new Set(c.pacto.outcomes);
    const worst: Outcome =
      c.truth === 'conflict' ? (set.has('FN') ? 'FN' : 'TP') : set.has('FP') ? 'FP' : 'TN';
    sum.pacto[worst]++;
    if (set.size > 1) sum.pactoUnstable.push(c.id);
    if (c.truth === 'conflict') {
      for (const run of c.pacto.runs) {
        if (run.detectMs === null) continue;
        sum.latencies.push(run.detectMs);
        (run.mechanism === 'deny' ? sum.denyLatencies : sum.alertLatencies).push(run.detectMs);
      }
    }
  }
  return sum;
}

export function renderMarkdown(r: BenchResult): string {
  const sum = summarize(r);
  const m = r.meta;
  const lines: string[] = [];
  lines.push(`# Bench de Pacto · ${m.date.slice(0, 10)} · ${m.platform}`);
  lines.push('');
  lines.push(
    `Node ${m.node} · ${m.cpu} · commit \`${m.commit}\` · ${m.reps} repeticiones por caso · ventana de escucha ${m.windowMs / 1000} s · daemon con debounce ${m.daemonDebounce}.`,
  );
  lines.push('');
  lines.push('## Resumen');
  lines.push('');
  lines.push('| Métrica | Solo git | Pacto |');
  lines.push('|---|---|---|');
  lines.push(
    `| Conflictos reales detectados **antes** del merge | 0 / ${sum.conflicts} | ${sum.pacto.TP} / ${sum.conflicts} |`,
  );
  lines.push(
    `| Conflictos que pasan el merge sin que nadie los vea (falsos negativos) | ${sum.git.FN} / ${sum.conflicts} | ${sum.pacto.FN} / ${sum.conflicts} |`,
  );
  lines.push(
    `| Falsas alarmas (casos sin conflicto real) | ${sum.git.FP} / ${sum.independent} | ${sum.pacto.FP} / ${sum.independent} |`,
  );
  lines.push(
    `| Tiempo hasta detectar | en el merge (los conflictos de API, después: al compilar o en producción) | mediana ${s(percentile(sum.latencies, 50))} · p95 ${s(percentile(sum.latencies, 95))} · máx ${s(percentile(sum.latencies, 100))} |`,
  );
  lines.push('');
  if (sum.denyLatencies.length) {
    lines.push(
      `Pacto, por mecanismo: bloqueo en PreToolUse (antes de que el archivo cambie) mediana ${s(percentile(sum.denyLatencies, 50))}; alerta del radar mediana ${s(percentile(sum.alertLatencies, 50))}, p95 ${s(percentile(sum.alertLatencies, 95))}.`,
    );
    lines.push('');
  }
  if (sum.pactoUnstable.length) {
    lines.push(
      `Casos con resultado distinto entre repeticiones (contados con el peor resultado): ${sum.pactoUnstable.join(', ')}.`,
    );
    lines.push('');
  }
  const retries = r.cases.flatMap((c) => c.pacto.infraRetries.map((x) => `${c.id} ${x}`));
  lines.push(
    retries.length
      ? `Repeticiones repetidas por un error de red (infraestructura, no resultado): ${retries.join('; ')}.`
      : 'Ninguna repetición tuvo que repetirse por errores de red.',
  );
  lines.push('');
  lines.push('## Por caso');
  lines.push('');
  lines.push(
    '| Caso | Agentes | Verdad (calculada) | Solo git | Pacto | Pacto: tiempo (mediana) | Alertas de Pacto |',
  );
  lines.push('|---|---|---|---|---|---|---|');
  for (const c of r.cases) {
    const ms = c.pacto.runs.map((x) => x.detectMs).filter((x): x is number => x !== null);
    const kinds = [
      ...new Set(
        c.pacto.runs.flatMap((x) => [
          ...(x.denies.length ? ['deny (PreToolUse)'] : []),
          ...x.alerts.map((a) => `${a.kind} (${a.severity})`),
        ]),
      ),
    ];
    lines.push(
      `| \`${c.id}\` ${c.title} | ${c.clients} | ${c.truth === 'conflict' ? 'conflicto' : 'independientes'} | ${gitOutcome(c)} | ${pactoOutcome(c)} | ${ms.length ? s(percentile(ms, 50)) : '—'} | ${kinds.join(', ') || '—'} |`,
    );
  }
  lines.push('');
  lines.push('## Notas de cada caso');
  lines.push('');
  for (const c of r.cases) {
    lines.push(`- **${c.id}**: ${c.note} Verdad: ${c.truthReason.replace(/\.+$/, '')}.`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
