import { spawn, spawnSync } from 'node:child_process';
import type { FileChange } from '@pacto/protocol';

/** Run git in `cwd` and return stdout. Rejects with stderr on a non-zero exit. */
export function git(cwd: string, args: readonly string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', ...args], {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else {
        const msg = Buffer.concat(err).toString('utf8').trim();
        reject(new GitError(`git ${args[0] ?? ''} failed (${code}): ${msg}`, code ?? -1));
      }
    });
    child.stdin.on('error', () => {
      // git may exit before reading all input; the exit code tells the story.
    });
    child.stdin.end(input ?? '');
  });
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

async function gitOrNull(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const s = (await git(cwd, args)).toString('utf8').trim();
    return s.length > 0 ? s : null;
  } catch {
    return null;
  }
}

export async function gitTopLevel(cwd: string): Promise<string | null> {
  return gitOrNull(cwd, ['rev-parse', '--show-toplevel']);
}

export async function gitDir(cwd: string): Promise<string | null> {
  return gitOrNull(cwd, ['rev-parse', '--absolute-git-dir']);
}

/** One uncommitted change, as git reports it. */
export interface GitChange {
  path: string;
  status: FileChange['status'];
  previousPath: string | null;
  /** Blob id at HEAD (of `previousPath` for renames), or null for new files. */
  baseOid: string | null;
}

export interface WorkingCopy {
  head: string | null;
  branch: string | null;
  changes: GitChange[];
}

const ZERO_OID = /^0+$/;

/**
 * Parse `git diff --raw -z -M HEAD` output:
 *   `:<mode> <mode> <src> <dst> <status>\0<path>\0` (and a second path for R/C).
 */
export function parseRawDiff(buf: Buffer | string): GitChange[] {
  const parts = buf.toString('utf8').split('\0');
  const out: GitChange[] = [];
  let i = 0;
  while (i < parts.length) {
    const meta = parts[i];
    if (!meta || !meta.startsWith(':')) {
      i++;
      continue;
    }
    const fields = meta.slice(1).split(' ');
    const [srcMode, dstMode, srcOid, , statusField] = fields;
    const code = (statusField ?? '').charAt(0);
    const first = parts[i + 1] ?? '';
    const isPair = code === 'R' || code === 'C';
    const second = isPair ? (parts[i + 2] ?? '') : null;
    i += isPair ? 3 : 2;
    // Submodules (mode 160000) are not files we can analyze.
    if (srcMode === '160000' || dstMode === '160000') continue;
    const base = srcOid && !ZERO_OID.test(srcOid) ? srcOid : null;
    switch (code) {
      case 'A':
        out.push({ path: first, status: 'added', previousPath: null, baseOid: null });
        break;
      case 'D':
        out.push({ path: first, status: 'deleted', previousPath: null, baseOid: base });
        break;
      case 'R':
        out.push({ path: second!, status: 'renamed', previousPath: first, baseOid: base });
        break;
      case 'C':
        // A copy is a new file whose base is the original.
        out.push({ path: second!, status: 'added', previousPath: null, baseOid: null });
        break;
      default:
        // M, T (type change), U (unmerged)
        out.push({ path: first, status: 'modified', previousPath: null, baseOid: base });
    }
  }
  return out;
}

function splitZ(buf: Buffer): string[] {
  return buf
    .toString('utf8')
    .split('\0')
    .filter((s) => s.length > 0);
}

/**
 * Everything changed but not committed: tracked changes against HEAD
 * (staged or not, with renames) plus untracked files that are not ignored.
 * Works in a repository without commits (everything is new).
 */
export async function workingCopy(repoRoot: string): Promise<WorkingCopy> {
  const head = await gitOrNull(repoRoot, ['rev-parse', '--verify', '-q', 'HEAD']);
  const branch = await gitOrNull(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']);
  let changes: GitChange[];
  if (head) {
    changes = parseRawDiff(
      await git(repoRoot, [
        'diff',
        '--raw',
        '--no-abbrev',
        '-z',
        '-M',
        '--no-ext-diff',
        '--no-color',
        'HEAD',
        '--',
      ]),
    );
  } else {
    const tracked = splitZ(await git(repoRoot, ['ls-files', '-z']));
    changes = tracked.map((path) => ({ path, status: 'added', previousPath: null, baseOid: null }));
  }
  const untracked = splitZ(
    await git(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']),
  );
  const seen = new Set(changes.map((c) => c.path));
  const fresh = untracked.filter((p) => !seen.has(p));
  const renamed = await detectUnstagedRenames(repoRoot, changes, fresh);
  for (const path of fresh) {
    const from = renamed.get(path);
    if (from) {
      // `mv a b` without `git add`: git sees a deletion plus an untracked file.
      changes = changes.filter((c) => c !== from);
      changes.push({ path, status: 'renamed', previousPath: from.path, baseOid: from.baseOid });
    } else {
      changes.push({ path, status: 'added', previousPath: null, baseOid: null });
    }
  }
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { head, branch, changes };
}

/** Untracked files hashed per scan at most (rename detection cost cap). */
const MAX_RENAME_CANDIDATES = 500;

/**
 * Exact-content rename detection for renames git cannot see yet (the new
 * path is untracked): an untracked file whose blob id equals a deleted
 * file's base blob is that file, moved.
 */
async function detectUnstagedRenames(
  repoRoot: string,
  changes: readonly GitChange[],
  untracked: readonly string[],
): Promise<Map<string, GitChange>> {
  const result = new Map<string, GitChange>();
  const deleted = changes.filter((c) => c.status === 'deleted' && c.baseOid);
  if (deleted.length === 0 || untracked.length === 0) return result;
  const candidates = untracked.slice(0, MAX_RENAME_CANDIDATES);
  let oids: string[];
  try {
    oids = (await git(repoRoot, ['hash-object', '--stdin-paths'], `${candidates.join('\n')}\n`))
      .toString('utf8')
      .split('\n')
      .map((s) => s.trim());
  } catch {
    return result;
  }
  const byOid = new Map<string, GitChange>();
  for (const d of deleted) if (!byOid.has(d.baseOid!)) byOid.set(d.baseOid!, d);
  candidates.forEach((path, i) => {
    const d = byOid.get(oids[i] ?? '');
    if (d) {
      result.set(path, d);
      byOid.delete(d.baseOid!);
    }
  });
  return result;
}

/**
 * Read blobs with a single `git cat-file --batch` process. Missing objects
 * are absent from the result.
 */
export async function readBlobs(
  repoRoot: string,
  oids: readonly string[],
): Promise<Map<string, Buffer>> {
  const unique = [...new Set(oids)];
  const out = new Map<string, Buffer>();
  if (unique.length === 0) return out;
  const buf = await git(repoRoot, ['cat-file', '--batch'], `${unique.join('\n')}\n`);
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break;
    const header = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    const [oid, type, sizeStr] = header.split(' ');
    if (type === 'missing' || !oid || sizeStr === undefined) continue;
    const size = Number(sizeStr);
    out.set(oid, buf.subarray(pos, pos + size));
    pos += size + 1; // content is followed by a newline
  }
  return out;
}

/**
 * Directories and files that git ignores, relative to the root (directories
 * end with `/`). Used to keep the file watcher off `node_modules`, build
 * output and the like.
 */
export async function ignoredPaths(repoRoot: string): Promise<string[]> {
  try {
    return splitZ(
      await git(repoRoot, [
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
      ]),
    );
  } catch {
    return [];
  }
}

/** Synchronous `git check-ignore` for one path (used sparingly by the watcher). */
export function isIgnoredSync(repoRoot: string, relPath: string): boolean {
  const r = spawnSync('git', ['check-ignore', '-q', '--', relPath], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: 'ignore',
  });
  return r.status === 0;
}
