/**
 * Runs every case: computed ground truth, the plain-git arm (deterministic,
 * once) and the Pacto arm (`--reps` times, for latency distribution and to
 * catch flakiness). Writes JSON + Markdown to bench/results (or --out).
 *
 *   pnpm build && pnpm --filter @pacto/bench bench [--reps 5] [--only 1a] [--out results]
 */
import { execSync } from 'node:child_process';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import {
  ROOT,
  assertBuilt,
  installCliFromTarball,
  rmrf,
  startBuiltServer,
  stopAll,
  tempDir,
} from '@pacto/e2e/harness';
import { PactoApiError } from '@pacto/protocol';
import { CASES, SCENARIOS, type BenchCase, type Truth } from './cases.js';
import { pactoArm, type PactoRun } from './pacto-arm.js';
import { renderMarkdown } from './report.js';
import { computeTruth, ensureDir, gitArm, type GitResult } from './truth.js';

export type Outcome = 'TP' | 'FN' | 'FP' | 'TN';

export interface CaseResult {
  id: string;
  scenario: string;
  title: string;
  note: string;
  clients: number;
  truth: Truth;
  truthReason: string;
  git: GitResult & { outcome: Outcome };
  /** infraRetries: repetitions repeated once after a network error, with the error. */
  pacto: { runs: PactoRun[]; outcomes: Outcome[]; infraRetries: string[] };
}

export interface BenchResult {
  meta: {
    date: string;
    platform: string;
    node: string;
    cpu: string;
    commit: string;
    reps: number;
    windowMs: number;
    gapMs: number;
    daemonDebounce: string;
  };
  scenarios: Record<string, string>;
  cases: CaseResult[];
}

function outcome(truth: Truth, detected: boolean): Outcome {
  if (truth === 'conflict') return detected ? 'TP' : 'FN';
  return detected ? 'FP' : 'TN';
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const reps = Number(arg('reps') ?? 5);
  const only = arg('only');
  const outDir = resolve(ROOT, 'bench', arg('out') ?? 'results');
  const windowMs = 10_000;
  const gapMs = 1_500;
  const cases: BenchCase[] = only ? CASES.filter((c) => c.id.startsWith(only)) : CASES;
  if (cases.length === 0) throw new Error(`no case matches ${only}`);

  assertBuilt();
  const work = tempDir('pacto-bench-');
  const log = (s: string) => process.stdout.write(`${s}\n`);
  log(`Pacto bench · ${cases.length} casos × ${reps} repeticiones`);
  const cli = installCliFromTarball(work);
  const server = await startBuiltServer(work);
  let session = 1000;
  const results: CaseResult[] = [];
  try {
    for (const c of cases) {
      const t = computeTruth(c);
      if (t.truth !== c.expect) {
        throw new Error(`${c.id}: computed truth ${t.truth} != expected ${c.expect} (${t.reason})`);
      }
      const g = gitArm(c);
      const runs: PactoRun[] = [];
      const infraRetries: string[] = [];
      for (let r = 0; r < reps; r++) {
        const once = () =>
          pactoArm(c, {
            cli,
            serverUrl: server.url,
            windowMs,
            gapMs,
            nextSession: () => ++session,
          });
        try {
          runs.push(await once());
        } catch (err) {
          // A transport failure is infrastructure, not a result: retry the
          // repetition once and publish that it happened. Anything else fails.
          if (!(err instanceof PactoApiError && err.code === 'network')) throw err;
          infraRetries.push(`#${r + 1}: ${err.message}`);
          log(`  ${c.id} #${r + 1}: error de red (${err.message}); repito una vez`);
          runs.push(await once());
        }
        const last = runs[runs.length - 1]!;
        log(
          `  ${c.id} #${r + 1}: ${last.detected ? `detectado (${last.mechanism}, ${last.detectMs} ms)` : 'sin aviso'}` +
            `${last.alerts.length ? ` · ${last.alerts.map((a) => a.kind).join(', ')}` : ''}`,
        );
      }
      results.push({
        id: c.id,
        scenario: c.scenario,
        title: c.title,
        note: c.note,
        clients: new Set(c.steps.map((s) => s.client)).size,
        truth: t.truth,
        truthReason: t.reason,
        git: { ...g, outcome: outcome(t.truth, g.textualConflict) },
        pacto: { runs, outcomes: runs.map((r) => outcome(t.truth, r.detected)), infraRetries },
      });
      log(
        `${c.id}: verdad=${t.truth} · git=${results.at(-1)!.git.outcome} · pacto=${results.at(-1)!.pacto.outcomes.join('/')}`,
      );
    }
  } catch (err) {
    process.stderr.write(
      `\n--- log del servidor (últimas 40 líneas) ---\n${server.log.slice(-40).join('\n')}\n`,
    );
    throw err;
  } finally {
    await server.stop();
    await stopAll();
    rmrf(work);
  }

  let commit = 'unknown';
  try {
    commit = execSync('git rev-parse --short HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    // not a git checkout
  }
  const result: BenchResult = {
    meta: {
      date: new Date().toISOString(),
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
      cpu: `${cpus()[0]?.model.trim() ?? 'unknown'} ×${cpus().length}`,
      commit,
      reps,
      windowMs,
      gapMs,
      daemonDebounce: 'por defecto del CLI (400 ms)',
    },
    scenarios: SCENARIOS,
    cases: results,
  };
  const stem = `${result.meta.date.slice(0, 10)}-${process.platform}`;
  const json = join(outDir, `${stem}.json`);
  ensureDir(json);
  writeFileSync(json, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(outDir, `${stem}.md`), renderMarkdown(result));
  log(`\nResultados: ${json}`);
  log(renderMarkdown(result));
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});
