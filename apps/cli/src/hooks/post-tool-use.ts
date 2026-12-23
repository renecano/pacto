import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { PactoApiError } from '@pacto/protocol';
import { radarClientId, updateSession } from '../store.js';
import { parsePatch, patchPaths } from './apply-patch.js';
import { agentFor, hookProject, withAgentRetry, type HookDeps, type HookOutput } from './common.js';
import { editTarget } from './edits.js';
import { ApplyPatchInput, CODEX_PATCH_TOOL, PostToolUseInput, isEditTool } from './input.js';
import { MAX_PATCH_FILES, repoPathFor } from './pre-tool-use.js';

/** Turn logs keep at most this many paths. */
const MAX_TURN_FILES = 200;

/**
 * Repo paths an edit tool call changed: one for Claude Code's tools, every
 * file of the patch (moves included) for Codex's apply_patch. Codex runs
 * PostToolUse only after a patch applied, so the patch's paths are what
 * changed.
 */
function editedPaths(
  input: ReturnType<typeof PostToolUseInput.parse>,
  repoRoot: string,
  deps: HookDeps,
): string[] {
  if (isEditTool(input.tool_name)) {
    const filePath = editTarget(input.tool_input);
    const path = filePath ? repoPathFor(filePath, repoRoot) : null;
    return path ? [path] : [];
  }
  if (input.tool_name !== CODEX_PATCH_TOOL) return [];
  const parsed = ApplyPatchInput.safeParse(input.tool_input);
  const hunks = parsed.success ? parsePatch(parsed.data.command) : null;
  if (!hunks) return [];
  const base = input.cwd && existsSync(input.cwd) ? input.cwd : deps.cwd;
  const paths: string[] = [];
  for (const p of patchPaths(hunks)) {
    const path = repoPathFor(isAbsolute(p) ? p : resolve(base, p), repoRoot);
    if (path && !paths.includes(path)) paths.push(path);
  }
  return paths.slice(0, MAX_PATCH_FILES);
}

/**
 * PostToolUse (Edit/Write/MultiEdit, apply_patch): record the edited files in
 * this turn's local log and report the edits to the room. Only repo paths are
 * sent.
 */
export async function postToolUse(raw: unknown, deps: HookDeps): Promise<HookOutput | null> {
  const input = PostToolUseInput.parse(raw);
  if (!isEditTool(input.tool_name) && input.tool_name !== CODEX_PATCH_TOOL) return null;
  const project = hookProject(deps, input.cwd);
  if (!project || !project.member) return null;
  const paths = editedPaths(input, project.repoRoot, deps);
  if (paths.length === 0) return null;

  const handle = await agentFor(deps, project, input.session_id);
  // Record locally first, so the Stop summary is right even if the server is
  // down. The working copy id lets the radar daemon attribute its working set
  // to the agent that edited it last.
  const clientId = radarClientId(project.home, project.repoRoot);
  updateSession(project.home, project.config.roomId, handle.session.sessionKey, (s) => ({
    ...s,
    turnFiles: [...s.turnFiles, ...paths.filter((p) => !s.turnFiles.includes(p))].slice(
      -MAX_TURN_FILES,
    ),
    lastEditAt: Date.now(),
    lastEditClientId: clientId,
  }));
  try {
    for (const path of paths) {
      await withAgentRetry(deps, handle, (client, s) =>
        client.call('reportEdit', {
          params: { id: s.agentId },
          body: { path, tool: input.tool_name },
        }),
      );
    }
  } catch (err) {
    if (err instanceof PactoApiError && err.status === 404) return null;
    throw err;
  }
  return null;
}
