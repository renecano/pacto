import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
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
import { agentFor, hookProject, withAgentRetry, type HookDeps, type HookOutput } from './common.js';
import { contentAfter, editTarget } from './edits.js';
import { PACTO_MCP_PREFIX, PreToolUseInput, isEditTool } from './input.js';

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

async function readIfExists(path: string): Promise<string | null> {
  try {
    const buf = await readFile(path);
    if (buf.length > MAX_READ_BYTES) return null;
    return buf.toString('utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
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
    ? `usa mcp__pacto__contract_propose_change con contractId ${contract.id} y baseVersion ${contract.version}`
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

/**
 * PreToolUse.
 *  - `mcp__pacto__*`: inject this session's id into the tool input, so the
 *    MCP server acts as this session's agent.
 *  - Edit/Write/MultiEdit: compute the edit's effect on symbols locally and
 *    ask the server whether it touches someone's claim or a contract. Only the
 *    repo path and symbol names/hashes leave the machine.
 */
export async function preToolUse(raw: unknown, deps: HookDeps): Promise<HookOutput | null> {
  const input = PreToolUseInput.parse(raw);

  if (input.tool_name.startsWith(PACTO_MCP_PREFIX)) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...input.tool_input, session_id: input.session_id },
      },
    };
  }
  if (!isEditTool(input.tool_name)) return null;

  const project = hookProject(deps, input.cwd);
  if (!project || !project.member) return null;
  const filePath = editTarget(input.tool_input);
  if (!filePath) return null;
  const path = repoPathFor(filePath, project.repoRoot);
  if (!path) return null; // outside the repo: not our business

  let request: CheckEditRequest = { path, symbols: [] };
  if (languageForPath(path)) {
    // Read through the normalized repo path, not the raw tool path: the tool
    // may send Windows backslashes or a symlinked spelling of the repo root.
    const before = await readIfExists(join(project.repoRoot, ...path.split('/')));
    const after = contentAfter(input.tool_name, input.tool_input, before);
    if (after !== null && after.length <= MAX_READ_BYTES) {
      const extractor = await deps.extractor();
      const changes = prospectiveChanges(extractor, path, before, after);
      // Half-written code parses with errors: its symbols would be noise, so
      // only the path is checked (claims) until the file parses cleanly.
      if (changes && !changes.hasErrors) {
        request = {
          path,
          symbols: changes.symbols.slice(0, LIMITS.symbolsPerFile),
          removedSymbols: changes.removedSymbols.slice(0, LIMITS.symbolsPerFile),
        };
      }
    }
  }

  const handle = await agentFor(deps, project, input.session_id);
  let verdict: CheckEditResponse;
  try {
    verdict = await withAgentRetry(deps, handle, (client) =>
      client.call('checkEdit', { body: request }),
    );
  } catch (err) {
    // The server has no radar module yet: nothing to check.
    if (err instanceof PactoApiError && err.status === 404) return null;
    throw err;
  }
  if (verdict.decision === 'allow') return null;

  let snap: RoomSnapshot | null;
  try {
    snap = await handle.client.call('state');
  } catch {
    snap = null; // names are a nicety; the verdict stands without them
  }
  if (verdict.decision === 'deny') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: denyReason(path, verdict, snap),
      },
      systemMessage: `Pacto bloqueó una edición de ${path}: rompe un contrato aprobado.`,
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: warnContext(path, verdict, snap),
    },
    systemMessage: warnSummary(path, verdict, snap),
  };
}
