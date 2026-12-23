/**
 * Builds the reference corpus for our port of Codex's `apply_patch`
 * (src/hooks/apply-patch.ts): random files and random patches, each applied
 * by Codex's OWN applier (`codex --codex-run-as-apply-patch`), with the
 * resulting files recorded. test/codex-apply-patch.test.ts then requires our
 * port to produce exactly the same files, so CI checks the port against the
 * real implementation without needing Codex installed.
 *
 *   pnpm --filter pacto-agents exec tsx scripts/codex-patch-corpus.ts [--codex <codex.js>] [--cases 400]
 *
 * The patches cover what the hook will meet: chunks with and without `@@`
 * headers and change contexts, insertions, deletions, several chunks per
 * file, `*** End of File`, CRLF and mixed line endings, files without a final
 * newline, whitespace and typographic punctuation the model did not copy
 * exactly (Codex's fuzzy matching), add / delete / move hunks, several files
 * per patch, the heredoc wrapper, and patches Codex rejects.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

type Result = Record<string, string | null> | null;

interface Case {
  name: string;
  files: Record<string, string>;
  patch: string;
  /**
   * Files after Codex applied the patch (null: the file no longer exists), or
   * null if Codex rejected it, in each of Codex's update modes.
   */
  results: { lf: Result; preserve: Result };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const codexJs =
  arg('--codex') ??
  join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const total = Number(arg('--cases') ?? 400);
const out = join(import.meta.dirname, '..', 'test', 'fixtures', 'codex-apply-patch.json');

// Deterministic PRNG (mulberry32), so the corpus only changes when the generator does.
let seed = 0xc0dec5;
function rand(): number {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
const chance = (p: number) => rand() < p;

const WORDS = [
  'user',
  'name',
  'id',
  'getUser',
  'return',
  'const',
  'await',
  'fetch',
  'email',
  'row',
  'db',
  'cache',
  'items',
  'total',
  'render',
];
const SPECIAL = ['—', '–', '‘', '’', '“', '”', '\u00a0'];

function codeLine(): string {
  const r = rand();
  if (r < 0.08) return '';
  if (r < 0.14) return '}';
  const indent = ' '.repeat(pick([0, 2, 2, 4, 4, 6]));
  let text = `${indent}${pick(['const', 'let', 'return', 'export function', 'if', '//'])} ${pick(WORDS)}${int(0, 99)}`;
  if (chance(0.5)) text += ` = ${pick(WORDS)}(${pick(WORDS)});`;
  if (chance(0.1)) text += ` ${pick(SPECIAL)} ${pick(WORDS)}`;
  if (chance(0.1)) text += ' '.repeat(int(1, 3)); // trailing whitespace
  return text;
}

function fileLines(): string[] {
  return Array.from({ length: int(3, 18) }, codeLine);
}

function join_(lines: string[]): string {
  const style = pick(['lf', 'lf', 'lf', 'crlf', 'mixed']);
  const end = () => (style === 'lf' ? '\n' : style === 'crlf' ? '\r\n' : pick(['\n', '\r\n']));
  let s = '';
  lines.forEach((l, i) => {
    s += l;
    if (i < lines.length - 1 || chance(0.85)) s += end();
  });
  return s;
}

/** How the model "copies" a line it means to match: sometimes not exactly. */
function copied(line: string): string {
  const r = rand();
  if (r < 0.75) return line;
  if (r < 0.85) return line.trimEnd();
  if (r < 0.92) return line.trim();
  return line
    .replace(/[—–]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\u00a0/g, ' ');
}

/** Body lines of one update hunk over `lines`, or null if nothing sensible fits. */
function updateBody(lines: string[], broken: boolean): string[] {
  const body: string[] = [];
  let pos = 0;
  const chunks = int(1, Math.min(3, Math.max(1, Math.floor(lines.length / 4))));
  for (let c = 0; c < chunks && pos < lines.length; c++) {
    const start = int(pos, Math.max(pos, lines.length - 1));
    const before = Math.min(int(0, 3), start - pos);
    const removed = Math.min(int(0, 3), lines.length - start);
    const after = Math.min(int(0, 2), lines.length - start - removed);
    const added = Array.from({ length: removed === 0 ? int(1, 3) : int(0, 3) }, codeLine);
    const header = rand();
    const ctxCandidates = lines.slice(pos, start - before).filter((l) => l.trim() !== '');
    if (c === 0 && header < 0.25) {
      // first chunk without any @@ header
    } else if (header < 0.7 || ctxCandidates.length === 0) {
      body.push('@@');
    } else {
      body.push(`@@ ${copied(pick(ctxCandidates))}`);
    }
    for (const l of lines.slice(start - before, start)) body.push(` ${copied(l)}`);
    for (const l of lines.slice(start, start + removed)) body.push(`-${copied(l)}`);
    for (const l of added) body.push(`+${l}`);
    for (const l of lines.slice(start + removed, start + removed + after))
      body.push(` ${copied(l)}`);
    pos = start + removed + after;
    if (pos >= lines.length && chance(0.4)) body.push('*** End of File');
  }
  // A chunk made only of a header is invalid for Codex as well: keep it, it is a case too.
  if (broken) {
    const i = body.findIndex((l) => l.startsWith('-') || l.startsWith(' '));
    if (i !== -1) body[i] = `${body[i]![0]}no existe en el archivo ${int(0, 999)}`;
    else body.push('?? línea inválida');
  }
  return body;
}

function makeCase(n: number): Omit<Case, 'results'> {
  const files: Record<string, string> = {};
  const lines: Record<string, string[]> = {};
  const count = int(1, 3);
  for (let i = 0; i < count; i++) {
    const p = pick(['src/a.ts', 'src/b.ts', 'lib/c.ts', 'd.txt', 'src/deep/e.ts']);
    if (files[p] !== undefined) continue;
    lines[p] = fileLines();
    files[p] = join_(lines[p]!);
  }
  const broken = chance(0.12);
  const hunks: string[] = [];
  const paths = Object.keys(files);
  for (const p of paths) {
    const kind = rand();
    if (kind < 0.75) {
      // Update the file as it is on disk (lines as Codex splits them).
      const onDisk = files[p]!.split(/\r\n|\r|\n/);
      if (onDisk[onDisk.length - 1] === '') onDisk.pop();
      const body = updateBody(onDisk, broken && hunks.length === 0);
      hunks.push(`*** Update File: ${p}`);
      if (chance(0.1)) hunks.push(`*** Move to: moved/${p.split('/').pop()}`);
      hunks.push(...body);
    } else if (kind < 0.87) {
      hunks.push(`*** Delete File: ${p}`);
    }
  }
  if (chance(0.35) || hunks.length === 0) {
    hunks.push(`*** Add File: src/new${n}.ts`);
    for (const l of fileLines()) hunks.push(`+${l}`);
  }
  let patch = ['*** Begin Patch', ...hunks, '*** End Patch'].join('\n');
  if (chance(0.05)) patch = `<<'EOF'\n${patch}\nEOF\n`;
  else if (chance(0.3)) patch += '\n';
  return { name: `case-${String(n).padStart(3, '0')}`, files, patch };
}

function listFiles(dir: string): string[] {
  const outFiles: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) outFiles.push(...listFiles(full));
    else outFiles.push(full);
  }
  return outFiles;
}

function runCodex(c: Omit<Case, 'results'>, mode: 'lf' | 'preserve'): Result {
  const dir = mkdtempSync(join(tmpdir(), 'codex-patch-'));
  try {
    for (const [p, content] of Object.entries(c.files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), content);
    }
    const r = spawnSync(process.execPath, [codexJs, '--codex-run-as-apply-patch', c.patch], {
      cwd: dir,
      env: {
        ...process.env,
        CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS: mode === 'preserve' ? '1' : '0',
      },
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    if (r.error) throw r.error;
    if (r.status !== 0) return null;
    const result: Record<string, string | null> = {};
    for (const p of Object.keys(c.files)) result[p] = null;
    for (const full of listFiles(dir)) {
      result[relative(dir, full).split('\\').join('/')] = readFileSync(full, 'utf8');
    }
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const version = spawnSync(process.execPath, [codexJs, '--version'], {
  encoding: 'utf8',
}).stdout.trim();
const cases: Case[] = [];
for (let n = 0; n < total; n++) {
  const c = makeCase(n);
  cases.push({ ...c, results: { lf: runCodex(c, 'lf'), preserve: runCodex(c, 'preserve') } });
}
const rejected = cases.filter((c) => c.results.lf === null).length;
writeFileSync(out, `${JSON.stringify({ generatedBy: version, cases }, null, 1)}\n`);
console.log(`${cases.length} casos (${rejected} rechazados por Codex) → ${out}`);
