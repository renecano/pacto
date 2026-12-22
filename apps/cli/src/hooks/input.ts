import { z } from 'zod';

/**
 * Claude Code hook payloads (https://code.claude.com/docs/en/hooks). Parsed
 * leniently: unknown fields are kept and ignored, so newer Claude Code
 * versions that add fields keep working.
 */
const Common = z.looseObject({
  session_id: z.string().min(1).max(500),
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  permission_mode: z.string().optional(),
  hook_event_name: z.string().optional(),
});

export const SessionStartInput = Common.extend({
  source: z.string().optional(),
});
export type SessionStartInput = z.infer<typeof SessionStartInput>;

export const UserPromptSubmitInput = Common.extend({
  prompt: z.string().optional(),
});
export type UserPromptSubmitInput = z.infer<typeof UserPromptSubmitInput>;

export const ToolInput = z.record(z.string(), z.unknown());

export const PreToolUseInput = Common.extend({
  tool_name: z.string(),
  tool_input: ToolInput,
  tool_use_id: z.string().optional(),
});
export type PreToolUseInput = z.infer<typeof PreToolUseInput>;

export const PostToolUseInput = Common.extend({
  tool_name: z.string(),
  tool_input: ToolInput,
  tool_response: z.unknown().optional(),
  tool_use_id: z.string().optional(),
});
export type PostToolUseInput = z.infer<typeof PostToolUseInput>;

export const StopInput = Common.extend({
  stop_hook_active: z.boolean().optional(),
  last_assistant_message: z.string().optional(),
});
export type StopInput = z.infer<typeof StopInput>;

/** File-editing tools whose edits Pacto checks and reports. */
export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit'] as const;
export type EditTool = (typeof EDIT_TOOLS)[number];

export function isEditTool(name: string): name is EditTool {
  return (EDIT_TOOLS as readonly string[]).includes(name);
}

/** Prefix of Pacto's own MCP tools as Claude Code names them. */
export const PACTO_MCP_PREFIX = 'mcp__pacto__';

export const Write = z.looseObject({ file_path: z.string().min(1), content: z.string() });
export const EditOp = z.looseObject({
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});
export type EditOp = z.infer<typeof EditOp>;
export const Edit = EditOp.extend({ file_path: z.string().min(1) });
export const MultiEdit = z.looseObject({
  file_path: z.string().min(1),
  edits: z.array(EditOp).optional(),
});
