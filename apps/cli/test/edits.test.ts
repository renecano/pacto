import { describe, expect, it } from 'vitest';
import { applyEdits, contentAfter } from '../src/hooks/edits.js';

const src = 'export function a(x: string) {}\nexport function b(x: string) {}\n';

describe('contentAfter', () => {
  it('Write returns the new content, whether or not the file exists', () => {
    expect(contentAfter('Write', { file_path: '/r/a.ts', content: 'x' }, null)).toBe('x');
    expect(contentAfter('Write', { file_path: '/r/a.ts', content: 'y' }, 'old')).toBe('y');
  });

  it('Edit replaces exactly one occurrence', () => {
    const out = contentAfter(
      'Edit',
      {
        file_path: '/r/a.ts',
        old_string: 'function a(x: string)',
        new_string: 'function a(x: number)',
      },
      src,
    );
    expect(out).toBe('export function a(x: number) {}\nexport function b(x: string) {}\n');
  });

  it('Edit with an ambiguous old_string and no replace_all fails like Claude Code does', () => {
    expect(
      contentAfter(
        'Edit',
        { file_path: '/r/a.ts', old_string: 'x: string', new_string: 'x: number' },
        src,
      ),
    ).toBeNull();
  });

  it('Edit honors replace_all', () => {
    const out = contentAfter(
      'Edit',
      { file_path: '/r/a.ts', old_string: 'x: string', new_string: 'x: number', replace_all: true },
      src,
    );
    expect(out).toBe('export function a(x: number) {}\nexport function b(x: number) {}\n');
  });

  it('replacements are literal: $& and $1 are not regex patterns', () => {
    const out = contentAfter(
      'Edit',
      { file_path: '/r/a.ts', old_string: 'a(x: string)', new_string: "a(x = '$&$1$$')" },
      src,
    );
    expect(out).toContain("a(x = '$&$1$$')");
  });

  it('Edit whose old_string is missing returns null (the tool will report the error)', () => {
    expect(
      contentAfter('Edit', { file_path: '/r/a.ts', old_string: 'nope', new_string: 'x' }, src),
    ).toBeNull();
  });

  it('Edit on a missing file only works as a creation (empty old_string)', () => {
    expect(
      contentAfter('Edit', { file_path: '/r/n.ts', old_string: '', new_string: 'new' }, null),
    ).toBe('new');
    expect(
      contentAfter('Edit', { file_path: '/r/n.ts', old_string: 'a', new_string: 'b' }, null),
    ).toBeNull();
  });

  it('Edit matches LF old_string against a CRLF file and keeps CRLF', () => {
    const crlf = 'export function a(x: string) {\r\n  return x;\r\n}\r\n';
    const out = contentAfter(
      'Edit',
      { file_path: '/r/a.ts', old_string: '{\n  return x;', new_string: '{\n  return x + x;' },
      crlf,
    );
    expect(out).toBe('export function a(x: string) {\r\n  return x + x;\r\n}\r\n');
  });

  it('MultiEdit applies edits in order, each on the result of the previous one', () => {
    const out = contentAfter(
      'MultiEdit',
      {
        file_path: '/r/a.ts',
        edits: [
          { old_string: 'x: string', new_string: 'x: number', replace_all: true },
          { old_string: 'function a(x: number)', new_string: 'function a(x: number, y: number)' },
        ],
      },
      src,
    );
    expect(out).toBe(
      'export function a(x: number, y: number) {}\nexport function b(x: number) {}\n',
    );
  });

  it('MultiEdit fails as a whole if any edit fails', () => {
    expect(
      contentAfter(
        'MultiEdit',
        {
          file_path: '/r/a.ts',
          edits: [
            { old_string: 'a(', new_string: 'z(' },
            { old_string: 'missing', new_string: '' },
          ],
        },
        src,
      ),
    ).toBeNull();
  });

  it('MultiEdit without edits[] or with a malformed edit is handled defensively', () => {
    expect(contentAfter('MultiEdit', { file_path: '/r/a.ts' }, src)).toBeNull();
    expect(contentAfter('MultiEdit', { file_path: '/r/a.ts', edits: [] }, src)).toBeNull();
    expect(
      contentAfter('MultiEdit', { file_path: '/r/a.ts', edits: [{ old: 'x' }] }, src),
    ).toBeNull();
    expect(contentAfter('MultiEdit', { file_path: '/r/a.ts', edits: 'nope' }, src)).toBeNull();
  });

  it('MultiEdit can create a file when the first edit has an empty old_string', () => {
    expect(
      contentAfter(
        'MultiEdit',
        {
          file_path: '/r/n.ts',
          edits: [
            { old_string: '', new_string: 'let a = 1;' },
            { old_string: '1', new_string: '2' },
          ],
        },
        null,
      ),
    ).toBe('let a = 2;');
  });

  it('applyEdits refuses an empty old_string on an existing file', () => {
    expect(applyEdits('abc', [{ old_string: '', new_string: 'x' }])).toBeNull();
  });
});
