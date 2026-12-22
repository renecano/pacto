import type { Contract, RoomSnapshot } from '@pacto/protocol';
import { TOOL_LABEL } from './labels';

/**
 * Deterministic layered layout for the contract graph:
 *
 *   owners  ──owns──▶  contracts  ──consumed by──▶  consumers
 *
 * Three columns. Owners are sorted by name, contracts by (owner position,
 * name) and consumers by the barycenter of the contracts they consume, which
 * keeps edge crossings low without a general graph-layout library. The same
 * snapshot always yields the same coordinates.
 */

export interface PartyNode {
  key: string;
  kind: 'member' | 'agent';
  id: string;
  label: string;
  /** Secondary line: the tool and the human behind an agent. */
  sub: string | null;
  x: number;
  y: number;
}

export interface ContractNode {
  id: string;
  contract: Contract;
  pendingProposals: number;
  x: number;
  y: number;
}

export interface GraphEdge {
  key: string;
  kind: 'owns' | 'consumes';
  from: string;
  to: string;
  /** SVG path data. */
  d: string;
  /** Contract on this edge (for highlighting). */
  contractId: string;
}

export interface GraphLayout {
  width: number;
  height: number;
  owners: PartyNode[];
  contracts: ContractNode[];
  consumers: PartyNode[];
  edges: GraphEdge[];
}

export const GRAPH = {
  partyWidth: 200,
  partyHeight: 44,
  contractWidth: 232,
  contractHeight: 60,
  rowGap: 20,
  columnGap: 120,
  padding: 16,
} as const;

interface PartyRef {
  kind: 'member' | 'agent';
  id: string;
}

function partyKey(p: PartyRef): string {
  return `${p.kind === 'member' ? 'm' : 'a'}:${p.id}`;
}

function describeParty(snap: RoomSnapshot, p: PartyRef): { label: string; sub: string | null } {
  if (p.kind === 'member') {
    const m = snap.members.find((x) => x.id === p.id);
    return { label: m?.name ?? 'integrante desconocido', sub: 'humano' };
  }
  const a = snap.agents.find((x) => x.id === p.id);
  if (!a) return { label: 'agente desconocido', sub: null };
  const owner = snap.members.find((m) => m.id === a.memberId);
  return { label: a.label, sub: `${TOOL_LABEL[a.tool]} · de ${owner?.name ?? '¿?'}` };
}

function ownerOf(c: Contract): PartyRef {
  return c.ownerAgentId
    ? { kind: 'agent', id: c.ownerAgentId }
    : { kind: 'member', id: c.ownerMemberId };
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, 'es') || (a < b ? -1 : a > b ? 1 : 0);
}

function columnY(index: number, count: number, itemHeight: number, totalHeight: number): number {
  const used = count * itemHeight + Math.max(0, count - 1) * GRAPH.rowGap;
  const top = (totalHeight - used) / 2;
  return top + index * (itemHeight + GRAPH.rowGap);
}

function curve(x1: number, y1: number, x2: number, y2: number): string {
  const mid = (x1 + x2) / 2;
  return `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`;
}

export function layoutContractGraph(snap: RoomSnapshot): GraphLayout {
  // Owners, sorted by label.
  const ownerRefs = new Map<string, PartyRef>();
  for (const c of snap.contracts) ownerRefs.set(partyKey(ownerOf(c)), ownerOf(c));
  const owners = [...ownerRefs.values()]
    .map((p) => ({ ref: p, ...describeParty(snap, p) }))
    .sort((a, b) => compareText(a.label, b.label) || compareText(partyKey(a.ref), partyKey(b.ref)));
  const ownerIndex = new Map(owners.map((o, i) => [partyKey(o.ref), i]));

  // Contracts, grouped by owner.
  const contracts = [...snap.contracts].sort(
    (a, b) =>
      ownerIndex.get(partyKey(ownerOf(a)))! - ownerIndex.get(partyKey(ownerOf(b)))! ||
      compareText(a.name, b.name),
  );
  const contractIndex = new Map(contracts.map((c, i) => [c.id, i]));

  // Consumers, by barycenter of the contracts they consume.
  const consumerRefs = new Map<string, { ref: PartyRef; positions: number[] }>();
  for (const c of contracts) {
    for (const cons of c.consumers) {
      const ref: PartyRef = cons.agentId
        ? { kind: 'agent', id: cons.agentId }
        : { kind: 'member', id: cons.memberId };
      const k = partyKey(ref);
      const entry = consumerRefs.get(k) ?? { ref, positions: [] };
      entry.positions.push(contractIndex.get(c.id)!);
      consumerRefs.set(k, entry);
    }
  }
  const consumers = [...consumerRefs.values()]
    .map((e) => ({
      ref: e.ref,
      bary: e.positions.reduce((s, p) => s + p, 0) / e.positions.length,
      ...describeParty(snap, e.ref),
    }))
    .sort(
      (a, b) =>
        a.bary - b.bary ||
        compareText(a.label, b.label) ||
        compareText(partyKey(a.ref), partyKey(b.ref)),
    );

  const rows = (n: number, h: number) => n * h + Math.max(0, n - 1) * GRAPH.rowGap;
  const innerHeight = Math.max(
    rows(owners.length, GRAPH.partyHeight),
    rows(contracts.length, GRAPH.contractHeight),
    rows(consumers.length, GRAPH.partyHeight),
    GRAPH.contractHeight,
  );
  const height = innerHeight + GRAPH.padding * 2;
  const xOwners = GRAPH.padding;
  const xContracts = xOwners + GRAPH.partyWidth + GRAPH.columnGap;
  const xConsumers = xContracts + GRAPH.contractWidth + GRAPH.columnGap;
  const width = xConsumers + GRAPH.partyWidth + GRAPH.padding;

  const ownerNodes: PartyNode[] = owners.map((o, i) => ({
    key: `owner:${partyKey(o.ref)}`,
    kind: o.ref.kind,
    id: o.ref.id,
    label: o.label,
    sub: o.sub,
    x: xOwners,
    y: GRAPH.padding + columnY(i, owners.length, GRAPH.partyHeight, innerHeight),
  }));
  const contractNodes: ContractNode[] = contracts.map((c, i) => ({
    id: c.id,
    contract: c,
    pendingProposals: snap.proposals.filter((p) => p.contractId === c.id && p.status === 'pending')
      .length,
    x: xContracts,
    y: GRAPH.padding + columnY(i, contracts.length, GRAPH.contractHeight, innerHeight),
  }));
  const consumerNodes: PartyNode[] = consumers.map((o, i) => ({
    key: `consumer:${partyKey(o.ref)}`,
    kind: o.ref.kind,
    id: o.ref.id,
    label: o.label,
    sub: o.sub,
    x: xConsumers,
    y: GRAPH.padding + columnY(i, consumers.length, GRAPH.partyHeight, innerHeight),
  }));

  const ownerByKey = new Map(ownerNodes.map((n) => [n.key, n]));
  const consumerByKey = new Map(consumerNodes.map((n) => [n.key, n]));
  const edges: GraphEdge[] = [];
  for (const node of contractNodes) {
    const c = node.contract;
    const owner = ownerByKey.get(`owner:${partyKey(ownerOf(c))}`)!;
    const cy = node.y + GRAPH.contractHeight / 2;
    edges.push({
      key: `owns:${owner.key}->${c.id}`,
      kind: 'owns',
      from: owner.key,
      to: c.id,
      contractId: c.id,
      d: curve(owner.x + GRAPH.partyWidth, owner.y + GRAPH.partyHeight / 2, node.x, cy),
    });
    const seen = new Set<string>();
    for (const cons of c.consumers) {
      const k = `consumer:${partyKey(cons.agentId ? { kind: 'agent', id: cons.agentId } : { kind: 'member', id: cons.memberId })}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const target = consumerByKey.get(k)!;
      edges.push({
        key: `consumes:${c.id}->${k}`,
        kind: 'consumes',
        from: c.id,
        to: target.key,
        contractId: c.id,
        d: curve(node.x + GRAPH.contractWidth, cy, target.x, target.y + GRAPH.partyHeight / 2),
      });
    }
  }

  return {
    width,
    height,
    owners: ownerNodes,
    contracts: contractNodes,
    consumers: consumerNodes,
    edges,
  };
}
