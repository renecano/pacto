import { posix } from 'node:path';

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'] as const;

/** Emitted-JS specifiers that point at TypeScript sources (`./a.js` → `./a.ts`). */
const JS_TO_TS: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

export function isRelativeSpecifier(spec: string): boolean {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../');
}

/**
 * Repo paths a relative import may refer to, in the order Node/TypeScript
 * would try them: the exact file, the file with each TS/JS extension, a
 * directory's `index.*`, and the `.ts` source behind a `.js` specifier.
 * Bare specifiers (`zod`) are not resolved: they need the project's package
 * setup, which the server does not see. tsconfig aliases (`@/lib/x`) arrive
 * already rewritten as relative specifiers by the daemon, which reads the
 * project's tsconfig on the laptop (apps/cli/src/daemon/aliases.ts).
 */
export function importCandidates(importerPath: string, spec: string): string[] {
  if (!isRelativeSpecifier(spec)) return [];
  const joined = posix.normalize(posix.join(posix.dirname(importerPath), spec));
  const base = joined.replace(/\/+$/, '');
  if (base === '.' || base === '' || base === '..' || base.startsWith('../')) return [];
  const out = new Set<string>([base]);
  for (const ext of EXTENSIONS) out.add(`${base}${ext}`);
  for (const ext of EXTENSIONS) out.add(`${base}/index${ext}`);
  const ext = posix.extname(base);
  for (const ts of JS_TO_TS[ext] ?? []) out.add(`${base.slice(0, -ext.length)}${ts}`);
  return [...out];
}

/** Does `spec`, imported from `importerPath`, refer to the file at `targetPath`? */
export function importResolvesTo(importerPath: string, spec: string, targetPath: string): boolean {
  return importCandidates(importerPath, spec).includes(targetPath);
}
