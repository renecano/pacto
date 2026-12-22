import { PactoApiError } from '@pacto/protocol';
import { radarClientId, updateSession } from '../store.js';
import { agentFor, hookProject, withAgentRetry, type HookDeps, type HookOutput } from './common.js';
import { editTarget } from './edits.js';
import { PostToolUseInput, isEditTool } from './input.js';
import { repoPathFor } from './pre-tool-use.js';

/** Turn logs keep at most this many paths. */
const MAX_TURN_FILES = 200;

/**
 * PostToolUse (Edit/Write/MultiEdit): record the edited file in this turn's
 * local log and report the edit to the room. Only the repo path is sent.
 */
export async function postToolUse(raw: unknown, deps: HookDeps): Promise<HookOutput | null> {
  const input = PostToolUseInput.parse(raw);
  if (!isEditTool(input.tool_name)) return null;
  const project = hookProject(deps, input.cwd);
  if (!project || !project.member) return null;
  const filePath = editTarget(input.tool_input);
  if (!filePath) return null;
  const path = repoPathFor(filePath, project.repoRoot);
  if (!path) return null;

  const handle = await agentFor(deps, project, input.session_id);
  // Record locally first, so the Stop summary is right even if the server is
  // down. The working copy id lets the radar daemon attribute its working set
  // to the agent that edited it last.
  const clientId = radarClientId(project.home, project.repoRoot);
  updateSession(project.home, project.config.roomId, handle.session.sessionKey, (s) => ({
    ...s,
    turnFiles: s.turnFiles.includes(path)
      ? s.turnFiles
      : [...s.turnFiles, path].slice(-MAX_TURN_FILES),
    lastEditAt: Date.now(),
    lastEditClientId: clientId,
  }));
  try {
    await withAgentRetry(deps, handle, (client, s) =>
      client.call('reportEdit', {
        params: { id: s.agentId },
        body: { path, tool: input.tool_name },
      }),
    );
  } catch (err) {
    if (err instanceof PactoApiError && err.status === 404) return null;
    throw err;
  }
  return null;
}
