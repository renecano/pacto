import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyChunks,
  parsePatch,
  patchEffects,
  patchPaths,
  seekSequence,
  type PatchHunk,
  type UpdateMode,
} from '../src/hooks/apply-patch.js';

const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;

function updateChunks(patch: string) {
  const hunks = parsePatch(patch);
  const h = hunks?.[0];
  if (!h || h.kind !== 'update') throw new Error('expected one update hunk');
  return h.chunks;
}

describe("Codex's own apply_patch tests, ported", () => {
  it('parses every hunk kind (parser.rs test_parse_patch)', () => {
    expect(parsePatch('bad')).toBeNull();
    expect(parsePatch('*** Begin Patch\nbad')).toBeNull();
    expect(parsePatch('*** Begin Patch\n*** Update File: test.py\n*** End Patch')).toBeNull();
    expect(parsePatch('*** Begin Patch\n*** End Patch')).toEqual([]);
    expect(
      parsePatch(
        wrap(
          [
            '*** Add File: path/add.py',
            '+abc',
            '+def',
            '*** Delete File: path/delete.py',
            '*** Update File: path/update.py',
            '*** Move to: path/update2.py',
            '@@ def f():',
            '-    pass',
            '+    return 123',
          ].join('\n'),
        ),
      ),
    ).toEqual<PatchHunk[]>([
      { kind: 'add', path: 'path/add.py', contents: 'abc\ndef\n' },
      { kind: 'delete', path: 'path/delete.py' },
      {
        kind: 'update',
        path: 'path/update.py',
        movePath: 'path/update2.py',
        chunks: [
          {
            changeContext: 'def f():',
            oldLines: ['    pass'],
            newLines: ['    return 123'],
            contextLineIndices: [],
            isEndOfFile: false,
          },
        ],
      },
    ]);
  });

  it('accepts a first chunk without @@ and records context lines', () => {
    expect(updateChunks(wrap('*** Update File: file2.py\n import foo\n+bar'))).toEqual([
      {
        changeContext: null,
        oldLines: ['import foo'],
        newLines: ['import foo', 'bar'],
        contextLineIndices: [[0, 0]],
        isEndOfFile: false,
      },
    ]);
  });

  it('accepts the heredoc wrapper of lenient mode', () => {
    const inner = wrap('*** Add File: a.txt\n+hi');
    expect(parsePatch(`<<'EOF'\n${inner}\nEOF\n`)).toEqual([
      { kind: 'add', path: 'a.txt', contents: 'hi\n' },
    ]);
    expect(parsePatch(`<<EOF\n${inner}\nEOF`)).not.toBeNull();
  });

  it('applies chunks like file_update_tests.rs', () => {
    const cases: [string, string, string][] = [
      [
        'foo\nbar\nbaz\nqux\n',
        '@@\n foo\n-bar\n+BAR\n@@\n baz\n-qux\n+QUX',
        'foo\nBAR\nbaz\nQUX\n',
      ],
      ['foo\nbar\nbaz\n', '@@\n-foo\n+FOO\n bar\n', 'FOO\nbar\nbaz\n'],
      ['foo\nbar\nbaz\n', '@@\n foo\n bar\n-baz\n+BAZ\n', 'foo\nbar\nBAZ\n'],
      ['foo\nbar\nbaz\n', '@@\n+quux\n*** End of File\n', 'foo\nbar\nbaz\nquux\n'],
      [
        'a\nb\nc\nd\ne\nf\n',
        '@@\n a\n-b\n+B\n@@\n d\n-e\n+E\n@@\n f\n+g\n*** End of File',
        'a\nB\nc\nd\nE\nf\ng\n',
      ],
    ];
    for (const [before, body, after] of cases) {
      expect(applyChunks(before, updateChunks(wrap(`*** Update File: x\n${body}`)))).toBe(after);
    }
  });

  it('keeps CRLF endings and gives inserted lines the file style', () => {
    const chunks = updateChunks(wrap('*** Update File: x\n@@\n a\n-b\n+B\n+C'));
    expect(applyChunks('a\r\nb\r\nc\r\n', chunks)).toBe('a\r\nB\r\nC\r\nc\r\n');
  });

  it('matches context with decreasing strictness (seek_sequence.rs)', () => {
    expect(seekSequence(['a  ', 'b'], ['a', 'b'], 0, false)).toBe(0); // trailing whitespace
    expect(seekSequence(['  a', 'b'], ['a', 'b'], 0, false)).toBe(0); // both sides
    expect(seekSequence(['x — y'], ['x - y'], 0, false)).toBe(0); // typographic dash
    expect(seekSequence(['a'], ['a', 'b'], 0, false)).toBeNull();
    expect(seekSequence(['a', 'b', 'a'], ['a'], 0, true)).toBe(2); // eof prefers the end
  });

  it('returns null where Codex fails to apply', () => {
    expect(
      applyChunks('foo\n', updateChunks(wrap('*** Update File: x\n@@\n-nope\n+x'))),
    ).toBeNull();
    expect(
      applyChunks('foo\n', updateChunks(wrap('*** Update File: x\n@@ missing()\n-foo\n+x'))),
    ).toBeNull();
  });
});

describe('patch effects', () => {
  it('follows several hunks on the same file, deletes and moves', () => {
    const hunks = parsePatch(
      wrap(
        [
          '*** Update File: a.ts',
          '@@',
          '-one',
          '+uno',
          '*** Update File: a.ts',
          '@@',
          '-two',
          '+dos',
          '*** Delete File: b.ts',
          '*** Update File: c.ts',
          '*** Move to: d.ts',
          '@@',
          '-x',
          '+y',
        ].join('\n'),
      ),
    )!;
    const files: Record<string, string> = { 'a.ts': 'one\ntwo\n', 'b.ts': 'b\n', 'c.ts': 'x\n' };
    const effects = patchEffects(hunks, (p) => files[p] ?? null);
    expect(effects).toEqual([
      { path: 'a.ts', before: 'one\ntwo\n', after: 'uno\ndos\n' },
      { path: 'b.ts', before: 'b\n', after: '' },
      { path: 'c.ts', before: 'x\n', after: '' },
      { path: 'd.ts', before: null, after: 'y\n' },
    ]);
    expect(patchPaths(hunks)).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts']);
  });

  it('marks a file it cannot compute as unknown, not as empty', () => {
    const hunks = parsePatch(wrap('*** Update File: a.ts\n@@\n-zzz\n+y'))!;
    expect(patchEffects(hunks, () => 'a\n')).toEqual([
      { path: 'a.ts', before: 'a\n', after: null },
    ]);
  });
});

interface CorpusCase {
  name: string;
  files: Record<string, string>;
  patch: string;
  results: Record<UpdateMode, Record<string, string | null> | null>;
}

const corpus = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'codex-apply-patch.json'), 'utf8'),
) as { generatedBy: string; cases: CorpusCase[] };

describe(`agrees byte for byte with Codex's own applier (${corpus.generatedBy})`, () => {
  it('has a real corpus, with patches Codex accepted and rejected', () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(300);
    const rejected = corpus.cases.filter((c) => c.results.lf === null).length;
    expect(rejected).toBeGreaterThan(10);
    expect(corpus.cases.length - rejected).toBeGreaterThan(250);
    // The two modes really differ on this corpus (CRLF files, fuzzy context).
    const differ = corpus.cases.filter(
      (c) => JSON.stringify(c.results.lf) !== JSON.stringify(c.results.preserve),
    ).length;
    expect(differ).toBeGreaterThan(20);
  });

  for (const mode of ['lf', 'preserve'] as const) {
    it.each(corpus.cases.map((c) => [c.name, c] as const))(`${mode} mode, %s`, (_name, c) => {
      const expected = c.results[mode];
      const hunks = parsePatch(c.patch);
      const effects = hunks ? patchEffects(hunks, (p) => c.files[p] ?? null, mode) : null;
      if (expected === null) {
        // Codex rejected it: we must not claim to know the result.
        const knowsEverything = effects !== null && effects.every((e) => e.after !== null);
        expect(knowsEverything).toBe(false);
        return;
      }
      expect(effects).not.toBeNull();
      // Deleted files are null for Codex and '' for us; an empty file is "deleted" on both sides.
      const asDeleted = (v: string | null | undefined) =>
        v === '' || v === null || v === undefined ? null : v;
      const ours: Record<string, string | null> = {};
      for (const [p, v] of Object.entries(c.files)) ours[p] = v;
      for (const e of effects!) ours[e.path] = asDeleted(e.after);
      const theirs: Record<string, string | null> = {};
      for (const [p, v] of Object.entries(expected)) theirs[p] = asDeleted(v);
      for (const p of Object.keys(ours)) theirs[p] ??= null;
      for (const p of Object.keys(theirs)) ours[p] ??= null;
      expect(ours).toEqual(theirs);
    });
  }
});
