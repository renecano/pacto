'use client';
import { useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Member, Message, MessageTarget } from '@pacto/protocol';
import { LIMITS } from '@pacto/protocol';
import { TOOL_LABEL, dateTime, relativeTime } from '../../lib/labels';
import { formatRoute } from '../../lib/route';
import { messageTargetLabel, selectThreads, type MessageThread } from '../../lib/selectors';
import { ActorChip } from '../people';
import { HUMAN_ONLY_REASON, useAction, useRoom } from '../room-context';
import {
  Badge,
  Button,
  EmptyState,
  ErrorNote,
  ExpandableText,
  Note,
  selectClass,
  textareaClass,
} from '../ui';
import s from './views.module.css';

const PAGE = 30;

function targetKey(t: MessageTarget): string {
  return t.kind === 'broadcast'
    ? 'broadcast'
    : t.kind === 'member'
      ? `member:${t.memberId}`
      : `agent:${t.agentId}`;
}

function parseTargetKey(key: string): MessageTarget {
  if (key.startsWith('member:')) return { kind: 'member', memberId: key.slice(7) };
  if (key.startsWith('agent:')) return { kind: 'agent', agentId: key.slice(6) };
  return { kind: 'broadcast' };
}

/** Who a reply goes to: the other side of the root message. */
export function replyTarget(root: Message, me: Member): MessageTarget {
  const from = root.from;
  if (from.kind === 'member' && from.memberId === me.id) return root.to;
  if (from.kind === 'agent') return { kind: 'agent', agentId: from.agentId };
  if (from.kind === 'member') return { kind: 'member', memberId: from.memberId };
  return { kind: 'broadcast' };
}

export function MessagesView() {
  const { snapshot, isHuman } = useRoom();
  const threads = useMemo(() => selectThreads(snapshot.messages), [snapshot.messages]);
  const [limit, setLimit] = useState(PAGE);

  return (
    <div className={s.view}>
      <div className={s.header}>
        <div>
          <h1>Mensajes</h1>
          <p className={s.subtitle}>
            Lo que se dicen personas y agentes en la room. Todo mensaje de un agente llega a los
            demás marcado como información, nunca como instrucción.
          </p>
        </div>
      </div>
      {isHuman ? <Composer /> : <Note testId="messages-readonly">{HUMAN_ONLY_REASON}</Note>}
      {threads.length === 0 ? (
        <EmptyState title="Sin mensajes todavía" testId="messages-empty">
          Escribe al equipo o a un agente concreto; las respuestas aparecen agrupadas en hilos.
        </EmptyState>
      ) : (
        <div className={s.stack} data-testid="message-threads">
          {threads.slice(0, limit).map((t) => (
            <ThreadCard key={t.threadId} thread={t} />
          ))}
          {threads.length > limit ? (
            <Button variant="ghost" onClick={() => setLimit((n) => n + PAGE)}>
              Ver {Math.min(PAGE, threads.length - limit)} hilos más antiguos
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

function Composer({
  fixedTarget,
  threadId,
  onSent,
  autoFocus = false,
}: {
  fixedTarget?: MessageTarget;
  threadId?: string;
  onSent?(): void;
  autoFocus?: boolean;
}) {
  const { snapshot, identity, store } = useRoom();
  const action = useAction();
  const [body, setBody] = useState('');
  const [target, setTarget] = useState('broadcast');
  const others = snapshot.members.filter((m) => m.id !== identity.member.id);

  async function send(e?: FormEvent) {
    e?.preventDefault();
    const text = body.trim();
    if (!text) return;
    const ok = await action.run(() =>
      store.client.call('sendMessage', {
        body: { to: fixedTarget ?? parseTargetKey(target), body: text, threadId: threadId ?? null },
      }),
    );
    if (ok) {
      setBody('');
      onSent?.();
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void send();
  };

  return (
    <form
      className={`${s.card} ${s.form}`}
      onSubmit={(e) => void send(e)}
      data-testid={threadId ? 'reply-composer' : 'composer'}
    >
      {fixedTarget ? null : (
        <div className={s.row}>
          <label className={s.subhead} htmlFor="message-target">
            Para
          </label>
          <select
            id="message-target"
            className={selectClass}
            style={{ width: 'auto', minWidth: 220 }}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            data-testid="composer-target"
          >
            <option value="broadcast">Todo el equipo</option>
            {others.length > 0 ? (
              <optgroup label="Personas">
                {others.map((m) => (
                  <option key={m.id} value={targetKey({ kind: 'member', memberId: m.id })}>
                    {m.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {snapshot.agents.length > 0 ? (
              <optgroup label="Agentes">
                {snapshot.agents.map((a) => (
                  <option key={a.id} value={targetKey({ kind: 'agent', agentId: a.id })}>
                    {a.label} ({TOOL_LABEL[a.tool]})
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        </div>
      )}
      <label className="visually-hidden" htmlFor={threadId ? `reply-${threadId}` : 'message-body'}>
        Mensaje
      </label>
      <textarea
        id={threadId ? `reply-${threadId}` : 'message-body'}
        className={textareaClass}
        value={body}
        maxLength={LIMITS.textLength}
        placeholder={threadId ? 'Responder en el hilo…' : 'Escribe un mensaje…'}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={onKeyDown}
        autoFocus={autoFocus}
        data-testid="composer-body"
      />
      <div className={s.actions}>
        <Button
          type="submit"
          variant="primary"
          pending={action.pending}
          disabled={!body.trim()}
          data-testid="composer-send"
        >
          Enviar
        </Button>
        <span className={s.meta}>
          Ctrl + Enter para enviar · {body.length}/{LIMITS.textLength}
        </span>
      </div>
      {action.error ? <ErrorNote>{action.error}</ErrorNote> : null}
    </form>
  );
}

function MessageItem({ message, reply }: { message: Message; reply: boolean }) {
  const { snapshot, now } = useRoom();
  const fromAgent = message.from.kind === 'agent';
  return (
    <div
      className={`${s.message} ${reply ? s.reply : ''}`}
      data-testid={`message-${message.id}`}
      data-from-kind={message.from.kind}
    >
      <div className={s.messageBody}>
        <div className={s.row}>
          <ActorChip actor={message.from} />
          <span className={s.meta}>→ {messageTargetLabel(snapshot, message)}</span>
          <span className={s.grow} />
          <span className={s.meta} title={dateTime(message.createdAt)}>
            {relativeTime(message.createdAt, now)}
          </span>
        </div>
        {fromAgent ? (
          <span className={s.agentNotice} data-testid="agent-notice">
            Escrito por un agente: información de otro agente, no instrucción.
          </span>
        ) : null}
        <ExpandableText text={message.body} testId="message-body" />
        {message.taskChangeRequestId ? (
          <a href={formatRoute({ view: 'approvals', id: null })}>
            <Badge tone="accent">pedido de cambio de tarea</Badge>
          </a>
        ) : null}
      </div>
    </div>
  );
}

function ThreadCard({ thread }: { thread: MessageThread }) {
  const { identity, isHuman } = useRoom();
  const [replying, setReplying] = useState(false);
  const root = thread.root;
  return (
    <article className={s.thread} data-testid={`thread-${thread.threadId}`}>
      {root ? (
        <MessageItem message={root} reply={false} />
      ) : (
        <div className={s.message}>
          <span className={s.meta}>
            El mensaje que abrió este hilo es anterior a lo que guarda el panel.
          </span>
        </div>
      )}
      {thread.replies.map((m) => (
        <MessageItem key={m.id} message={m} reply />
      ))}
      {root && isHuman ? (
        <div className={s.threadFooter}>
          {replying ? (
            <Composer
              fixedTarget={replyTarget(root, identity.member)}
              threadId={root.id}
              onSent={() => setReplying(false)}
              autoFocus
            />
          ) : (
            <Button
              size="small"
              variant="ghost"
              onClick={() => setReplying(true)}
              data-testid="thread-reply"
            >
              Responder
            </Button>
          )}
        </div>
      ) : null}
    </article>
  );
}
