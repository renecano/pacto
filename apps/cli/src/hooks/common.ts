import { existsSync } from 'node:fs';
import { PactoApiError, type AgentTool, type PactoClient } from '@pacto/protocol';
import type { Extractor } from '@pacto/radar';
import { redactTokens } from '../errors.js';
import { ensureAgent, reRegisterAgent } from '../identity.js';
import { clientFor, loadProject, type ProjectContext } from '../project.js';
import { updateSession, type SessionRecord } from '../store.js';

/** Hook JSON output (Claude Code and Codex share the shape). */
export type HookOutput = Record<string, unknown>;

/**
 * Which tool runs the hook. Claude Code and Codex send the same payload shape
 * and read the same output; they differ in how files are edited (Edit/Write/
 * MultiEdit vs apply_patch), in how a rewritten tool input is accepted, and
 * in CLAUDE_PROJECT_DIR, which only Claude Code sets.
 */
export type HookClient = Extract<AgentTool, 'claude-code' | 'codex'>;
export const HOOK_CLIENTS: readonly HookClient[] = ['claude-code', 'codex'];

export interface HookDeps {
  /** Defaults to Claude Code. */
  client?: HookClient;
  env: NodeJS.ProcessEnv;
  /** Fallback when neither CLAUDE_PROJECT_DIR nor the payload's `cwd` is set. */
  cwd: string;
  /** Per-request timeout against the server. */
  timeoutMs: number;
  /** Lazily loads the tree-sitter extractor (only TS/JS edits need it). */
  extractor: () => Promise<Extractor>;
}

/** Hooks must never block for long: the whole run is capped (ms). */
export const HOOK_REQUEST_TIMEOUT_MS = 2_500;
/** Minimum time between two "server unreachable" warnings in a session. */
export const WARNING_INTERVAL_MS = 10 * 60_000;

/**
 * The project a hook runs for. Claude Code names it in CLAUDE_PROJECT_DIR;
 * Codex does not, and a Codex started from a Claude Code terminal may even
 * inherit someone else's CLAUDE_PROJECT_DIR, so for Codex only the payload's
 * `cwd` counts, then the process's own working directory (Codex runs hooks in
 * the session's cwd).
 */
export function hookProject(deps: HookDeps, payloadCwd?: string): ProjectContext | null {
  const claudeDir = deps.client === 'codex' ? undefined : deps.env.CLAUDE_PROJECT_DIR;
  const start =
    claudeDir && claudeDir.length > 0
      ? claudeDir
      : payloadCwd && existsSync(payloadCwd)
        ? payloadCwd
        : deps.cwd;
  return loadProject(start, deps.env);
}

export interface AgentHandle {
  project: ProjectContext;
  session: SessionRecord;
  client: PactoClient;
  created: boolean;
}

/** This tool session's agent, registering it on first sight. */
export async function agentFor(
  deps: Pick<HookDeps, 'timeoutMs' | 'env' | 'client'>,
  project: ProjectContext,
  sessionId: string,
): Promise<AgentHandle> {
  const { session, created } = await ensureAgent(project, {
    sessionKey: sessionId,
    toolSessionId: sessionId,
    tool: deps.client ?? 'claude-code',
    timeoutMs: deps.timeoutMs,
    env: deps.env,
  });
  return {
    project,
    session,
    created,
    client: clientFor(project.server, session.agentToken, deps.timeoutMs),
  };
}

/**
 * Run `fn` with the agent's client; if the server no longer knows the agent
 * token (database reset, agent removed), register a new agent once and retry.
 */
export async function withAgentRetry<T>(
  deps: Pick<HookDeps, 'timeoutMs' | 'env'>,
  handle: AgentHandle,
  fn: (client: PactoClient, session: SessionRecord) => Promise<T>,
): Promise<T> {
  try {
    return await fn(handle.client, handle.session);
  } catch (err) {
    if (!(err instanceof PactoApiError) || err.status !== 401) throw err;
    const fresh = await reRegisterAgent(handle.project, handle.session, {
      timeoutMs: deps.timeoutMs,
      env: deps.env,
    });
    handle.session = fresh;
    handle.client = clientFor(handle.project.server, fresh.agentToken, deps.timeoutMs);
    return fn(handle.client, fresh);
  }
}

/** Is this error "the server is not reachable / too slow"? */
export function isUnavailable(err: unknown): boolean {
  return (
    err instanceof PactoApiError &&
    (err.code === 'network' || err.status >= 500 || err.code === 'invalid_response')
  );
}

/** Short Spanish description of a failure, safe to show (never contains a token). */
export function describeFailure(err: unknown): string {
  if (err instanceof PactoApiError) {
    if (err.code === 'network') return 'el servidor de Pacto no responde';
    if (err.status === 401) return 'el servidor rechazó tus credenciales';
    return redactTokens(`error ${err.status} (${err.code})`);
  }
  return redactTokens(err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/**
 * A fail-open warning for the user, rate limited per session so a server
 * outage does not flood every tool call with the same notice.
 */
export function rateLimitedWarning(
  project: ProjectContext | null,
  sessionId: string | null,
  message: string,
  now = Date.now(),
): HookOutput | null {
  if (!project || !sessionId) return { systemMessage: message };
  let show = true;
  try {
    const updated = updateSession(project.home, project.config.roomId, sessionId, (s) => {
      if (now - s.lastWarningAt < WARNING_INTERVAL_MS) {
        show = false;
        return s;
      }
      return { ...s, lastWarningAt: now };
    });
    if (!updated) show = true;
  } catch {
    show = true;
  }
  return show ? { systemMessage: message } : null;
}

export function missingCredentialsMessage(project: ProjectContext): string {
  return (
    `Pacto: este repo está unido a la room "${project.config.roomName}", pero en esta máquina no hay credenciales. ` +
    'Ejecuta `pacto init --join <código de invitación> --name <tu nombre>` para unirte. Sigo sin coordinación.'
  );
}
