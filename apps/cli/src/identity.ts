import { PactoApiError, type AgentTool } from '@pacto/protocol';
import { clientFor, type ProjectContext } from './project.js';
import {
  loadSession,
  saveSession,
  sessionFile,
  withFileLockAsync,
  type SessionRecord,
} from './store.js';

export interface EnsureAgentOptions {
  /** Claude Code `session_id`, or a stable fallback key for MCP-only clients. */
  sessionKey: string;
  tool: AgentTool;
  /** Explicit label; defaults to `PACTO_AGENT_LABEL` or `<member>-<short session>`. */
  label?: string | null;
  /** The tool's own session id to record on the server (null for fallback keys). */
  toolSessionId?: string | null;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}

export interface EnsuredAgent {
  session: SessionRecord;
  created: boolean;
}

/** Labels are `ShortName` (1-80 chars, trimmed) in the protocol. */
function cleanLabel(label: string): string {
  const s = label
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  return (s.length > 0 ? s : 'agente').slice(0, 80);
}

export function shortSession(sessionKey: string): string {
  const alnum = sessionKey.replace(/[^A-Za-z0-9]/g, '');
  return (alnum.length > 0 ? alnum : 'sesion').slice(0, 6);
}

/**
 * Return this session's agent, registering it with the human's member token
 * the first time the session is seen. Registration is serialized with a lock
 * file so concurrent processes of the same session (a hook and the MCP
 * server) never create two agents.
 */
export async function ensureAgent(
  project: ProjectContext,
  opts: EnsureAgentOptions,
): Promise<EnsuredAgent> {
  const { home, config, server } = project;
  const existing = loadSession(home, config.roomId, opts.sessionKey);
  if (existing && existing.server === server) return { session: existing, created: false };
  return withFileLockAsync(
    sessionFile(home, config.roomId, opts.sessionKey),
    async () => {
      const again = loadSession(home, config.roomId, opts.sessionKey);
      if (again && again.server === server) return { session: again, created: false };
      const session = await registerAgent(project, opts);
      saveSession(home, session);
      return { session, created: true };
    },
    opts.timeoutMs + 2_000,
  );
}

/** Register a fresh agent for the session (also used when a stored agent token is rejected). */
export async function registerAgent(
  project: ProjectContext,
  opts: EnsureAgentOptions,
): Promise<SessionRecord> {
  if (!project.member) {
    throw new PactoApiError(401, 'unauthorized', 'no member credentials for this room');
  }
  const env = opts.env ?? process.env;
  const member = clientFor(project.server, project.member.token, opts.timeoutMs);
  let memberName = project.member.memberName;
  if (!memberName) memberName = (await member.call('me')).member.name;
  const label = cleanLabel(
    opts.label || env.PACTO_AGENT_LABEL || `${memberName}-${shortSession(opts.sessionKey)}`,
  );
  const { agent, agentToken } = await member.call('registerAgent', {
    body: { label, tool: opts.tool, sessionId: opts.toolSessionId ?? null },
  });
  return {
    sessionKey: opts.sessionKey,
    server: project.server,
    roomId: project.config.roomId,
    agentId: agent.id,
    memberId: agent.memberId,
    agentToken,
    label: agent.label,
    tool: agent.tool,
    createdAt: Date.now(),
    inboxCursor: 0,
    eventCursor: 0,
    turnFiles: [],
    taskTitles: {},
    lastWarningAt: 0,
    lastEditAt: 0,
    lastEditClientId: null,
  };
}

/** Replace a session whose agent token the server no longer accepts (e.g. a reset server). */
export async function reRegisterAgent(
  project: ProjectContext,
  stale: SessionRecord,
  opts: Omit<EnsureAgentOptions, 'sessionKey' | 'tool' | 'label'>,
): Promise<SessionRecord> {
  return withFileLockAsync(
    sessionFile(project.home, project.config.roomId, stale.sessionKey),
    async () => {
      const current = loadSession(project.home, project.config.roomId, stale.sessionKey);
      if (current && current.agentToken !== stale.agentToken) return current;
      const fresh = await registerAgent(project, {
        ...opts,
        sessionKey: stale.sessionKey,
        tool: stale.tool,
        label: stale.label,
      });
      saveSession(project.home, fresh);
      return fresh;
    },
    opts.timeoutMs + 2_000,
  );
}
