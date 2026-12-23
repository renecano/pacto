/**
 * Ground truth and the "plain git" arm.
 *
 * Truth: combine every edit of the case, in order, on the base code, with
 * Claude Code's Edit semantics (old_string must occur exactly once). If an
 * edit cannot apply because another one already rewrote its text, the edits
 * overlap: a real conflict (someone has to choose). If they all apply but the
 * result fails `tsc --noEmit`, it is a semantic conflict. Otherwise the
 * changes are independent. Each client's edits must also compile on their
 * own, or the case itself is broken.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT, git, gitIdentity, rmrf, tempDir } from '@pacto/e2e/harness';
import type { BenchCase, ClientName, Edit, Truth } from './cases.js';

export const FIXTURE = join(ROOT, 'bench', 'fixture');
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

export function applyEdit(dir: string, e: Edit): 'ok' | 'missing' | 'ambiguous' {
  const file = join(dir, ...e.file.split('/'));
  const text = readFileSync(file, 'utf8');
  const first = text.indexOf(e.old);
  if (first < 0) return 'missing';
  if (text.indexOf(e.old, first + 1) >= 0) return 'ambiguous';
  writeFileSync(file, text.slice(0, first) + e.new + text.slice(first + e.old.length));
  return 'ok';
}

export function typecheck(dir: string): { ok: boolean; errors: string[] } {
  const r = spawnSync(
    process.execPath,
    [TSC, '-p', join(dir, 'tsconfig.json'), '--pretty', 'false'],
    {
      encoding: 'utf8',
    },
  );
  const errors = `${r.stdout}${r.stderr}`
    .split(/\r?\n/)
    .filter((l) => /error TS\d+/.test(l))
    .map((l) => l.replace(/^.*?(src[\\/])/, '$1').replace(/\\/g, '/'));
  return { ok: r.status === 0, errors };
}

function copyFixture(): string {
  const dir = tempDir('pacto-bench-truth-');
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

function editsOf(c: BenchCase, client?: ClientName): Edit[] {
  return c.steps.filter((s) => !client || s.client === client).flatMap((s) => s.edits);
}

export function clientsOf(c: BenchCase): ClientName[] {
  const order: ClientName[] = ['ana', 'beto', 'carla'];
  const used = new Set(c.steps.map((s) => s.client));
  if (c.contract) {
    used.add(c.contract.owner);
    c.contract.consumers.forEach((x) => used.add(x));
  }
  return order.filter((x) => used.has(x));
}

export interface TruthResult {
  truth: Truth;
  reason: string;
}

export function computeTruth(c: BenchCase): TruthResult {
  // Each side alone must be valid code, or the case is not testing a conflict.
  for (const client of clientsOf(c)) {
    const dir = copyFixture();
    try {
      for (const e of editsOf(c, client)) {
        const r = applyEdit(dir, e);
        if (r !== 'ok')
          throw new Error(`${c.id}: ${client}'s edit on ${e.file} is ${r} on the base`);
      }
      const tc = typecheck(dir);
      if (!tc.ok)
        throw new Error(
          `${c.id}: ${client}'s side alone does not compile: ${tc.errors.join(' | ')}`,
        );
    } finally {
      rmrf(dir);
    }
  }
  const dir = copyFixture();
  try {
    for (const e of editsOf(c)) {
      const r = applyEdit(dir, e);
      if (r !== 'ok') {
        return {
          truth: 'conflict',
          reason: `las ediciones se pisan: ${e.file} ya no contiene el texto que otra edición cambió`,
        };
      }
    }
    const tc = typecheck(dir);
    if (!tc.ok) {
      return {
        truth: 'conflict',
        reason: `combinadas no compilan: ${tc.errors[0] ?? 'tsc falló'}`,
      };
    }
    return { truth: 'independent', reason: 'combinadas aplican y compilan' };
  } finally {
    rmrf(dir);
  }
}

// ---------------------------------------------------------------- git arm

export interface GitResult {
  /** git stopped a merge with a textual conflict. */
  textualConflict: boolean;
  conflictFiles: string[];
  /** After the merges git did complete, does the code still compile? */
  buildBrokenAfterMerge: boolean | null;
}

/** A shared origin with the fixture committed, and helpers to clone it. */
export function createOrigin(work: string): string {
  const seed = join(work, 'seed');
  mkdirSync(seed, { recursive: true });
  git(work, '-c', 'core.autocrlf=false', 'init', '-q', '-b', 'main', 'seed');
  gitIdentity(seed, 'Seed');
  cpSync(FIXTURE, seed, { recursive: true });
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'base');
  git(work, 'clone', '-q', '--bare', 'seed', 'origin.git');
  return join(work, 'origin.git');
}

export function cloneFor(work: string, name: string): string {
  git(work, 'clone', '-q', '-c', 'core.autocrlf=false', 'origin.git', name);
  const repo = join(work, name);
  gitIdentity(repo, name[0]!.toUpperCase() + name.slice(1));
  return repo;
}

/**
 * Plain git, no Pacto: every agent applies all its edits, commits, and the
 * team integrates in step order (first pushes, the rest pull and push).
 */
export function gitArm(c: BenchCase): GitResult {
  const work = tempDir('pacto-bench-git-');
  try {
    createOrigin(work);
    const clients = clientsOf(c).filter((x) => c.steps.some((s) => s.client === x));
    const repos = new Map(clients.map((x) => [x, cloneFor(work, x)]));
    for (const s of c.steps) {
      const repo = repos.get(s.client)!;
      for (const e of s.edits) {
        const r = applyEdit(repo, e);
        if (r !== 'ok')
          throw new Error(`${c.id}: git arm could not apply ${s.client}'s edit (${r})`);
      }
    }
    for (const [x, repo] of repos) git(repo, 'commit', '-qam', `${x}: work`);

    const conflictFiles: string[] = [];
    const order = [...new Set(c.steps.map((s) => s.client))];
    let last = repos.get(order[0]!)!;
    git(last, 'push', '-q', 'origin', 'main');
    for (const x of order.slice(1)) {
      const repo = repos.get(x)!;
      git(repo, 'fetch', '-q', 'origin');
      const merge = spawnSync('git', ['merge', '--no-edit', '-q', 'origin/main'], {
        cwd: repo,
        encoding: 'utf8',
      });
      if (merge.status !== 0) {
        conflictFiles.push(
          ...git(repo, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean),
        );
        git(repo, 'merge', '--abort');
        continue;
      }
      git(repo, 'push', '-q', 'origin', 'main');
      last = repo;
    }
    const textualConflict = conflictFiles.length > 0;
    // Build of what git managed to integrate (only meaningful when it did not stop).
    const buildBrokenAfterMerge = textualConflict ? null : !typecheck(last).ok;
    return { textualConflict, conflictFiles: [...new Set(conflictFiles)], buildBrokenAfterMerge };
  } finally {
    rmrf(work);
  }
}

export function ensureDir(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
}
