'use client';
import { Fragment, useMemo, useState } from 'react';
import { diffLines, diffStats, splitLines, toHunks, type DiffLine } from '../lib/diff';
import { Badge, Button } from './ui';
import s from './views/views.module.css';

/** Line-numbered, read-only text. Content is rendered as text, never as HTML. */
export function CodeBlock({
  text,
  label,
  testId,
}: {
  text: string;
  label: string;
  testId?: string;
}) {
  const lines = useMemo(() => splitLines(text), [text]);
  return (
    <pre className={s.code} aria-label={label} data-testid={testId} tabIndex={0}>
      {lines.map((line, i) => (
        <div key={i} className={s.codeLine}>
          <span className={s.lineNo}>{i + 1}</span>
          <span className={s.lineText}>{line}</span>
        </div>
      ))}
    </pre>
  );
}

function Line({ line }: { line: DiffLine }) {
  const cls = line.op === 'add' ? s.diffAdd : line.op === 'del' ? s.diffDel : '';
  return (
    <div className={`${s.codeLine} ${cls}`} data-op={line.op}>
      <span className={s.lineNo}>{line.oldNo ?? ''}</span>
      <span className={s.lineNo}>{line.newNo ?? ''}</span>
      <span className={s.diffMark} aria-hidden="true">
        {line.op === 'add' ? '+' : line.op === 'del' ? '−' : ' '}
      </span>
      <span className={s.lineText}>
        {line.op === 'add' ? <span className="visually-hidden">agregada: </span> : null}
        {line.op === 'del' ? <span className="visually-hidden">eliminada: </span> : null}
        {line.text}
      </span>
    </div>
  );
}

/** Unified line diff between two versions of a contract. */
export function DiffView({
  before,
  after,
  beforeLabel,
  afterLabel,
  testId,
}: {
  before: string;
  after: string;
  beforeLabel: string;
  afterLabel: string;
  testId?: string;
}) {
  const [full, setFull] = useState(false);
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  const stats = diffStats(lines);
  const hunks = useMemo(() => toHunks(lines, 3), [lines]);

  return (
    <div className={s.stack} data-testid={testId}>
      <div className={s.row}>
        <span className={s.meta}>
          {beforeLabel} → {afterLabel}
        </span>
        <Badge tone="ok">+{stats.added}</Badge>
        <Badge tone="crit">−{stats.removed}</Badge>
        <span className={s.grow} />
        {hunks.length > 0 ? (
          <Button
            size="small"
            variant="ghost"
            aria-pressed={full}
            onClick={() => setFull((v) => !v)}
          >
            {full ? 'Solo cambios' : 'Ver completo'}
          </Button>
        ) : null}
      </div>
      {hunks.length === 0 ? (
        <p className={s.meta}>Sin diferencias de contenido.</p>
      ) : (
        <pre
          className={s.code}
          aria-label={`Diferencias entre ${beforeLabel} y ${afterLabel}`}
          tabIndex={0}
        >
          {full
            ? lines.map((l, i) => <Line key={i} line={l} />)
            : hunks.map((h, hi) => (
                <Fragment key={hi}>
                  <div className={s.hunkHead}>
                    @@ −{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@
                  </div>
                  {h.lines.map((l, i) => (
                    <Line key={i} line={l} />
                  ))}
                </Fragment>
              ))}
        </pre>
      )}
    </div>
  );
}
