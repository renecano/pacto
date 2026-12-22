'use client';
import { useId, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { AgentStatus } from '@pacto/protocol';
import { AGENT_STATUS_LABEL } from '../lib/labels';
import s from './ui.module.css';

/**
 * Small UI primitives. All user- and agent-provided text is rendered as
 * React text children (escaped); nothing here uses `dangerouslySetInnerHTML`.
 */

export type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'crit' | 'info' | 'agent';

function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ');
}

export function Badge({
  tone = 'neutral',
  children,
  title,
  testId,
}: {
  tone?: Tone;
  children: ReactNode;
  title?: string;
  testId?: string;
}) {
  return (
    <span
      className={cx(s.badge, tone !== 'neutral' && s[`tone-${tone}`])}
      title={title}
      data-testid={testId}
    >
      {children}
    </span>
  );
}

type ButtonVariant = 'default' | 'primary' | 'danger' | 'ghost';

export function Button({
  variant = 'default',
  size = 'normal',
  pending = false,
  className,
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: 'normal' | 'small';
  pending?: boolean;
}) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      className={cx(
        s.button,
        variant === 'primary' && s.primary,
        variant === 'danger' && s.danger,
        variant === 'ghost' && s.ghost,
        size === 'small' && s.small,
        className,
      )}
    >
      {pending ? <span className={s.spinner} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function StatusDot({ status }: { status: AgentStatus }) {
  return (
    <span
      className={cx(s.dot, s[`dot-${status}`])}
      role="img"
      aria-label={AGENT_STATUS_LABEL[status]}
      title={AGENT_STATUS_LABEL[status]}
    />
  );
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <code className={s.mono} title={title}>
      {children}
    </code>
  );
}

/**
 * Long text, truncated to `limit` characters with an expand toggle. The text
 * is always rendered as text (never parsed as HTML or markdown).
 */
export function ExpandableText({
  text,
  limit = 280,
  className,
  testId,
}: {
  text: string;
  limit?: number;
  className?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const long = text.length > limit;
  const shown = !long || open ? text : `${text.slice(0, limit).trimEnd()}…`;
  return (
    <p className={cx(s.expandable, className)} data-testid={testId}>
      <span id={id}>{shown}</span>
      {long ? (
        <button
          type="button"
          className={s.expandToggle}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? 'ver menos' : 'ver todo'}
        </button>
      ) : null}
    </p>
  );
}

export function EmptyState({
  title,
  children,
  testId,
}: {
  title: string;
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <div className={s.empty} data-testid={testId}>
      <strong>{title}</strong>
      {children ? <span>{children}</span> : null}
    </div>
  );
}

export function ErrorNote({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className={s.error} role="alert" data-testid={testId}>
      {children}
    </div>
  );
}

export function Note({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className={s.note} data-testid={testId}>
      {children}
    </div>
  );
}

export function Avatar({ name, agent = false }: { name: string; agent?: boolean }) {
  const initials =
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join('') || '?';
  return (
    <span className={cx(s.avatar, agent && s.avatarAgent)} aria-hidden="true">
      {initials}
    </span>
  );
}

export function Spinner({ label }: { label: string }) {
  return <span className={s.spinner} role="status" aria-label={label} />;
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: (id: string) => ReactNode;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className={s.field}>
      <label className={s.label} htmlFor={id}>
        {label}
      </label>
      {children(id)}
      {hint ? <span className={s.label}>{hint}</span> : null}
    </div>
  );
}

export const inputClass = s.input!;
export const textareaClass = s.textarea!;
export const selectClass = s.select!;
