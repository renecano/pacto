import { createExtractor, type Extractor } from '@pacto/radar';
import { z } from 'zod';
import { redactTokens } from '../errors.js';
import {
  HOOK_CLIENTS,
  HOOK_REQUEST_TIMEOUT_MS,
  describeFailure,
  hookProject,
  isUnavailable,
  rateLimitedWarning,
  type HookClient,
  type HookDeps,
  type HookOutput,
} from './common.js';
import { postToolUse } from './post-tool-use.js';
import { preToolUse } from './pre-tool-use.js';
import { sessionStart } from './session-start.js';
import { stop } from './stop.js';
import { userPromptSubmit } from './user-prompt-submit.js';

export const HOOK_EVENTS = {
  'session-start': sessionStart,
  'user-prompt-submit': userPromptSubmit,
  'pre-tool-use': preToolUse,
  'post-tool-use': postToolUse,
  stop,
} as const;
export type HookEvent = keyof typeof HOOK_EVENTS;

export function isHookEvent(name: string): name is HookEvent {
  return Object.hasOwn(HOOK_EVENTS, name);
}

/** Hard cap for a whole hook run; Claude Code's own timeout is higher (see init). */
export const HOOK_DEADLINE_MS = 8_000;

export function isHookClient(name: string): name is HookClient {
  return (HOOK_CLIENTS as readonly string[]).includes(name);
}

/**
 * Hook output as JSON with every non-ASCII character escaped (\uXXXX). The
 * same JSON value, but it survives any shell or code page between the hook
 * and the tool: Codex on Windows runs hooks through Windows PowerShell.
 */
export function hookJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function defaultHookDeps(
  env: NodeJS.ProcessEnv = process.env,
  client: HookClient = 'claude-code',
): HookDeps {
  let extractor: Promise<Extractor> | null = null;
  return {
    client,
    env,
    cwd: process.cwd(),
    timeoutMs: HOOK_REQUEST_TIMEOUT_MS,
    extractor: () => (extractor ??= createExtractor()),
  };
}

const Peek = z.looseObject({ session_id: z.string().optional(), cwd: z.string().optional() });

/**
 * One line for PACTO_HOOK_LOG, a local record of what each hook decided (to
 * see why an edit was blocked, or to prove a hook ran). Metadata only: never
 * the payload, the prompt or the reason text, which can quote code.
 */
export function hookLogLine(
  event: HookEvent,
  client: HookClient,
  stdin: string,
  result: HookOutput | null,
  now: Date = new Date(),
): string {
  let tool: string | null = null;
  let session: string | null = null;
  try {
    const raw = JSON.parse(stdin) as { tool_name?: unknown; session_id?: unknown };
    if (typeof raw.tool_name === 'string') tool = raw.tool_name.slice(0, 100);
    if (typeof raw.session_id === 'string') session = raw.session_id.slice(0, 200);
  } catch {
    // not JSON: logged without tool or session
  }
  const h = result?.hookSpecificOutput as
    | { permissionDecision?: unknown; additionalContext?: unknown; updatedInput?: unknown }
    | undefined;
  const outcome =
    typeof h?.permissionDecision === 'string'
      ? h.permissionDecision
      : h?.updatedInput !== undefined
        ? 'updated-input'
        : h?.additionalContext !== undefined
          ? 'context'
          : result?.systemMessage !== undefined
            ? 'message'
            : 'none';
  return `${JSON.stringify({ at: now.toISOString(), event, client, session, tool, outcome })}\n`;
}

/**
 * Run one hook. FAIL-OPEN: whatever happens (server down, slow, invalid
 * payload, a bug), the result is a JSON object to print with exit code 0 or
 * null for no output. It never throws and never contains a token.
 */
export async function runHook(
  event: HookEvent,
  stdin: string,
  deps: HookDeps,
  deadlineMs = HOOK_DEADLINE_MS,
): Promise<HookOutput | null> {
  let raw: unknown;
  try {
    raw = stdin.trim() ? JSON.parse(stdin) : {};
  } catch {
    return { systemMessage: 'Pacto: el hook recibió un payload que no es JSON; lo ignoro.' };
  }
  const peek = Peek.safeParse(raw);
  const sessionId = peek.success ? (peek.data.session_id ?? null) : null;

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), deadlineMs);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([HOOK_EVENTS[event](raw, deps), deadline]);
    if (result === 'timeout') {
      return warn(
        deps,
        peek.success ? peek.data.cwd : undefined,
        sessionId,
        event,
        'el servidor de Pacto tardó demasiado',
      );
    }
    return result;
  } catch (err) {
    if (err instanceof z.ZodError) {
      // A payload we do not understand (another tool, a future Claude Code): stay silent.
      return null;
    }
    const reason = describeFailure(err);
    if (!isUnavailable(err) && process.env.PACTO_DEBUG) {
      console.error(redactTokens(err instanceof Error ? (err.stack ?? err.message) : String(err)));
    }
    return warn(deps, peek.success ? peek.data.cwd : undefined, sessionId, event, reason);
  } finally {
    clearTimeout(timer);
  }
}

function warn(
  deps: HookDeps,
  cwd: string | undefined,
  sessionId: string | null,
  event: HookEvent,
  reason: string,
): HookOutput | null {
  const message = `Pacto: ${reason}; sigo sin coordinación en este paso (${event}).`;
  let project: ReturnType<typeof hookProject>;
  try {
    project = hookProject(deps, cwd);
  } catch {
    project = null;
  }
  // SessionStart always tells the user; later events warn at most every few minutes.
  if (event === 'session-start') return { systemMessage: message };
  return rateLimitedWarning(project, sessionId, message);
}
