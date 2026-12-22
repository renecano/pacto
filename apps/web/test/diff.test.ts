import { describe, expect, it } from 'vitest';
import { diffLines, diffStats, splitLines, toHunks, type DiffLine } from '../src/lib/diff';

function rebuild(lines: DiffLine[], side: 'old' | 'new'): string[] {
  return lines
    .filter((l) => l.op === 'equal' || l.op === (side === 'old' ? 'del' : 'add'))
    .map((l) => l.text);
}

function lcsLength(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] =
        a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
  return dp[a.length]![b.length]!;
}

/** Deterministic PRNG so the property test is reproducible. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('splitLines', () => {
  it('handles CRLF and a trailing newline', () => {
    expect(splitLines('a\r\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('\n')).toEqual(['']);
  });
});

describe('diffLines', () => {
  it('marks an added field in a contract', () => {
    const old = 'interface User {\n  id: string;\n}\n';
    const neu = 'interface User {\n  id: string;\n  email: string;\n}\n';
    const d = diffLines(old, neu);
    expect(d.map((l) => l.op)).toEqual(['equal', 'equal', 'add', 'equal']);
    expect(d[2]).toEqual({ op: 'add', text: '  email: string;', oldNo: null, newNo: 3 });
    expect(d[3]).toEqual({ op: 'equal', text: '}', oldNo: 3, newNo: 4 });
    expect(diffStats(d)).toEqual({ added: 1, removed: 0 });
  });

  it('handles empty sides and identical inputs', () => {
    expect(diffLines('', 'a\nb').map((l) => l.op)).toEqual(['add', 'add']);
    expect(diffLines('a\nb', '').map((l) => l.op)).toEqual(['del', 'del']);
    expect(diffStats(diffLines('x\ny', 'x\ny'))).toEqual({ added: 0, removed: 0 });
  });

  it('is a minimal edit script that rebuilds both sides (property test)', () => {
    const rand = prng(42);
    const alphabet = ['a', 'b', 'c', 'd'];
    for (let iter = 0; iter < 300; iter++) {
      const gen = () =>
        Array.from({ length: Math.floor(rand() * 12) }, () => alphabet[Math.floor(rand() * 4)]!);
      const a = gen();
      const b = gen();
      const d = diffLines(a.join('\n'), b.join('\n'));
      expect(rebuild(d, 'old')).toEqual(a);
      expect(rebuild(d, 'new')).toEqual(b);
      const { added, removed } = diffStats(d);
      const lcs = lcsLength(a, b);
      expect(added + removed).toBe(a.length - lcs + (b.length - lcs));
      // Line numbers are consecutive on each side.
      expect(d.filter((l) => l.oldNo !== null).map((l) => l.oldNo)).toEqual(a.map((_, i) => i + 1));
      expect(d.filter((l) => l.newNo !== null).map((l) => l.newNo)).toEqual(b.map((_, i) => i + 1));
    }
  });

  it('is fast enough for a large contract', () => {
    const a = Array.from({ length: 4000 }, (_, i) => `line ${i}`);
    const b = a.slice();
    b.splice(1000, 5, 'changed');
    b.splice(3000, 0, 'inserted');
    const t = performance.now();
    const d = diffLines(a.join('\n'), b.join('\n'));
    expect(performance.now() - t).toBeLessThan(1000);
    expect(diffStats(d)).toEqual({ added: 2, removed: 5 });
  });
});

describe('toHunks', () => {
  it('groups changes with context and merges nearby ones', () => {
    const a = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const b = a.slice();
    b[5] = 'X';
    b[8] = 'Y';
    b[25] = 'Z';
    const hunks = toHunks(diffLines(a.join('\n'), b.join('\n')), 2);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]!.oldStart).toBe(4);
    expect(hunks[0]!.lines.filter((l) => l.op !== 'equal')).toHaveLength(4);
    expect(hunks[1]!.newStart).toBe(24);
    expect(toHunks(diffLines('a', 'a'))).toEqual([]);
  });
});
