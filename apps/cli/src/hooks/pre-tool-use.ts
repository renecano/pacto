import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  LIMITS,
  PactoApiError,
  toRepoPath,
  wrapUntrusted,
  type CheckEditRequest,
  type CheckEditResponse,
  type EditVerdictReason,
  type RoomSnapshot,
} from '@pacto/protocol';
import { languageForPath, prospectiveChanges } from '@pacto/radar';
import { agentName, inline, memberName, type Directory } from '../render.js';
import { parsePatch, patchEffects, updateModeFromEnv } from './apply-patch.js';
import {
  agentFor,
  hookProject,
  withAgentRetry,
  type AgentHandle,
  type HookDeps,
  type HookOutput,
} from './common.js';
import { contentAfter, editTarget } from './edits.js';
import {
  ApplyPatchInput,
  CODEX_PATCH_TOOL,
  PACTO_MCP_PREFIX,
  PreToolUseInput,
  isEditTool,
  type PreToolUseInput as PreToolUseInputT,
} from './input.js';
import type { ProjectContext } from '../project.js';

/** Files larger than this are not read for analysis (generated bundles, data). */
const MAX_READ_BYTES = 2_000_000;

/** Repo-relative path of an absolute tool path, tolerating symlinked temp dirs and case. */
export function repoPathFor(filePath: string, repoRoot: string): string | null {
  const direct = toRepoPath(filePath, repoRoot);
  if (direct) return direct;
  try {
    const realRoot = realpathSync.native(repoRoot);
    let realFile = filePath;
    try {
      realFile = realpathSync.native(filePath);
    } catch {
      // New file: resolve its directory instead.
      const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
      if (idx > 0) {
        try {
          realFile = `${realpathSync.native(filePath.slice(0, idx))}/${filePath.slice(idx + 1)}`;
        } catch {
          realFile = filePath;
        }
      }
    }
    return toRepoPath(realFile, realRoot);
  } catch {
    return null;
  }
}

/** A Codex patch may touch many files; beyond this many, the rest are not checked. */
export const MAX_PATCH_FILES = 50;
/** Concurrent checkEdit requests for one patch. */
const CHECK_CONCURRENCY = 4;

function readIfExists(path: string): string | null {
  try {
    if (statSync(path).size > MAX_READ_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
    throw err;
  }
}

function who(dir: Directory | null, reason: EditVerdictReason, snap: RoomSnapshot | null): string {
  if (!dir || !snap) return '';
  if (reason.claimId) {
    const c = snap.claims.find((x) => x.id === reason.claimId);
    if (c) {
      const owner = c.agentId ? agentName(dir, c.agentId) : memberName(dir, c.memberId);
      return `reserva ${c.id} de ${owner} sobre \`${inline(c.pattern, 160)}\``;
    }
  }
  return '';
}

function contractRef(snap: RoomSnapshot | null, reason: EditVerdictReason): string {
  if (!reason.contractId) return '';
  const c = snap?.contracts.find((x) => x.id === reason.contractId);
  if (!c) return `contrato ${reason.contractId}`;
  return `contrato \`${c.name}\` v${c.version} (${c.id}, dueño: ${memberName(snap!, c.ownerMemberId)})`;
}

function reasonLine(reason: EditVerdictReason, snap: RoomSnapshot | null): string {
  const parts = [contractRef(snap, reason), who(snap, reason, snap)].filter(Boolean);
  const symbols = reason.symbols.length
    ? ` Símbolos: ${reason.symbols
        .slice(0, 8)
        .map((s) => `\`${inline(s, 120)}\``)
        .join(', ')}.`
    : '';
  const msg = inline(reason.message, 300);
  return `- ${parts.length ? `${parts.join(' · ')}: ` : ''}${msg}${symbols}`;
}

/**
 * Reason texts carry names, task titles, claim patterns and contract names
 * written by people in the room: they reach the agent framed as information.
 */
function radarFrame(lines: string[]): string {
  return wrapUntrusted(lines.join('\n'), { kind: 'system', label: 'Radar de Pacto' });
}

export function denyReason(
  path: string,
  verdict: CheckEditResponse,
  snap: RoomSnapshot | null,
): string {
  const blocking = verdict.reasons.filter(
    (r) => r.kind === 'contract' && r.severity === 'critical',
  );
  const lines = (blocking.length ? blocking : verdict.reasons).map((r) => reasonLine(r, snap));
  const contract = blocking
    .map((r) => snap?.contracts.find((c) => c.id === r.contractId))
    .find((c) => c !== undefined);
  const how = contract
    ? `usa mcp__pacto__contract_propose_change con contract_id ${contract.id} y base_version ${contract.version}`
    : 'usa mcp__pacto__contract_propose_change sobre el contrato afectado';
  return [
    `Pacto bloqueó esta edición de \`${path}\`: rompe un contrato aprobado por el equipo.`,
    radarFrame(lines),
    `Qué hacer: mantén la forma acordada (firma) de esos símbolos. Si el cambio es necesario, ${how} (contenido nuevo y un resumen del porqué). Los humanos consumidores lo aprueban desde el dashboard; cuando sube de versión, ya puedes editar. No intentes esquivar el bloqueo con otra herramienta.`,
  ].join('\n');
}

export function warnContext(
  path: string,
  verdict: CheckEditResponse,
  snap: RoomSnapshot | null,
): string {
  return [
    `Pacto: aviso antes de editar \`${path}\`.`,
    radarFrame(verdict.reasons.map((r) => reasonLine(r, snap))),
    'Puedes seguir, pero coordina: avisa al dueño con mcp__pacto__message_send o elige otra parte del código. Las reservas avisan, no bloquean.',
  ].join('\n');
}

function warnSummary(path: string, verdict: CheckEditResponse, snap: RoomSnapshot | null): string {
  const first = verdict.reasons[0];
  const detail = first
    ? who(snap, first, snap) || contractRef(snap, first) || inline(first.message, 120)
    : '';
  return `Pacto: aviso en ${path}${detail ? ` (${detail})` : ''}.`;
}

/** One file an edit tool call would change, as the hook sees it. */
interface EditTarget {
  /** Repo-relative path. */
  path: string;
  before: string | null;
  /** Content after the edit; '' if deleted; null if it cannot be computed. */
  after: string | null;
}

/** Claude Code's Edit/Write/MultiEdit: one file. */
function claudeTargets(input: PreToolUseInputT, project: ProjectContext): EditTarget[] {
  const filePath = editTarget(input.tool_input);
  if (!filePath || !isEditTool(input.tool_name)) return [];
  const path = repoPathFor(filePath, project.repoRoot);
  if (!path) return []; // outside the repo: not our business
  if (!languageForPath(path)) return [{ path, before: null, after: null }];
  // Read through the normalized repo path, not the raw tool path: the tool
  // may send Windows backslashes or a symlinked spelling of the repo root.
  const before = readIfExists(join(project.repoRoot, ...path.split('/')));
  return [{ path, before, after: contentAfter(input.tool_name, input.tool_input, before) }];
}

/**
 * Codex's apply_patch: every file the patch adds, updates, deletes or moves,
 * reconstructed locally exactly as Codex will apply it. Paths in the patch
 * are relative to the session's cwd.
 */
function codexTargets(
  input: PreToolUseInputT,
  project: ProjectContext,
  deps: HookDeps,
): EditTarget[] {
  const parsed = ApplyPatchInput.safeParse(input.tool_input);
  if (!parsed.success) return [];
  const hunks = parsePatch(parsed.data.command);
  if (!hunks) return []; // Codex will reject it and say why
  const base = input.cwd && existsSync(input.cwd) ? input.cwd : deps.cwd;
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(base, p));
  const effects = patchEffects(hunks, (p) => readIfExists(abs(p)), updateModeFromEnv(deps.env));
  const targets: EditTarget[] = [];
  for (const e of effects) {
    const path = repoPathFor(abs(e.path), project.repoRoot);
    if (!path) continue;
    targets.push({ path, before: e.before, after: e.after });
  }
  return targets.slice(0, MAX_PATCH_FILES);
}

/** What leaves the machine for one file: its path and symbol names/hashes. */
async function checkRequest(deps: HookDeps, target: EditTarget): Promise<CheckEditRequest> {
  const { path, before, after } = target;
  if (!languageForPath(path) || after === null || after.length > MAX_READ_BYTES) {
    return { path, symbols: [] };
  }
  const extractor = await deps.extractor();
  const changes = prospectiveChanges(extractor, path, before, after);
  // Half-written code parses with errors: its symbols would be noise, so
  // only the path is checked (claims) until the file parses cleanly.
  if (!changes || changes.hasErrors) return { path, symbols: [] };
  return {
    path,
    symbols: changes.symbols.slice(0, LIMITS.symbolsPerFile),
    removedSymbols: changes.removedSymbols.slice(0, LIMITS.symbolsPerFile),
  };
}

interface FileVerdict {
  path: string;
  verdict: CheckEditResponse;
}

async function checkAll(
  deps: HookDeps,
  handle: AgentHandle,
  targets: readonly EditTarget[],
): Promise<FileVerdict[]> {
  const results: FileVerdict[] = [];
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const target = targets[next++]!;
      const body = await checkRequest(deps, target);
      try {
        const verdict = await withAgentRetry(deps, handle, (client) =>
          client.call('checkEdit', { body }),
        );
        results.push({ path: target.path, verdict });
      } catch (err) {
        // The server has no radar module yet: nothing to check.
        if (err instanceof PactoApiError && err.status === 404) return;
        throw err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CHECK_CONCURRENCY, targets.length) }, () => worker()),
  );
  // Report in the order the edit lists the files.
  const order = new Map(targets.map((t, i) => [t.path, i]));
  return results.sort((a, b) => order.get(a.path)! - order.get(b.path)!);
}

function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).join(', ');
  return paths.length > 5 ? `${shown} (+${paths.length - 5})` : shown;
}

/**
 * PreToolUse.
 *  - `mcp__pacto__*`: inject this session's id into the tool input, so the
 *    MCP server acts as this session's agent. Codex only applies a rewritten
 *    input together with permissionDecision "allow", so for Codex Pacto's own
 *    tools are allowed by the hook (they only coordinate; the human-only
 *    decisions are not MCP tools at all).
 *  - Edit/Write/MultiEdit (Claude Code) and apply_patch (Codex): compute the
 *    edit's effect on symbols locally and ask the server whether it touches
 *    someone's claim or a contract. Only repo paths and symbol names/hashes
 *    leave the machine.
 */
export async function preToolUse(raw: unknown, deps: HookDeps): Promise<HookOutput | null> {
  const input = PreToolUseInput.parse(raw);

  if (input.tool_name.startsWith(PACTO_MCP_PREFIX)) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        ...(deps.client === 'codex' ? { permissionDecision: 'allow' } : {}),
        updatedInput: { ...input.tool_input, session_id: input.session_id },
      },
    };
  }
  const isPatch = input.tool_name === CODEX_PATCH_TOOL;
  if (!isEditTool(input.tool_name) && !isPatch) return null;

  const project = hookProject(deps, input.cwd);
  if (!project || !project.member) return null;
  const targets = isPatch ? codexTargets(input, project, deps) : claudeTargets(input, project);
  if (targets.length === 0) return null;

  const handle = await agentFor(deps, project, input.session_id);
  const verdicts = await checkAll(deps, handle, targets);
  const denied = verdicts.filter((v) => v.verdict.decision === 'deny');
  const warned = verdicts.filter((v) => v.verdict.decision === 'warn');
  if (denied.length === 0 && warned.length === 0) return null;

  let snap: RoomSnapshot | null;
  try {
    snap = await handle.client.call('state');
  } catch {
    snap = null; // names are a nicety; the verdict stands without them
  }
  if (denied.length > 0) {
    const paths = denied.map((d) => d.path);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: denied
          .map((d) => denyReason(d.path, d.verdict, snap))
          .join('\n\n'),
      },
      systemMessage:
        paths.length === 1
          ? `Pacto bloqueó una edición de ${paths[0]}: rompe un contrato aprobado.`
          : `Pacto bloqueó una edición de ${listPaths(paths)}: rompe contratos aprobados.`,
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: warned.map((w) => warnContext(w.path, w.verdict, snap)).join('\n\n'),
    },
    systemMessage:
      warned.length === 1
        ? warnSummary(warned[0]!.path, warned[0]!.verdict, snap)
        : `Pacto: avisos en ${listPaths(warned.map((w) => w.path))}.`,
  };
}
