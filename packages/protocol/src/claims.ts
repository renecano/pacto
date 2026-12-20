import picomatch from 'picomatch';
import type { Claim } from './entities.js';

/**
 * Normalize any path a tool hands us (Windows backslashes, `./` prefixes,
 * absolute paths under the repo root) into the repo-relative POSIX form used
 * across the protocol. Returns null if the path is outside `repoRoot`.
 */
export function toRepoPath(path: string, repoRoot?: string): string | null {
  let p = path.replace(/\\/g, '/');
  if (repoRoot) {
    const root = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const isWin = /^[A-Za-z]:\//.test(root) || /^[A-Za-z]:\//.test(p);
    const a = isWin ? p.toLowerCase() : p;
    const b = isWin ? root.toLowerCase() : root;
    if (a === b) return null;
    if (a.startsWith(`${b}/`)) p = p.slice(root.length + 1);
    else if (/^([A-Za-z]:)?\//.test(p)) return null;
  }
  p = p.replace(/^(\.\/)+/, '');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

const matcherCache = new Map<string, (s: string) => boolean>();
function matcher(glob: string): (s: string) => boolean {
  let m = matcherCache.get(glob);
  if (!m) {
    m = picomatch(glob, { dot: true });
    if (matcherCache.size > 2000) matcherCache.clear();
    matcherCache.set(glob, m);
  }
  return m;
}

/** Glob match for repo paths. A bare directory (`src/api`) also covers everything below it. */
export function pathMatches(glob: string, path: string): boolean {
  if (matcher(glob)(path)) return true;
  if (!picomatch.scan(glob).isGlob) {
    const dir = glob.replace(/\/+$/, '');
    return path === dir || path.startsWith(`${dir}/`);
  }
  return false;
}

/**
 * Symbol match. `User` covers `User` and its members (`User.save`); globs such
 * as `User*` or `UserService.*` are allowed. Matching is case-sensitive.
 */
export function symbolMatches(pattern: string, name: string): boolean {
  if (pattern === name || name.startsWith(`${pattern}.`)) return true;
  if (!picomatch.scan(pattern).isGlob) return false;
  // Symbols are dot-separated, so match them as if dots were path separators.
  // A pattern that matches an enclosing symbol (`User*` vs `UserService`) also
  // covers its members (`UserService.save`).
  const m = matcher(pattern.replace(/\./g, '/'));
  const parts = name.split('.');
  for (let i = parts.length; i > 0; i--) if (m(parts.slice(0, i).join('/'))) return true;
  return false;
}

export function isClaimActive(claim: Claim, now: number): boolean {
  return claim.releasedAt === null && (claim.expiresAt === null || claim.expiresAt > now);
}

/** Does editing `path` (optionally touching `symbols`) fall under this claim? */
export function claimCovers(claim: Claim, path: string, symbols: readonly string[] = []): boolean {
  if (claim.kind === 'path') return pathMatches(claim.pattern, path);
  if (claim.fileGlob && !pathMatches(claim.fileGlob, path)) return false;
  return symbols.some((s) => symbolMatches(claim.pattern, s));
}

function staticBase(glob: string): string {
  const { base, isGlob } = picomatch.scan(glob);
  return isGlob ? base : glob.replace(/\/+$/, '');
}

function globsMayOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (pathMatches(a, b) || pathMatches(b, a)) return true;
  const ba = staticBase(a);
  const bb = staticBase(b);
  // Conservative: when one static base contains the other, the globs may overlap.
  const aGlob = picomatch.scan(a).isGlob;
  const bGlob = picomatch.scan(b).isGlob;
  if (!aGlob && !bGlob) return false;
  return ba === '' || bb === '' || ba === bb || ba.startsWith(`${bb}/`) || bb.startsWith(`${ba}/`);
}

/**
 * Heuristic overlap between two claims, used to warn when a new claim lands on
 * ground already reserved. Glob intersection is undecidable in general, so
 * this errs on the side of reporting a possible overlap.
 */
export function claimsOverlap(a: Claim, b: Claim): boolean {
  if (a.kind === 'path' && b.kind === 'path') return globsMayOverlap(a.pattern, b.pattern);
  if (a.kind === 'symbol' && b.kind === 'symbol') {
    const sameSymbol = symbolMatches(a.pattern, b.pattern) || symbolMatches(b.pattern, a.pattern);
    if (!sameSymbol) return false;
    if (!a.fileGlob || !b.fileGlob) return true;
    return globsMayOverlap(a.fileGlob, b.fileGlob);
  }
  const [pathClaim, symClaim] = a.kind === 'path' ? [a, b] : [b, a];
  if (!symClaim.fileGlob) return false;
  return globsMayOverlap(pathClaim.pattern, symClaim.fileGlob);
}
