import { analyzeFile, createExtractor, prospectiveChanges, type Extractor } from '@pacto/radar';
import type {
  Agent,
  Claim,
  Contract,
  ContractDeclaration,
  FileChange,
  ImportRef,
  Member,
  SymbolChange,
  Task,
  WorkingSet,
} from '@pacto/protocol';
import type { RadarState } from '../src/radar/engine.js';

export const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

/** A valid hex hash derived from a short tag, e.g. h('v1'). */
export function h(tag: string): string {
  return Buffer.from(tag).toString('hex').padEnd(24, '0').slice(0, 24);
}

export const ANA = 'mem_ana';
export const BETO = 'mem_beto';
export const CARLA = 'mem_carla';
export const ROOM = 'room_test';

export const members: Member[] = [
  { id: ANA, roomId: ROOM, name: 'Ana', role: 'owner', createdAt: T0 },
  { id: BETO, roomId: ROOM, name: 'Beto', role: 'member', createdAt: T0 },
  { id: CARLA, roomId: ROOM, name: 'Carla', role: 'member', createdAt: T0 },
];

export function sym(name: string, o: Partial<SymbolChange> = {}): SymbolChange {
  return {
    name,
    kind: 'function',
    exported: true,
    change: 'modified',
    signatureChanged: true,
    signatureHash: h(`${name}-new`),
    previousSignatureHash: h(`${name}-old`),
    ...o,
  };
}

export function file(
  path: string,
  symbols: SymbolChange[] = [],
  imports: ImportRef[] = [],
  o: Partial<FileChange> = {},
): FileChange {
  return {
    path,
    status: 'modified',
    previousPath: null,
    language: 'typescript',
    symbols,
    imports,
    ...o,
  };
}

export function ws(
  memberId: string,
  files: FileChange[],
  o: { agentId?: string | null; clientId?: string } = {},
): WorkingSet {
  return {
    roomId: ROOM,
    memberId,
    clientId: o.clientId ?? `client-${memberId}`,
    agentId: o.agentId === undefined ? `agt_${memberId.slice(4)}` : o.agentId,
    branch: 'main',
    baseCommit: 'abc123',
    files,
    generatedAt: T0,
    receivedAt: T0,
  };
}

export function claim(memberId: string, o: Partial<Claim> = {}): Claim {
  return {
    id: `clm_${memberId.slice(4)}${o.pattern?.replace(/[^a-z]/gi, '') ?? ''}`,
    roomId: ROOM,
    memberId,
    agentId: `agt_${memberId.slice(4)}`,
    kind: 'path',
    pattern: 'src/api/**',
    fileGlob: null,
    taskId: null,
    reason: null,
    createdAt: T0,
    expiresAt: null,
    releasedAt: null,
    ...o,
  };
}

export function contract(o: Partial<Contract> = {}): Contract {
  return {
    id: 'ctr_users',
    roomId: ROOM,
    name: 'users-api',
    kind: 'typescript',
    description: '',
    ownerMemberId: ANA,
    ownerAgentId: null,
    consumers: [{ memberId: BETO, agentId: null }],
    version: 1,
    content: 'export interface User { id: string }',
    bindings: { paths: [], symbols: [] },
    declarations: [],
    createdAt: T0,
    updatedAt: T0,
    ...o,
  };
}

export function decl(
  name: string,
  signatureHash: string,
  kind: ContractDeclaration['kind'] = 'interface',
) {
  return { name, kind, signatureHash };
}

export function task(id: string, o: Partial<Task> = {}): Task {
  return {
    id,
    roomId: ROOM,
    title: `Tarea ${id}`,
    description: '',
    status: 'open',
    assigneeAgentId: null,
    assigneeMemberId: null,
    dependsOn: [],
    createdBy: { kind: 'member', memberId: ANA },
    createdAt: T0,
    updatedAt: T0,
    version: 1,
    ...o,
  };
}

export function state(o: Partial<RadarState> = {}): RadarState {
  const agents: Agent[] = [];
  return {
    workingSets: [],
    claims: [],
    contracts: [],
    tasks: [],
    agents,
    members,
    now: T0,
    ...o,
  };
}

// ---------------------------------------------------------------------------
// Real extraction: FileChanges exactly as the daemon would report them.
// ---------------------------------------------------------------------------

let extractor: Extractor | null = null;
export async function radar(): Promise<Extractor> {
  extractor ??= await createExtractor();
  return extractor;
}

/** The FileChange the daemon would send for `before` → `after`. */
export async function diff(path: string, before: string | null, after: string | null) {
  const status = before === null ? 'added' : after === null ? 'deleted' : 'modified';
  return analyzeFile(await radar(), { path, status, before, after }).change;
}

/** What the PreToolUse hook would send for an edit of `path`. */
export async function prospective(path: string, before: string | null, after: string) {
  const p = prospectiveChanges(await radar(), path, before, after);
  if (!p) throw new Error(`not a TS/JS path: ${path}`);
  return { path, symbols: p.symbols, removedSymbols: p.removedSymbols };
}

/** Top-level declarations of a typescript contract, hashed by the radar. */
export async function declarationsOf(source: string): Promise<ContractDeclaration[]> {
  const f = (await radar()).extract(source, 'typescript');
  return f.symbols
    .filter((s) => !s.name.includes('.'))
    .map((s) => ({ name: s.name, kind: s.kind, signatureHash: s.signatureHash }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
