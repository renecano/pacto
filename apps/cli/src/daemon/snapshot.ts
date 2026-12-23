import { stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LIMITS, RepoPath, type FileChange, type RadarReport } from '@pacto/protocol';
import { analyzeFile, languageForPath, MAX_SOURCE_BYTES, type Extractor } from '@pacto/radar';
import { AliasResolver } from './aliases.js';
import { readBlobs, workingCopy, type GitChange } from './git.js';

/** What the daemon reports: no content, only paths, symbols, hashes and imports. */
export interface Snapshot {
  branch: string | null;
  baseCommit: string | null;
  files: FileChange[];
}

interface CacheEntry {
  key: string;
  change: FileChange;
}

/**
 * Turns the working copy into a radar snapshot, re-analyzing only files whose
 * base blob, status or on-disk stat changed since the last scan.
 *
 * Half-typed code: when a file's new version does not parse cleanly, the last
 * clean analysis of that path is kept (with the current status), so a file in
 * the middle of being written does not flap symbols in and out and raise
 * false alerts. A file that never parsed cleanly is reported without symbols.
 */
export class RadarSnapshotter {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly lastClean = new Map<string, FileChange>();
  private readonly aliases: AliasResolver;

  constructor(
    private readonly repoRoot: string,
    private readonly extractor: Extractor,
  ) {
    this.aliases = new AliasResolver(repoRoot);
  }

  async snapshot(): Promise<Snapshot> {
    this.aliases.reset();
    const wc = await workingCopy(this.repoRoot);
    const valid = wc.changes.filter(
      (c) =>
        RepoPath.safeParse(c.path).success &&
        (c.previousPath === null || RepoPath.safeParse(c.previousPath).success),
    );
    const changes = valid.slice(0, LIMITS.filesPerReport);

    const stats = await Promise.all(changes.map((c) => this.statOf(c)));
    const pending: { change: GitChange; key: string }[] = [];
    const files: (FileChange | null)[] = changes.map((c, i) => {
      const key = `${c.status}|${c.previousPath ?? ''}|${c.baseOid ?? ''}|${stats[i] ?? 'missing'}`;
      const hit = this.cache.get(c.path);
      if (hit && hit.key === key) return hit.change;
      pending.push({ change: c, key });
      return null;
    });

    if (pending.length > 0) {
      const needBase = pending
        .filter((p) => p.change.baseOid && languageForPath(p.change.path))
        .map((p) => p.change.baseOid!);
      const blobs = await readBlobs(this.repoRoot, needBase);
      for (const p of pending) {
        const change = await this.analyze(p.change, blobs);
        this.cache.set(p.change.path, { key: p.key, change });
        files[changes.indexOf(p.change)] = change;
      }
    }

    // Forget files that are no longer changed.
    const live = new Set(changes.map((c) => c.path));
    for (const k of this.cache.keys()) if (!live.has(k)) this.cache.delete(k);
    for (const k of this.lastClean.keys()) if (!live.has(k)) this.lastClean.delete(k);

    return {
      branch: wc.branch,
      baseCommit: wc.head,
      files: files.filter((f): f is FileChange => f !== null),
    };
  }

  private async statOf(c: GitChange): Promise<string | null> {
    if (c.status === 'deleted') return 'deleted';
    try {
      const s = await stat(join(this.repoRoot, c.path));
      return `${s.size}:${s.mtimeMs}`;
    } catch {
      return null;
    }
  }

  private async analyze(c: GitChange, blobs: Map<string, Buffer>): Promise<FileChange> {
    const bare: FileChange = {
      path: c.path,
      status: c.status,
      previousPath: c.previousPath,
      language: null,
      symbols: [],
      imports: [],
    };
    const language = languageForPath(c.path);
    if (!language) return bare;

    const baseBuf = c.baseOid ? blobs.get(c.baseOid) : undefined;
    const before = baseBuf && baseBuf.length <= MAX_SOURCE_BYTES ? baseBuf.toString('utf8') : null;
    let after: string | null = null;
    if (c.status !== 'deleted') {
      try {
        const buf = await readFile(join(this.repoRoot, c.path));
        if (buf.length > MAX_SOURCE_BYTES) return bare; // too large: not analyzed
        if (buf.includes(0)) return bare; // binary
        after = buf.toString('utf8');
      } catch {
        return bare; // vanished between git and the read; the next scan settles it
      }
    }
    if (baseBuf && before === null) return bare;

    const { change, hasErrors } = analyzeFile(this.extractor, {
      path: c.path,
      status: c.status,
      previousPath: c.previousPath,
      before,
      after,
    });
    if (!hasErrors) {
      // Aliased imports (`@/api/users`) become relative specifiers, which is
      // what the server can match against teammates' changed files.
      const resolved: FileChange = {
        ...change,
        imports: change.imports.map((i) => ({ ...i, from: this.aliases.rewrite(c.path, i.from) })),
      };
      this.lastClean.set(c.path, resolved);
      return resolved;
    }
    const prev = this.lastClean.get(c.path);
    if (prev) return { ...prev, status: c.status, previousPath: c.previousPath };
    return { ...bare, language };
  }
}

/** Canonical form used to decide whether a snapshot changed. */
export function snapshotKey(s: Snapshot): string {
  return JSON.stringify(s);
}

export function toReport(
  s: Snapshot,
  clientId: string,
  agentId: string | null,
  generatedAt: number,
): RadarReport {
  return {
    clientId,
    agentId,
    branch: s.branch,
    baseCommit: s.baseCommit,
    files: s.files,
    generatedAt,
  };
}

/**
 * `generatedAt` must strictly increase per working copy: the server ignores a
 * report older than the one it holds. Wall-clock time can repeat within a
 * millisecond or jump back, so each value is at least the previous plus one.
 */
export class MonotonicClock {
  private last = 0;
  constructor(private readonly clock: () => number = Date.now) {}
  /** Never hand out a value at or below `floor` (e.g. what the server already holds). */
  raiseFloor(floor: number): void {
    if (floor > this.last) this.last = floor;
  }
  next(): number {
    this.last = Math.max(this.clock(), this.last + 1);
    return this.last;
  }
}
