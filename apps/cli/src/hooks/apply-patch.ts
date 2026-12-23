/**
 * Codex's `apply_patch` format, parsed and applied locally so the radar can
 * compare a file's symbols before and after a Codex edit WITHOUT sending any
 * content anywhere (the same job `edits.ts` does for Claude Code's tools).
 *
 * A faithful port of codex-rs/apply-patch as released in Codex 0.156.0
 * (openai/codex tag rust-v0.156.0): `parser.rs` and `streaming_parser.rs` for
 * the grammar (lenient mode, as Codex runs it), `seek_sequence.rs` for
 * locating context with decreasing strictness, and `file_update.rs` +
 * `text_file.rs` for applying chunks. When Codex would reject the patch, we
 * return null and let Codex report its own error.
 *
 * Codex has two update modes and we port both: `lf` (the release default:
 * touched lines are rewritten with LF and replaced whole, context included)
 * and `preserve` (CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS=1, the only mode on
 * Codex's main branch: every line keeps its ending and context lines keep the
 * file's text). test/codex-apply-patch.test.ts checks both against Codex's
 * own binary.
 *
 * Grammar (Lark, from parser.rs):
 *   start: begin_patch environment_id? hunk+ end_patch
 *   add_hunk: "*** Add File: " filename LF add_line+
 *   delete_hunk: "*** Delete File: " filename LF
 *   update_hunk: "*** Update File: " filename LF change_move? change?
 *   change_move: "*** Move to: " filename LF
 *   change: (change_context | change_line)+ eof_line?
 *   change_context: ("@@" | "@@ " /(.+)/) LF
 *   change_line: ("+" | "-" | " ") /(.+)/ LF
 *   eof_line: "*** End of File" LF
 */

const BEGIN_PATCH = '*** Begin Patch';
const END_PATCH = '*** End Patch';
const ENVIRONMENT_ID = '*** Environment ID: ';
const ADD_FILE = '*** Add File: ';
const DELETE_FILE = '*** Delete File: ';
const UPDATE_FILE = '*** Update File: ';
const MOVE_TO = '*** Move to: ';
const EOF_MARKER = '*** End of File';
const CHANGE_CONTEXT = '@@ ';
const EMPTY_CHANGE_CONTEXT = '@@';

export interface UpdateChunk {
  /** One line used to narrow down where the chunk applies (a signature, usually). */
  changeContext: string | null;
  oldLines: string[];
  newLines: string[];
  /** Index pairs of lines parsed as context (` ` lines), kept as they are in the file. */
  contextLineIndices: [number, number][];
  /** `old_lines` must match at the end of the file. */
  isEndOfFile: boolean;
}

export type PatchHunk =
  | { kind: 'add'; path: string; contents: string }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; movePath: string | null; chunks: UpdateChunk[] };

class PatchError extends Error {}

export type UpdateMode = 'lf' | 'preserve';

/** The mode Codex applies patches with, read the way Codex reads it. */
export function updateModeFromEnv(env: NodeJS.ProcessEnv = process.env): UpdateMode {
  return env.CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS === '1' ? 'preserve' : 'lf';
}

function emptyChunk(changeContext: string | null = null): UpdateChunk {
  return { changeContext, oldLines: [], newLines: [], contextLineIndices: [], isEndOfFile: false };
}

function pushContextLine(chunk: UpdateChunk, line: string): void {
  chunk.contextLineIndices.push([chunk.oldLines.length, chunk.newLines.length]);
  chunk.oldLines.push(line);
  chunk.newLines.push(line);
}

/** Rust's `str::lines`: split on `\n`, drop one trailing `\r` per line, no final empty line. */
function rustLines(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

function checkBoundariesStrict(lines: string[]): boolean {
  const first = lines[0]?.trim();
  const last = lines[lines.length - 1]?.trim();
  return first === BEGIN_PATCH && last === END_PATCH;
}

/** Lenient mode: also accept a patch wrapped in a `<<'EOF' … EOF` heredoc. */
function patchLines(text: string): string[] | null {
  const lines = rustLines(text.trim());
  if (checkBoundariesStrict(lines)) return lines;
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (
    lines.length >= 4 &&
    (first === '<<EOF' || first === "<<'EOF'" || first === '<<"EOF"') &&
    last !== undefined &&
    last.endsWith('EOF')
  ) {
    const inner = lines.slice(1, -1);
    if (checkBoundariesStrict(inner)) return inner;
  }
  return null;
}

type Mode = 'notStarted' | 'startedPatch' | 'addFile' | 'deleteFile' | 'updateFile' | 'ended';

class Parser {
  mode: Mode = 'notStarted';
  hunks: PatchHunk[] = [];
  private environmentId: string | null = null;

  private lastUpdate(): Extract<PatchHunk, { kind: 'update' }> | null {
    const last = this.hunks[this.hunks.length - 1];
    return last && last.kind === 'update' ? last : null;
  }

  private ensureUpdateHunkNotEmpty(): void {
    const last = this.lastUpdate();
    if (!last) return;
    if (last.chunks.length === 0 && this.mode === 'updateFile') {
      throw new PatchError(`Update file hunk for path '${last.path}' is empty`);
    }
    const tail = last.chunks[last.chunks.length - 1];
    if (tail && tail.oldLines.length === 0 && tail.newLines.length === 0) {
      throw new PatchError('Update hunk does not contain any lines');
    }
  }

  /** Hunk headers and the end marker; true if `trimmed` was one of them. */
  private headers(trimmed: string): boolean {
    if (this.mode === 'startedPatch' && trimmed.startsWith(ENVIRONMENT_ID)) {
      const id = trimmed.slice(ENVIRONMENT_ID.length).trim();
      if (this.environmentId !== null || id === '') throw new PatchError('bad environment id');
      this.environmentId = id;
      return true;
    }
    if (trimmed === END_PATCH) {
      this.ensureUpdateHunkNotEmpty();
      this.mode = 'ended';
      return true;
    }
    if (trimmed.startsWith(ADD_FILE)) {
      this.ensureUpdateHunkNotEmpty();
      this.hunks.push({ kind: 'add', path: trimmed.slice(ADD_FILE.length), contents: '' });
      this.mode = 'addFile';
      return true;
    }
    if (trimmed.startsWith(DELETE_FILE)) {
      this.ensureUpdateHunkNotEmpty();
      this.hunks.push({ kind: 'delete', path: trimmed.slice(DELETE_FILE.length) });
      this.mode = 'deleteFile';
      return true;
    }
    if (trimmed.startsWith(UPDATE_FILE)) {
      this.ensureUpdateHunkNotEmpty();
      this.hunks.push({
        kind: 'update',
        path: trimmed.slice(UPDATE_FILE.length),
        movePath: null,
        chunks: [],
      });
      this.mode = 'updateFile';
      return true;
    }
    return false;
  }

  line(line: string): void {
    const trimmed = line.trim();
    switch (this.mode) {
      case 'notStarted':
        if (trimmed === BEGIN_PATCH) {
          this.mode = 'startedPatch';
          return;
        }
        throw new PatchError("The first line of the patch must be '*** Begin Patch'");
      case 'startedPatch':
      case 'deleteFile':
        if (this.headers(trimmed)) return;
        throw new PatchError(`'${trimmed}' is not a valid hunk header`);
      case 'addFile': {
        if (this.headers(trimmed)) return;
        const last = this.hunks[this.hunks.length - 1];
        if (line.startsWith('+') && last?.kind === 'add') {
          last.contents += `${line.slice(1)}\n`;
          return;
        }
        throw new PatchError(`'${trimmed}' is not a valid hunk header`);
      }
      case 'updateFile':
        this.updateLine(line);
        return;
      case 'ended':
        if (trimmed === '') return;
        throw new PatchError("The last line of the patch must be '*** End Patch'");
    }
  }

  private updateLine(line: string): void {
    const updateLine = line.trimEnd();
    if (this.headers(updateLine)) return;
    const hunk = this.lastUpdate();
    if (!hunk) throw new PatchError('update line outside an update hunk');
    const { chunks } = hunk;
    const tail = (): UpdateChunk | undefined => chunks[chunks.length - 1];

    if (tail()?.isEndOfFile) {
      if (updateLine === '') return;
      if (updateLine !== EMPTY_CHANGE_CONTEXT && !updateLine.startsWith(CHANGE_CONTEXT)) {
        throw new PatchError('Expected update hunk to start with a @@ context marker');
      }
    }
    if (chunks.length === 0 && hunk.movePath === null && updateLine.startsWith(MOVE_TO)) {
      hunk.movePath = updateLine.slice(MOVE_TO.length);
      return;
    }
    const isContextMarker =
      updateLine === EMPTY_CHANGE_CONTEXT || updateLine.startsWith(CHANGE_CONTEXT);
    const t = tail();
    if (isContextMarker && t && t.oldLines.length === 0 && t.newLines.length === 0) {
      throw new PatchError('Unexpected line found in update hunk');
    }
    if (updateLine === EMPTY_CHANGE_CONTEXT) {
      chunks.push(emptyChunk());
      return;
    }
    if (updateLine.startsWith(CHANGE_CONTEXT)) {
      chunks.push(emptyChunk(updateLine.slice(CHANGE_CONTEXT.length)));
      return;
    }
    if (updateLine === EOF_MARKER) {
      const last = tail();
      if (last && last.oldLines.length === 0 && last.newLines.length === 0) {
        throw new PatchError('Update hunk does not contain any lines');
      }
      if (last) last.isEndOfFile = true;
      return;
    }
    const current = (): UpdateChunk => {
      if (chunks.length === 0) chunks.push(emptyChunk());
      return chunks[chunks.length - 1]!;
    };
    if (line === '') {
      pushContextLine(current(), '');
      return;
    }
    if (line.startsWith(' ')) {
      pushContextLine(current(), line.slice(1));
      return;
    }
    if (line.startsWith('+')) {
      current().newLines.push(line.slice(1));
      return;
    }
    if (line.startsWith('-')) {
      current().oldLines.push(line.slice(1));
      return;
    }
    throw new PatchError('Unexpected line found in update hunk');
  }

  finish(): PatchHunk[] {
    if (this.mode !== 'ended') {
      throw new PatchError("The last line of the patch must be '*** End Patch'");
    }
    return this.hunks;
  }
}

/** The hunks of a Codex patch, or null if Codex would reject it. */
export function parsePatch(text: string): PatchHunk[] | null {
  const lines = patchLines(text);
  if (!lines) return null;
  const parser = new Parser();
  try {
    for (const l of lines) parser.line(l.endsWith('\r') ? l.slice(0, -1) : l);
    return parser.finish();
  } catch (err) {
    if (err instanceof PatchError) return null;
    throw err;
  }
}

// ------------------------------------------------------------ applying

const DASHES = /[\u2010-\u2015\u2212]/g;
const SINGLE_QUOTES = /[\u2018-\u201B]/g;
const DOUBLE_QUOTES = /[\u201C-\u201F]/g;
const ODD_SPACES = /[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g;

function normalise(s: string): string {
  return s
    .trim()
    .replace(DASHES, '-')
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, '"')
    .replace(ODD_SPACES, ' ');
}

/** Rust's `trim_end` / `trim` on Unicode whitespace match JS's. */
const PASSES: ((a: string, b: string) => boolean)[] = [
  (a, b) => a === b,
  (a, b) => a.trimEnd() === b.trimEnd(),
  (a, b) => a.trim() === b.trim(),
  (a, b) => normalise(a) === normalise(b),
];

/** Where `pattern` starts in `lines` at or after `start` (seek_sequence.rs). */
export function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof: boolean,
  mode: UpdateMode = 'preserve',
): number | null {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return null;
  const eofStart = lines.length - pattern.length;
  const searchStart = eof ? (mode === 'lf' ? eofStart : Math.max(eofStart, start)) : start;
  const lastStart = lines.length - pattern.length;
  for (const same of PASSES) {
    for (let i = searchStart; i <= lastStart; i++) {
      let ok = true;
      for (let p = 0; p < pattern.length; p++) {
        if (!same(lines[i + p]!, pattern[p]!)) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
  }
  return null;
}

type Replacement = [start: number, oldLen: number, newLines: string[]];

function computeReplacements(
  original: readonly string[],
  chunks: readonly UpdateChunk[],
  mode: UpdateMode,
) {
  const replacements: Replacement[] = [];
  let lineIndex = 0;
  for (const chunk of chunks) {
    if (chunk.changeContext !== null) {
      const idx = seekSequence(original, [chunk.changeContext], lineIndex, false, mode);
      if (idx === null) return null;
      lineIndex = idx + 1;
    }
    if (chunk.oldLines.length === 0) {
      const insertAt =
        mode === 'lf' && original[original.length - 1] === ''
          ? original.length - 1
          : original.length;
      replacements.push([insertAt, 0, [...chunk.newLines]]);
      continue;
    }
    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(original, pattern, lineIndex, chunk.isEndOfFile, mode);
    if (found === null && pattern[pattern.length - 1] === '') {
      // A trailing empty line stands for the file's final newline.
      pattern = pattern.slice(0, -1);
      if (newSlice[newSlice.length - 1] === '') newSlice = newSlice.slice(0, -1);
      found = seekSequence(original, pattern, lineIndex, chunk.isEndOfFile, mode);
    }
    if (found === null) return null;
    if (mode === 'lf') {
      replacements.push([found, pattern.length, [...newSlice]]);
      lineIndex = found + pattern.length;
      continue;
    }
    let oldStart = 0;
    let newStart = 0;
    for (const [oldCtx, newCtx] of chunk.contextLineIndices) {
      if (oldCtx >= pattern.length || newCtx >= newSlice.length) break;
      if (oldStart !== oldCtx || newStart !== newCtx) {
        replacements.push([found + oldStart, oldCtx - oldStart, newSlice.slice(newStart, newCtx)]);
      }
      oldStart = oldCtx + 1;
      newStart = newCtx + 1;
    }
    if (oldStart !== pattern.length || newStart !== newSlice.length) {
      replacements.push([found + oldStart, pattern.length - oldStart, newSlice.slice(newStart)]);
    }
    lineIndex = found + pattern.length;
  }
  return replacements.sort((a, b) => a[0] - b[0]);
}

interface SourceLine {
  text: string;
  ending: string | null;
}

/** Split keeping each line's ending (text_file.rs). */
function parseSource(contents: string): { lines: SourceLine[]; preferred: string } {
  const lines: SourceLine[] = [];
  let preferred: string | null = null;
  let lineStart = 0;
  let i = 0;
  while (i < contents.length) {
    const c = contents[i];
    let ending: string | null = null;
    if (c === '\r') ending = contents[i + 1] === '\n' ? '\r\n' : '\r';
    else if (c === '\n') ending = '\n';
    if (ending === null) {
      i++;
      continue;
    }
    preferred ??= ending;
    lines.push({ text: contents.slice(lineStart, i), ending });
    i += ending.length;
    lineStart = i;
  }
  if (lineStart < contents.length) lines.push({ text: contents.slice(lineStart), ending: null });
  return { lines, preferred: preferred ?? '\n' };
}

/** `lf` mode: split on LF only (lines keep any CR), replace whole blocks, end with LF. */
function applyChunksLf(original: string, chunks: readonly UpdateChunk[]): string | null {
  const lines = original.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const replacements = computeReplacements(lines, chunks, 'lf');
  if (!replacements) return null;
  // Descending order, so earlier replacements do not shift later ones.
  for (const [start, oldLen, segment] of [...replacements].reverse()) {
    lines.splice(start, Math.min(oldLen, Math.max(0, lines.length - start)), ...segment);
  }
  if (lines[lines.length - 1] !== '') lines.push('');
  return lines.join('\n');
}

/** The file after an update hunk's chunks, or null if Codex would fail to apply them. */
export function applyChunks(
  original: string,
  chunks: readonly UpdateChunk[],
  mode: UpdateMode = 'preserve',
): string | null {
  if (mode === 'lf') return applyChunksLf(original, chunks);
  const { lines, preferred } = parseSource(original);
  const replacements = computeReplacements(
    lines.map((l) => l.text),
    chunks,
    'preserve',
  );
  if (!replacements) return null;
  const out: SourceLine[] = [];
  let index = 0;
  for (const [start, oldLen, segment] of replacements) {
    if (start < index) return null; // overlapping chunks: Codex asserts this never happens
    out.push(...lines.slice(index, start));
    out.push(...segment.map((text) => ({ text, ending: preferred })));
    index = start + oldLen;
  }
  out.push(...lines.slice(index));
  // Updates have historically ended every line, including the last one.
  return out.map((l) => l.text + (l.ending ?? preferred)).join('');
}

export interface PatchFileEffect {
  /** Path as written in the patch (relative to the session's cwd, or absolute). */
  path: string;
  /** Content before the patch (null: the file does not exist or could not be read). */
  before: string | null;
  /** Content after the patch: '' for a deleted file, null if it cannot be computed. */
  after: string | null;
}

/**
 * Every file a patch touches, with its content before and after. Hunks apply
 * in order over a virtual view of the files, so a patch that updates the same
 * file twice, or moves it, is followed exactly. A move yields the source (as
 * deleted) and the destination.
 */
export function patchEffects(
  hunks: readonly PatchHunk[],
  read: (path: string) => string | null,
  mode: UpdateMode = 'lf',
): PatchFileEffect[] {
  const current = new Map<string, string | null>();
  const original = new Map<string, string | null>();
  const unknown = new Set<string>();
  const get = (p: string): string | null => {
    if (!original.has(p)) original.set(p, read(p));
    return current.has(p) ? current.get(p)! : original.get(p)!;
  };
  const set = (p: string, content: string | null) => {
    if (!original.has(p)) original.set(p, read(p));
    current.set(p, content);
  };
  for (const h of hunks) {
    if (h.kind === 'add') {
      set(h.path, h.contents);
      unknown.delete(h.path);
    } else if (h.kind === 'delete') {
      set(h.path, '');
      unknown.delete(h.path);
    } else {
      const base = get(h.path);
      const next = base === null || unknown.has(h.path) ? null : applyChunks(base, h.chunks, mode);
      if (next === null) unknown.add(h.path);
      if (h.movePath !== null && h.movePath !== h.path) {
        set(h.path, '');
        set(h.movePath, next);
        if (next === null) unknown.add(h.movePath);
      } else {
        set(h.path, next);
      }
    }
  }
  return [...current.keys()].map((path) => ({
    path,
    before: original.get(path) ?? null,
    after: unknown.has(path) ? null : (current.get(path) ?? null),
  }));
}

/** Paths a patch touches (sources and move destinations), in order. */
export function patchPaths(hunks: readonly PatchHunk[]): string[] {
  const seen = new Set<string>();
  for (const h of hunks) {
    seen.add(h.path);
    if (h.kind === 'update' && h.movePath) seen.add(h.movePath);
  }
  return [...seen];
}
