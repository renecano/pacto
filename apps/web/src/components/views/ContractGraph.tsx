'use client';
import type { KeyboardEvent } from 'react';
import { CONTRACT_KIND_LABEL } from '../../lib/labels';
import { GRAPH, type GraphLayout, type PartyNode } from '../../lib/graph';
import s from './views.module.css';

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function Party({ node }: { node: PartyNode }) {
  return (
    <g
      className={node.kind === 'agent' ? s.partyAgent : undefined}
      transform={`translate(${node.x},${node.y})`}
      data-testid={`graph-party-${node.key}`}
    >
      <title>{`${node.label}${node.sub ? ` · ${node.sub}` : ''}`}</title>
      <rect className={s.partyBox} width={GRAPH.partyWidth} height={GRAPH.partyHeight} rx={8} />
      <text className={s.nodeTitle} x={12} y={18}>
        {clip(node.label, 22)}
      </text>
      {node.sub ? (
        <text className={s.nodeSub} x={12} y={34}>
          {clip(node.kind === 'agent' ? `agente · ${node.sub}` : node.sub, 30)}
        </text>
      ) : null}
    </g>
  );
}

/**
 * SVG graph: owners → contracts → consumers. Contract nodes are focusable
 * buttons (Enter/Space selects); edges of the selected contract are
 * highlighted and contracts with pending proposals are marked.
 */
export function ContractGraph({
  layout,
  selectedId,
  onSelect,
}: {
  layout: GraphLayout;
  selectedId: string | null;
  onSelect(id: string): void;
}) {
  const onKey = (e: KeyboardEvent, id: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(id);
    }
  };
  const labelY = 12;
  const top = 22;
  return (
    <svg
      className={s.graph}
      width={layout.width}
      height={layout.height + top}
      viewBox={`0 0 ${layout.width} ${layout.height + top}`}
      role="group"
      aria-label="Grafo de contratos: dueños, contratos y consumidores"
      data-testid="contract-graph"
    >
      <text className={s.graphColumnLabel} x={GRAPH.padding} y={labelY}>
        Dueños
      </text>
      <text className={s.graphColumnLabel} x={layout.contracts[0]?.x ?? 0} y={labelY}>
        Contratos
      </text>
      <text
        className={s.graphColumnLabel}
        x={layout.consumers[0]?.x ?? layout.width - GRAPH.partyWidth}
        y={labelY}
      >
        Consumidores
      </text>
      <g transform={`translate(0,${top})`}>
        {layout.edges.map((e) => {
          const pending =
            layout.contracts.find((c) => c.id === e.contractId)?.pendingProposals ?? 0;
          const cls = [
            s.edge,
            e.kind === 'owns' ? s.edgeOwns : '',
            pending > 0 ? s.edgePending : '',
            e.contractId === selectedId ? s.edgeActive : '',
          ].join(' ');
          return <path key={e.key} className={cls} d={e.d} data-testid={`graph-edge-${e.kind}`} />;
        })}
        {layout.owners.map((n) => (
          <Party key={n.key} node={n} />
        ))}
        {layout.consumers.map((n) => (
          <Party key={n.key} node={n} />
        ))}
        {layout.contracts.map((n) => {
          const selected = n.id === selectedId;
          const c = n.contract;
          const cls = [
            s.node,
            selected ? s.nodeSelected : '',
            n.pendingProposals > 0 ? s.nodePending : '',
          ].join(' ');
          return (
            <g
              key={n.id}
              className={cls}
              transform={`translate(${n.x},${n.y})`}
              role="button"
              tabIndex={0}
              aria-pressed={selected}
              aria-label={`Contrato ${c.name}, ${CONTRACT_KIND_LABEL[c.kind]}, versión ${c.version}, ${c.consumers.length} consumidores${
                n.pendingProposals ? `, ${n.pendingProposals} propuestas pendientes` : ''
              }`}
              onClick={() => onSelect(n.id)}
              onKeyDown={(e) => onKey(e, n.id)}
              data-testid={`graph-contract-${c.name}`}
            >
              <rect
                className={s.nodeBox}
                width={GRAPH.contractWidth}
                height={GRAPH.contractHeight}
                rx={8}
              />
              <text className={s.nodeTitle} x={12} y={22}>
                {clip(c.name, 24)}
              </text>
              <text className={s.nodeSub} x={12} y={42}>
                {CONTRACT_KIND_LABEL[c.kind]} · v{c.version} · {c.consumers.length} consumidores
              </text>
              {n.pendingProposals > 0 ? (
                <text className={s.nodeWarn} x={GRAPH.contractWidth - 12} y={22} textAnchor="end">
                  {n.pendingProposals === 1 ? '1 propuesta' : `${n.pendingProposals} propuestas`}
                </text>
              ) : null}
            </g>
          );
        })}
      </g>
    </svg>
  );
}
