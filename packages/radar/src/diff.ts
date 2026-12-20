import type { FileChange, ProspectiveSymbol, RepoPath, SymbolChange } from '@pacto/protocol';
import type { ExtractedSymbol } from './extract.js';
import { languageForPath } from './extract.js';
import type { Extractor } from './parser.js';

/**
 * Compare two versions of a file's symbols. A symbol is `modified` when its
 * implementation changed; `signatureChanged` tells whether its shape (what
 * other code depends on) changed too.
 */
export function diffSymbols(
  before: readonly ExtractedSymbol[] | null,
  after: readonly ExtractedSymbol[] | null,
): SymbolChange[] {
  const prev = new Map((before ?? []).map((s) => [s.name, s]));
  const next = new Map((after ?? []).map((s) => [s.name, s]));
  const out: SymbolChange[] = [];
  for (const [name, s] of next) {
    const p = prev.get(name);
    if (!p) {
      out.push({
        name,
        kind: s.kind,
        exported: s.exported,
        change: 'added',
        signatureChanged: true,
        signatureHash: s.signatureHash,
        previousSignatureHash: null,
      });
    } else if (
      p.bodyHash !== s.bodyHash ||
      p.signatureHash !== s.signatureHash ||
      p.exported !== s.exported
    ) {
      out.push({
        name,
        kind: s.kind,
        exported: s.exported || p.exported,
        change: 'modified',
        signatureChanged: p.signatureHash !== s.signatureHash || p.exported !== s.exported,
        signatureHash: s.signatureHash,
        previousSignatureHash: p.signatureHash,
      });
    }
  }
  for (const [name, p] of prev) {
    if (next.has(name)) continue;
    out.push({
      name,
      kind: p.kind,
      exported: p.exported,
      change: 'removed',
      signatureChanged: true,
      signatureHash: null,
      previousSignatureHash: p.signatureHash,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export interface FileVersions {
  path: RepoPath;
  status: FileChange['status'];
  previousPath?: RepoPath | null;
  /** Content at the base commit; null for new files. */
  before: string | null;
  /** Content in the working copy; null for deleted files. */
  after: string | null;
}

export interface FileAnalysis {
  change: FileChange;
  /** True when the working copy did not parse cleanly. */
  hasErrors: boolean;
}

/**
 * Turn two versions of a file into the `FileChange` sent to the server. Only
 * names, kinds and hashes come out of here: never source text.
 */
export function analyzeFile(extractor: Extractor, v: FileVersions): FileAnalysis {
  const language = languageForPath(v.path);
  const base: FileChange = {
    path: v.path,
    status: v.status,
    previousPath: v.previousPath ?? null,
    language,
    symbols: [],
    imports: [],
  };
  if (!language) return { change: base, hasErrors: false };
  const before = v.before === null ? null : extractor.extract(v.before, language);
  const after = v.after === null ? null : extractor.extract(v.after, language);
  return {
    change: {
      ...base,
      symbols: diffSymbols(before?.symbols ?? null, after?.symbols ?? null),
      imports: after?.imports ?? [],
    },
    hasErrors: after?.hasErrors ?? false,
  };
}

/**
 * For a pending edit (PreToolUse), the symbols whose declaration the edit
 * would add, change or remove, with their before/after signature hashes.
 */
export function prospectiveChanges(
  extractor: Extractor,
  path: string,
  before: string | null,
  after: string,
): { symbols: ProspectiveSymbol[]; removedSymbols: string[]; hasErrors: boolean } | null {
  const language = languageForPath(path);
  if (!language) return null;
  const b = before === null ? null : extractor.extract(before, language);
  const a = extractor.extract(after, language);
  const changes = diffSymbols(b?.symbols ?? null, a.symbols);
  const symbols: ProspectiveSymbol[] = [];
  const removedSymbols: string[] = [];
  for (const c of changes) {
    if (c.change === 'removed') removedSymbols.push(c.name);
    else
      symbols.push({
        name: c.name,
        kind: c.kind,
        exported: c.exported,
        signatureHash: c.signatureHash!,
        previousSignatureHash: c.previousSignatureHash,
      });
  }
  return { symbols, removedSymbols, hasErrors: a.hasErrors };
}
