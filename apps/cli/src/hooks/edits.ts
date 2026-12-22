import { Edit, MultiEdit, Write, type EditOp, type EditTool } from './input.js';

/**
 * Reconstruct, locally, what a file will contain after an Edit/Write/MultiEdit
 * tool call, so the radar can compare symbols before and after WITHOUT
 * sending any content anywhere.
 *
 * The rules mirror Claude Code's tools: `old_string` must occur (exactly once
 * unless `replace_all`), and replacements are literal (no `$&` patterns).
 * When the edit would fail in Claude Code too, we return null and let the
 * tool report its own error.
 */
export interface PendingEdit {
  filePath: string;
  /** Content after the edit, or null if it cannot be computed. */
  after: string | null;
}

/** Literal replacement (String.replace would interpret `$` sequences). */
function applyOne(content: string, op: EditOp): string | null {
  if (op.old_string === '') return null;
  const tryApply = (old: string, neu: string): string | null => {
    const first = content.indexOf(old);
    if (first === -1) return null;
    if (op.replace_all) return content.split(old).join(neu);
    if (content.indexOf(old, first + old.length) !== -1) return null; // ambiguous
    return content.slice(0, first) + neu + content.slice(first + old.length);
  };
  const direct = tryApply(op.old_string, op.new_string);
  if (direct !== null) return direct;
  // Files with CRLF endings: the model usually writes `\n` in old_string.
  if (content.includes('\r\n') && !op.old_string.includes('\r')) {
    const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
    return tryApply(crlf(op.old_string), crlf(op.new_string));
  }
  return null;
}

export function applyEdits(content: string, ops: readonly EditOp[]): string | null {
  let current = content;
  for (const op of ops) {
    const next = applyOne(current, op);
    if (next === null) return null;
    current = next;
  }
  return current;
}

/** The target path of an edit tool call, or null if the input is malformed. */
export function editTarget(input: Record<string, unknown>): string | null {
  const fp = input.file_path;
  return typeof fp === 'string' && fp.length > 0 ? fp : null;
}

/**
 * Content after the edit. `before` is the file's current content, or null if
 * it does not exist.
 */
export function contentAfter(
  tool: EditTool,
  input: Record<string, unknown>,
  before: string | null,
): string | null {
  switch (tool) {
    case 'Write': {
      const w = Write.safeParse(input);
      return w.success ? w.data.content : null;
    }
    case 'Edit': {
      const e = Edit.safeParse(input);
      if (!e.success) return null;
      if (before === null) return e.data.old_string === '' ? e.data.new_string : null;
      return applyOne(before, e.data);
    }
    case 'MultiEdit': {
      const m = MultiEdit.safeParse(input);
      if (!m.success || !m.data.edits || m.data.edits.length === 0) return null;
      const ops = m.data.edits;
      if (before === null) {
        // Creating a file: the first edit must have an empty old_string.
        const [first, ...rest] = ops;
        if (!first || first.old_string !== '') return null;
        return applyEdits(first.new_string, rest);
      }
      return applyEdits(before, ops);
    }
  }
}
