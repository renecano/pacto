import { beforeAll, describe, expect, it } from 'vitest';
import {
  analyzeFile,
  createExtractor,
  diffSymbols,
  languageForPath,
  prospectiveChanges,
  type Extractor,
} from '../src/index.js';

let ex: Extractor;
beforeAll(async () => {
  ex = await createExtractor();
});

function syms(src: string, lang: 'typescript' | 'tsx' | 'javascript' = 'typescript') {
  const r = ex.extract(src, lang);
  return Object.fromEntries(r.symbols.map((s) => [s.name, s]));
}

describe('languageForPath', () => {
  it('maps extensions', () => {
    expect(languageForPath('a/b.ts')).toBe('typescript');
    expect(languageForPath('a/b.d.ts')).toBe('typescript');
    expect(languageForPath('a/b.mts')).toBe('typescript');
    expect(languageForPath('a/b.tsx')).toBe('tsx');
    expect(languageForPath('a/b.jsx')).toBe('javascript');
    expect(languageForPath('a/b.cjs')).toBe('javascript');
    expect(languageForPath('a/b.py')).toBeNull();
    expect(languageForPath('Makefile')).toBeNull();
  });
});

describe('extract: declarations', () => {
  const src = `
import a, { b as c, type D } from './x';
import * as ns from "node:path";
export interface User { id: string; name?: string }
export type Id = string | number;
export default function foo<T>(x: T, y = 2): Promise<T> { return x as any }
export const bar = async (a: number): Promise<number> => a + 1;
function over(a: string): void;
function over(a: number): void;
function over(a: any) {}
export class Svc extends Base implements I {
  private x: number = 1;
  static async get(id: string): Promise<User> { return null as any }
  handler = (e: Event) => {};
}
declare module 'm' {}
export namespace NS { export const z = 1 }
export enum Color { Red, Green = 'g' }
export { over };
export * from './y';
export { q as qq } from './q';
const r = require('zz');
const { s1, s2: alias } = require('yy');
abstract class A { abstract m(): void }
let plain = 3;
`;
  it('finds every top-level declaration and class member', () => {
    const s = syms(src);
    expect(Object.keys(s).sort()).toEqual(
      [
        'A',
        'A.m',
        'Color',
        'NS',
        'Svc',
        'Svc.get',
        'Svc.handler',
        'Svc.x',
        'User',
        'Id',
        'bar',
        'foo',
        'm',
        'over',
        'plain',
        'r',
        's1',
        'alias',
      ].sort(),
    );
    expect(s.User?.kind).toBe('interface');
    expect(s.Id?.kind).toBe('type');
    expect(s.foo?.kind).toBe('function');
    expect(s.bar?.kind).toBe('function');
    expect(s.Svc?.kind).toBe('class');
    expect(s['Svc.get']?.kind).toBe('method');
    expect(s['Svc.handler']?.kind).toBe('method');
    expect(s['Svc.x']?.kind).toBe('property');
    expect(s.Color?.kind).toBe('enum');
    expect(s.NS?.kind).toBe('namespace');
    expect(s.plain?.kind).toBe('variable');
  });

  it('tracks what is exported, including `export { x }`', () => {
    const s = syms(src);
    expect(s.User?.exported).toBe(true);
    expect(s.foo?.exported).toBe(true);
    expect(s.over?.exported).toBe(true);
    expect(s['Svc.get']?.exported).toBe(true);
    expect(s.plain?.exported).toBe(false);
    expect(s.A?.exported).toBe(false);
  });

  it('extracts imports, re-exports and require()', () => {
    const { imports } = ex.extract(src, 'typescript');
    expect(imports).toEqual([
      { from: './x', names: ['default', 'b', 'D'] },
      { from: 'node:path', names: ['*'] },
      { from: './y', names: ['*'] },
      { from: './q', names: ['q'] },
      { from: 'zz', names: ['*'] },
      { from: 'yy', names: ['s1', 's2'] },
    ]);
  });

  it('folds overloads into one symbol', () => {
    const r = ex.extract(src, 'typescript');
    expect(r.symbols.filter((x) => x.name === 'over')).toHaveLength(1);
    const s = syms(src);
    expect(s.over?.startLine).toBeLessThan(s.over!.endLine);
  });

  it('handles anonymous default exports', () => {
    expect(syms('export default class { a() {} }').default?.kind).toBe('class');
    expect(syms('export default () => 1').default?.kind).toBe('function');
    expect(syms('export default { a: 1 }').default?.kind).toBe('variable');
    const s = syms('const x = 1; export default x;');
    expect(s.x?.exported).toBe(true);
  });

  it('parses JSX and TSX', () => {
    const js = syms('export function App() { return <div className="x">hi</div> }', 'javascript');
    expect(js.App?.kind).toBe('function');
    const tsx = syms(
      'export const Card = ({ title }: { title: string }) => <h1>{title}</h1>;',
      'tsx',
    );
    expect(tsx.Card?.kind).toBe('function');
  });

  it('reports syntax errors so callers can skip half-typed files', () => {
    expect(ex.extract('export function f(a: string { ', 'typescript').hasErrors).toBe(true);
    expect(ex.extract('export const a = 1;', 'typescript').hasErrors).toBe(false);
  });
});

describe('signature hashes', () => {
  const same = (a: string, b: string, name: string) =>
    expect(syms(a)[name]?.signatureHash).toBe(syms(b)[name]?.signatureHash);
  const differ = (a: string, b: string, name: string) =>
    expect(syms(a)[name]?.signatureHash).not.toBe(syms(b)[name]?.signatureHash);

  it('ignore formatting, comments, separators and quote style', () => {
    same(
      'export interface User { id: string; name: string }',
      `export interface User {
        /** the id */
        id: string,
        name: string,
      }`,
      'User',
    );
    same("export type K = 'a' | 'b'", 'export type K = "a" | "b";', 'K');
    same(
      'export function f(a: string, b: number): void { return }',
      'export function f(a: string,\n  b: number,\n): void {\n  // body\n  return;\n}',
      'f',
    );
  });

  it('ignore member order of interfaces and object types', () => {
    same(
      'export interface User { id: string; name: string }',
      'export interface User { name: string; id: string }',
      'User',
    );
    same('export type T = { a: 1; b: 2 }', 'export type T = { b: 2; a: 1 }', 'T');
  });

  it('change when the shape changes', () => {
    differ(
      'export interface User { id: string; name: string }',
      'export interface User { id: string; fullName: string }',
      'User',
    );
    differ('export interface U { id: string }', 'export interface U { id: number }', 'U');
    differ('export interface U { id: string }', 'export interface U { id?: string }', 'U');
    differ('export function f(a: string) {}', 'export function f(a: string, b: string) {}', 'f');
    differ('export function f(): A {}', 'export function f(): B {}', 'f');
    differ('export async function f() {}', 'export function f() {}', 'f');
    differ('export enum E { A, B }', 'export enum E { B, A }', 'E');
  });

  it('count async only when the return type is inferred', () => {
    // A contract cannot write `async` in a declaration (TS1040), and with an
    // explicit return type it does not change what callers get.
    same(
      'export async function getUser(id: string): Promise<User> { return db.get(id) }',
      'export function getUser(id: string): Promise<User>;',
      'getUser',
    );
    same(
      'export const f = async (id: string): Promise<U> => g(id);',
      'export const f = (id: string): Promise<U> => g(id);',
      'f',
    );
    same(
      'export class S { async get(id: string): Promise<U> { return g(id) } }',
      'export class S { get(id: string): Promise<U> { return h(id) } }',
      'S.get',
    );
    same(
      'export class S { get = async (id: string): Promise<U> => g(id) }',
      'export class S { get = (id: string): Promise<U> => g(id) }',
      'S.get',
    );
    // Inferred return type: async turns T into Promise<T> for every caller.
    differ(
      'export async function f(a: string) { return 1 }',
      'export function f(a: string) { return 1 }',
      'f',
    );
    differ('export const f = async () => 1;', 'export const f = () => 1;', 'f');
    differ(
      'export class S { async get() { return 1 } }',
      'export class S { get() { return 1 } }',
      'S.get',
    );
    // Generators always change the type.
    differ(
      'export function* f(): Iterable<number> {}',
      'export function f(): Iterable<number> {}',
      'f',
    );
  });

  it('do not change when only the body changes', () => {
    const a = syms('export function f(a: string): number { return 1 }').f!;
    const b = syms('export function f(a: string): number { return 2 + a.length }').f!;
    expect(a.signatureHash).toBe(b.signatureHash);
    expect(a.bodyHash).not.toBe(b.bodyHash);
  });

  it('track class shape through member signatures, not bodies', () => {
    const v1 = syms('export class S { get(id: string): User { return a } }');
    const v2 = syms('export class S { get(id: string): User { return b } }');
    const v3 = syms('export class S { get(id: number): User { return a } }');
    expect(v1.S?.signatureHash).toBe(v2.S?.signatureHash);
    expect(v1.S?.bodyHash).not.toBe(v2.S?.bodyHash);
    expect(v1.S?.signatureHash).not.toBe(v3.S?.signatureHash);
    expect(v1['S.get']?.signatureHash).not.toBe(v3['S.get']?.signatureHash);
  });

  it('treat an untyped exported constant value as its contract', () => {
    differ("export const API = '/v1'", "export const API = '/v2'", 'API');
    same('let x = 1', 'let x = 2', 'x');
  });

  it('match between a contract file and code declaring the same type', () => {
    const contract = syms(
      'export interface UserDTO { id: string; email: string; createdAt: string }',
    );
    const impl = syms(`
      import { db } from './db';
      // Implementation copy of the contract type
      export interface UserDTO {
        createdAt: string;
        email: string;
        id: string;
      }
      export async function getUser(id: string): Promise<UserDTO> { return db.get(id) }
    `);
    expect(impl.UserDTO?.signatureHash).toBe(contract.UserDTO?.signatureHash);
  });
});

describe('diffSymbols', () => {
  it('classifies added, modified (body vs signature) and removed symbols', () => {
    const before = ex.extract(
      `export function keep() { return 1 }
       export function body() { return 1 }
       export function sig(a: string) {}
       export function gone() {}`,
      'typescript',
    ).symbols;
    const after = ex.extract(
      `export function keep() { return 1 }
       export function body() { return 2 }
       export function sig(a: number) {}
       export function fresh() {}`,
      'typescript',
    ).symbols;
    const d = Object.fromEntries(diffSymbols(before, after).map((c) => [c.name, c]));
    expect(d.keep).toBeUndefined();
    expect(d.body).toMatchObject({ change: 'modified', signatureChanged: false });
    expect(d.sig).toMatchObject({ change: 'modified', signatureChanged: true });
    expect(d.gone).toMatchObject({ change: 'removed', signatureHash: null });
    expect(d.fresh).toMatchObject({ change: 'added', previousSignatureHash: null });
  });

  it('treats making a symbol exported as a signature change', () => {
    const d = diffSymbols(
      ex.extract('function f() {}', 'typescript').symbols,
      ex.extract('export function f() {}', 'typescript').symbols,
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ change: 'modified', signatureChanged: true, exported: true });
  });

  it('is empty for whitespace-only and comment-only edits', () => {
    const d = diffSymbols(
      ex.extract('export function f(a: string) { return a }', 'typescript').symbols,
      ex.extract('// note\nexport function f(a: string) {\n  return a;\n}\n', 'typescript').symbols,
    );
    expect(d).toEqual([]);
  });
});

describe('analyzeFile', () => {
  it('never puts source text in the report', () => {
    const secret = 'SUPER_SECRET_TOKEN_123';
    const { change } = analyzeFile(ex, {
      path: 'src/a.ts',
      status: 'modified',
      before: `export const k = "${secret}";`,
      after: `export const k = "${secret}x"; export function f(p: string) { return "${secret}" }`,
    });
    const wire = JSON.stringify(change);
    expect(wire).not.toContain(secret);
    expect(wire).not.toContain('return');
    expect(change.symbols.map((s) => s.name)).toEqual(['f', 'k']);
  });

  it('covers new, deleted and non-code files', () => {
    expect(
      analyzeFile(ex, { path: 'n.ts', status: 'added', before: null, after: 'export const a = 1' })
        .change.symbols[0],
    ).toMatchObject({ change: 'added' });
    expect(
      analyzeFile(ex, {
        path: 'd.ts',
        status: 'deleted',
        before: 'export const a = 1',
        after: null,
      }).change.symbols[0],
    ).toMatchObject({ change: 'removed' });
    const md = analyzeFile(ex, { path: 'README.md', status: 'modified', before: 'a', after: 'b' });
    expect(md.change.language).toBeNull();
    expect(md.change.symbols).toEqual([]);
  });

  it('skips oversized files', () => {
    const huge = `export const a = 1;\n${'// x\n'.repeat(300_000)}`;
    const r = analyzeFile(ex, { path: 'big.js', status: 'added', before: null, after: huge });
    expect(r.hasErrors).toBe(true);
    expect(r.change.symbols).toEqual([]);
  });
});

describe('prospectiveChanges', () => {
  it('describes a pending edit with before/after signature hashes', () => {
    const before = 'export interface User { id: string; name: string }\nexport function f() {}';
    const after = 'export interface User { id: string; fullName: string }\nexport const g = 1';
    const r = prospectiveChanges(ex, 'src/types.ts', before, after)!;
    const user = r.symbols.find((s) => s.name === 'User')!;
    expect(user.previousSignatureHash).not.toBeNull();
    expect(user.signatureHash).not.toBe(user.previousSignatureHash);
    expect(r.symbols.find((s) => s.name === 'g')?.previousSignatureHash).toBeNull();
    expect(r.removedSymbols).toEqual(['f']);
  });
  it('returns null for files the radar does not analyze', () => {
    expect(prospectiveChanges(ex, 'a.py', 'x', 'y')).toBeNull();
  });
});
