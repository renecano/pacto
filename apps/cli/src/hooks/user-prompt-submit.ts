import { LIMITS, type PactoClient, type PactoEvent, type RoomSnapshot } from '@pacto/protocol';
import { Budget, CONTEXT_BUDGET, renderEventUpdates, renderMessages } from '../render.js';
import { updateSession } from '../store.js';
import { agentFor, hookProject, withAgentRetry, type HookDeps, type HookOutput } from './common.js';
import { UserPromptSubmitInput } from './input.js';
import { cacheTaskTitles, meFor } from './session-start.js';

/** At most this many event pages are scanned per prompt; older ones are skipped. */
const MAX_EVENT_PAGES = 3;

/** Event types that may produce a notification (see renderEventUpdates). */
const NOTIFYING_EVENTS = new Set<PactoEvent['type']>([
  'alert.raised',
  'task.handoff',
  'question.answered',
  'contract.versioned',
  'proposal.resolved',
  'task_change.resolved',
  'task.updated',
]);

/** Events after `after`, paginated, plus the head seq to store as the new cursor. */
export async function newEvents(
  client: PactoClient,
  after: number,
): Promise<{ events: PactoEvent[]; head: number }> {
  if (after === 0) {
    // Never scanned: start from now instead of dumping the room's history.
    const { headSeq } = await client.call('events', { query: { after: 0, limit: 1 } });
    return { events: [], head: headSeq };
  }
  const events: PactoEvent[] = [];
  let cursor = after;
  let head = after;
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const res = await client.call('events', {
      query: { after: cursor, limit: LIMITS.eventPage },
    });
    head = res.headSeq;
    events.push(...res.events);
    const last = res.events[res.events.length - 1];
    if (!last || res.events.length < LIMITS.eventPage) break;
    cursor = last.seq;
  }
  return { events, head: Math.max(head, after) };
}

/**
 * UserPromptSubmit: inject only what is NEW since the last time this session
 * looked (messages and events that concern it). Nothing new → no output.
 */
export async function userPromptSubmit(raw: unknown, deps: HookDeps): Promise<HookOutput | null> {
  const input = UserPromptSubmitInput.parse(raw);
  const project = hookProject(deps, input.cwd);
  if (!project || !project.member) return null;

  const handle = await agentFor(deps, project, input.session_id);
  const result = await withAgentRetry(deps, handle, async (client, s) => {
    const [inbox, ev] = await Promise.all([
      client.call('inbox', { query: { after: s.inboxCursor } }),
      newEvents(client, s.eventCursor),
    ]);
    // Names are only needed if there is something to show.
    let snap: RoomSnapshot | null = null;
    const relevant = ev.events.some((e) => NOTIFYING_EVENTS.has(e.type));
    if (inbox.messages.length > 0 || relevant) snap = await client.call('state');
    return { inbox, ev, snap };
  });
  const { inbox, ev, snap } = result;
  const session = handle.session;

  let context: string | null = null;
  if (snap) {
    const me = meFor(snap, session, project.member.memberId);
    const updates = renderEventUpdates(ev.events, snap, me);
    const { blocks, omitted } = renderMessages(inbox.messages, me, snap, 10);
    if (updates.length > 0 || blocks.length > 0) {
      const b = new Budget(CONTEXT_BUDGET);
      b.add('Pacto · novedades del equipo desde tu último turno:');
      b.section('## Avisos', updates);
      b.section('## Mensajes nuevos', blocks, omitted);
      context = b.toString();
    }
  }
  updateSession(project.home, project.config.roomId, session.sessionKey, (s) => ({
    ...s,
    inboxCursor: Math.max(s.inboxCursor, inbox.cursor),
    eventCursor: Math.max(s.eventCursor, ev.head),
    taskTitles: snap ? cacheTaskTitles(snap, s) : s.taskTitles,
    // A new prompt starts a new turn.
    turnFiles: [],
  }));
  if (!context) return null;
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } };
}
