import { createHash } from 'node:crypto';
import { LIMITS, pathMatches, symbolMatches, type Contract } from '@pacto/protocol';

/** Anything with a name: SymbolChange, ProspectiveSymbol. */
interface Named {
  name: string;
}

/**
 * Drop container symbols whose change is explained by a member's change.
 * Editing `User.save` also changes the class `User` (its body, maybe its
 * signature); two people editing `User.save` and `User.load` touch different
 * code, so collisions are judged on the innermost changed symbols only.
 */
export function leafChanges<T extends Named>(changes: readonly T[]): T[] {
  return changes.filter((c) => !changes.some((o) => o.name.startsWith(`${c.name}.`)));
}

export const topLevel = (name: string) => name.split('.')[0]!;

export function digest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 24);
}

export function uniq<T>(xs: Iterable<T>): T[] {
  return [...new Set(xs)];
}

export function sorted(xs: Iterable<string>): string[] {
  return [...xs].sort();
}

/** Code-unit order, like `sorted`: the same on every machine, unlike `localeCompare`. */
export function byCode(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Spanish list: "a", "a y b", "a, b y c", "a, b, c y 2 más". */
export function listEs(items: readonly string[], max = 3): string {
  if (items.length === 0) return '';
  if (items.length > max) return `${items.slice(0, max).join(', ')} y ${items.length - max} más`;
  if (items.length === 1) return items[0]!;
  return `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`;
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export const clipTitle = (t: string) => clip(t, LIMITS.titleLength);
export const clipDetail = (t: string) => clip(t, LIMITS.textLength);

/**
 * Where a contract applies. With `bindings.paths`, only files under them;
 * without, anywhere, but then only exported symbols are taken as its
 * implementation (a private helper that happens to share a name is not).
 */
export class ContractScope {
  readonly pathsBound: boolean;
  readonly declarations: ReadonlyMap<string, Contract['declarations'][number]>;

  constructor(readonly contract: Contract) {
    this.pathsBound = contract.bindings.paths.length > 0;
    this.declarations = new Map(
      contract.kind === 'typescript' ? contract.declarations.map((d) => [d.name, d]) : [],
    );
  }

  /** The file is under `bindings.paths` (false when no paths are bound). */
  boundPath(path: string): boolean {
    return this.pathsBound && this.contract.bindings.paths.some((g) => pathMatches(g, path));
  }

  /** The declaration a code symbol implements, if this contract declares it here. */
  declarationFor(path: string, name: string, exported: boolean) {
    const d = this.declarations.get(name);
    if (!d) return null;
    if (this.pathsBound ? !this.boundPath(path) : !exported) return null;
    return d;
  }

  /** Rule 3 owns this symbol: it or its container is a declaration in scope. */
  coversByDeclaration(path: string, name: string, exported: boolean): boolean {
    return this.declarationFor(path, topLevel(name), exported) !== null;
  }

  /** The symbol is bound to the contract by name or by living in a bound file. */
  binds(path: string, name: string, exported: boolean): boolean {
    const bySymbol =
      this.contract.bindings.symbols.some((p) => symbolMatches(p, name)) &&
      (!this.pathsBound || this.boundPath(path));
    return bySymbol || (exported && this.boundPath(path));
  }
}
