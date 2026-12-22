import { LIMITS } from '@pacto/protocol';
import { loadSession, updateSession } from '../store.js';
import { hookProject, withAgentRetry, type HookDeps, type HookOutput } from './common.js';
import { clientFor } from '../project.js';
import { StopInput } from './input.js';

const LISTED_FILES = 8;

/**
 * Progress summary built ONLY from metadata: the files edited this turn and
 * the current task's title. `last_assistant_message` is never used, because
 * it can contain code and only symbols/metadata may leave the laptop.
 */
export function progressSummary(files: readonly string[], taskTitle: string | null): string {
  const listed = files.slice(0, LISTED_FILES).join(', ');
  const more = files.length > LISTED_FILES ? ` (+${files.length - LISTED_FILES} más)` : '';
  const parts = [
    `Terminó un turno: editó ${files.length} archivo${files.length === 1 ? '' : 's'}: ${listed}${more}.`,
  ];
  if (taskTitle) parts.push(`Tarea: ${taskTitle}`);
  return parts.join(' ').slice(0, LIMITS.textLength);
}

/**
 * Stop: report what this turn touched. Never blocks stopping (no `decision`),
 * and does nothing when Claude is already continuing because of a stop hook.
 */
export async function stop(raw: unknown, deps: HookDeps): Promise<HookOutput | null> {
  const input = StopInput.parse(raw);
  if (input.stop_hook_active) return null;
  const project = hookProject(deps, input.cwd);
  if (!project || !project.member) return null;
  const session = loadSession(project.home, project.config.roomId, input.session_id);
  if (!session || session.turnFiles.length === 0) return null;

  const handle = {
    project,
    session,
    created: false,
    client: clientFor(project.server, session.agentToken, deps.timeoutMs),
  };
  await withAgentRetry(deps, handle, async (client, s) => {
    const { agent } = await client.call('me');
    const taskId = agent?.currentTaskId ?? null;
    let title: string | null = taskId ? (s.taskTitles[taskId] ?? null) : null;
    if (taskId && !title) {
      const snap = await client.call('state');
      title = snap.tasks.find((t) => t.id === taskId)?.title ?? null;
    }
    await client.call('reportProgress', {
      params: { id: s.agentId },
      body: { taskId, summary: progressSummary(s.turnFiles, title) },
    });
  });
  // Cleared only after a successful report, so a server outage does not lose the turn.
  updateSession(project.home, project.config.roomId, session.sessionKey, (s) => ({
    ...s,
    turnFiles: s.turnFiles.filter((f) => !session.turnFiles.includes(f)),
  }));
  return null;
}
