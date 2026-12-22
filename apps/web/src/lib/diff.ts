/**
 * Line diff (Myers' O(ND) algorithm) used to review contract proposals and to
 * compare contract versions. Contracts are small text artifacts (at most
 * 200 000 chars), so a direct implementation is enough and avoids a
 * dependency.
 */

export type DiffOp = 'equal' | 'add' | 'del';

export interface DiffLine {
  op: DiffOp;
  text: string;
  /** 1-based line number in the old text (null for added lines). */
  oldNo: number | null;
  /** 1-based line number in the new text (null for removed lines). */
  newNo: number | null;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffStats {
  added: number;
  removed: number;
}

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  // A trailing newline does not create an extra empty line.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Edit script between two line arrays, as aligned lines. */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);

  // Common prefix and suffix are trimmed first: proposals usually touch a few lines.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++)
    out.push({ op: 'equal', text: a[i]!, oldNo: i + 1, newNo: i + 1 });
  const middle = myers(a.slice(start, endA), b.slice(start, endB));
  let oi = start;
  let ni = start;
  for (const op of middle) {
    if (op === 'equal') {
      out.push({ op, text: a[oi]!, oldNo: oi + 1, newNo: ni + 1 });
      oi++;
      ni++;
    } else if (op === 'del') {
      out.push({ op, text: a[oi]!, oldNo: oi + 1, newNo: null });
      oi++;
    } else {
      out.push({ op, text: b[ni]!, oldNo: null, newNo: ni + 1 });
      ni++;
    }
  }
  for (let i = endA; i < a.length; i++) {
    out.push({ op: 'equal', text: a[i]!, oldNo: i + 1, newNo: ni + 1 + (i - endA) });
  }
  return out;
}

/** Myers' shortest edit script; returns one op per output line. */
function myers(a: readonly string[], b: readonly string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return Array<DiffOp>(m).fill('add');
  if (m === 0) return Array<DiffOp>(n).fill('del');
  const max = n + m;
  const offset = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!;
      else x = v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
    v = next;
  }
  trace.push(v);

  // Backtrack through the saved frontiers to recover the path.
  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0; d--) {
    const vd = trace[d]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && vd[offset + k - 1]! < vd[offset + k + 1]!)) prevK = k + 1;
    else prevK = k - 1;
    const prevX = d === 0 ? 0 : vd[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push('equal');
      x--;
      y--;
    }
    if (d === 0) break;
    if (x === prevX) {
      ops.push('add');
      y--;
    } else {
      ops.push('del');
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push('equal');
    x--;
    y--;
  }
  return ops.reverse();
}

export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.op === 'add') added++;
    else if (l.op === 'del') removed++;
  }
  return { added, removed };
}

/** Group a diff into hunks with `context` unchanged lines around each change. */
export function toHunks(lines: readonly DiffLine[], context = 3): DiffHunk[] {
  const changed: number[] = [];
  lines.forEach((l, i) => {
    if (l.op !== 'equal') changed.push(i);
  });
  if (changed.length === 0) return [];
  const ranges: Array<[number, number]> = [];
  for (const i of changed) {
    const from = Math.max(0, i - context);
    const to = Math.min(lines.length - 1, i + context);
    const last = ranges[ranges.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else ranges.push([from, to]);
  }
  return ranges.map(([from, to]) => {
    const slice = lines.slice(from, to + 1);
    const firstOld = slice.find((l) => l.oldNo !== null)?.oldNo ?? 0;
    const firstNew = slice.find((l) => l.newNo !== null)?.newNo ?? 0;
    return {
      oldStart: firstOld,
      oldLines: slice.filter((l) => l.op !== 'add').length,
      newStart: firstNew,
      newLines: slice.filter((l) => l.op !== 'del').length,
      lines: slice,
    };
  });
}
