'use client';
import { useEffect, useMemo, useState } from 'react';
import type { Contract, ContractVersion, Proposal } from '@pacto/protocol';
import {
  CONTRACT_KIND_LABEL,
  PROPOSAL_STATUS_LABEL,
  SYMBOL_KIND_LABEL,
  dateTime,
  relativeTime,
} from '../../lib/labels';
import { describeActionError } from '../../lib/errors';
import { layoutContractGraph } from '../../lib/graph';
import { formatRoute } from '../../lib/route';
import { contractById } from '../../lib/selectors';
import { CodeBlock, DiffView } from '../DiffView';
import { ActorChip, AgentName, MemberName } from '../people';
import { useRoom } from '../room-context';
import { ContractGraph } from './ContractGraph';
import {
  Badge,
  Button,
  EmptyState,
  ErrorNote,
  ExpandableText,
  Mono,
  Spinner,
  type Tone,
} from '../ui';
import s from './views.module.css';

const PROPOSAL_TONE: Record<Proposal['status'], Tone> = {
  pending: 'warn',
  approved: 'ok',
  rejected: 'crit',
  superseded: 'neutral',
  withdrawn: 'neutral',
};

export function ContractsView({ selectedId }: { selectedId: string | null }) {
  const { snapshot } = useRoom();
  const layout = useMemo(() => layoutContractGraph(snapshot), [snapshot]);
  const selected = selectedId ? contractById(snapshot, selectedId) : undefined;
  const select = (id: string) => {
    window.location.hash = formatRoute({ view: 'contracts', id: id === selectedId ? null : id });
  };

  return (
    <div className={s.view}>
      <div className={s.header}>
        <div>
          <h1>Contratos</h1>
          <p className={s.subtitle}>
            Interfaces pactadas antes de programar. Un cambio es una propuesta que aprueban los
            humanos de quienes la consumen; al aprobarse, el contrato sube de versión.
          </p>
        </div>
        <div className={s.legend} aria-hidden="true">
          <span>
            <span className={`${s.legendSwatch} ${s.legendDashed}`} />
            es dueño de
          </span>
          <span>
            <span className={s.legendSwatch} />
            lo consume
          </span>
          <span>
            <span className={`${s.legendSwatch} ${s.legendPending}`} />
            propuesta pendiente
          </span>
        </div>
      </div>
      {snapshot.contracts.length === 0 ? (
        <EmptyState title="No hay contratos todavía" testId="contracts-empty">
          Un agente crea un contrato (fragmento OpenAPI, tipo TypeScript, JSON Schema o esquema de
          evento) antes de implementar una interfaz que otro va a consumir.
        </EmptyState>
      ) : (
        <div className={s.graphWrap}>
          <ContractGraph layout={layout} selectedId={selected?.id ?? null} onSelect={select} />
        </div>
      )}
      {selectedId && !selected ? (
        <ErrorNote testId="contract-missing">Ese contrato no existe en esta room.</ErrorNote>
      ) : null}
      {selected ? <ContractDetail contract={selected} /> : null}
      {snapshot.contracts.length > 0 && !selected ? (
        <p className={s.meta}>
          Selecciona un contrato del grafo para ver sus versiones, contenido y propuestas.
        </p>
      ) : null}
    </div>
  );
}

interface Detail {
  versions: ContractVersion[];
  proposals: Proposal[];
}

function ContractDetail({ contract }: { contract: Contract }) {
  const { store, snapshot, now } = useRoom();
  const [fetched, setFetched] = useState<{
    key: string;
    detail: Detail | null;
    error: string | null;
  } | null>(null);
  const [picked, setPicked] = useState<{
    contractId: string;
    base: number;
    version: number;
  } | null>(null);
  const [reload, setReload] = useState(0);
  // Refetch when the contract or its proposals change (new version, new review...).
  const proposalStamp = snapshot.proposals
    .filter((p) => p.contractId === contract.id)
    .map((p) => `${p.id}:${p.status}:${p.reviews.length}`)
    .join('|');
  const key = `${contract.id}|${contract.version}|${contract.updatedAt}|${proposalStamp}|${reload}`;

  useEffect(() => {
    let cancelled = false;
    store.client
      .call('getContract', { params: { id: contract.id } })
      .then((res) => {
        if (cancelled) return;
        const versions = [...res.versions].sort((a, b) => b.version - a.version);
        setFetched({ key, detail: { versions, proposals: res.proposals }, error: null });
      })
      .catch((err: unknown) => {
        if (!cancelled) setFetched({ key, detail: null, error: describeActionError(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [store, contract.id, key]);

  // While a refetch runs, keep showing the last detail of this same contract.
  const current = fetched && fetched.key.startsWith(`${contract.id}|`) ? fetched : null;
  const detail = current?.detail ?? null;
  const error = current?.key === key ? current.error : null;
  // A version picked by hand holds until the contract moves to a new version.
  const version =
    picked && picked.contractId === contract.id && picked.base === contract.version
      ? picked.version
      : contract.version;
  const setVersion = (v: number) =>
    setPicked({ contractId: contract.id, base: contract.version, version: v });

  const shown = detail?.versions.find((v) => v.version === version);
  const previous = detail?.versions.find((v) => v.version === version - 1);
  const proposals =
    detail?.proposals ?? snapshot.proposals.filter((p) => p.contractId === contract.id);

  return (
    <section
      className={s.card}
      data-testid={`contract-detail-${contract.name}`}
      aria-label={`Contrato ${contract.name}`}
    >
      <div className={s.cardHeader}>
        <span className={s.cardTitle}>
          <Mono>{contract.name}</Mono>
        </span>
        <Badge>{CONTRACT_KIND_LABEL[contract.kind]}</Badge>
        <Badge tone="accent">v{contract.version}</Badge>
        <span className={s.grow} />
        <span className={s.meta} title={dateTime(contract.updatedAt)}>
          actualizado {relativeTime(contract.updatedAt, now)}
        </span>
      </div>
      {contract.description ? (
        <ExpandableText text={contract.description} className={s.dim} />
      ) : null}
      <div className={s.row}>
        <span className={s.subhead}>Dueño</span>
        {contract.ownerAgentId ? (
          <AgentName id={contract.ownerAgentId} />
        ) : (
          <MemberName id={contract.ownerMemberId} />
        )}
      </div>
      <div className={s.row}>
        <span className={s.subhead}>Consumidores</span>
        {contract.consumers.length === 0 ? <span className={s.meta}>ninguno</span> : null}
        {contract.consumers.map((c) => (
          <Badge key={`${c.memberId}:${c.agentId ?? ''}`}>
            {c.agentId ? <AgentName id={c.agentId} /> : <MemberName id={c.memberId} />}
          </Badge>
        ))}
      </div>

      <div className={s.detailGrid}>
        <div className={s.stack}>
          <span className={s.subhead}>Versiones</span>
          {!detail && !error ? <Spinner label="Cargando versiones" /> : null}
          {error ? (
            <div className={s.stack}>
              <ErrorNote>{error}</ErrorNote>
              <Button size="small" onClick={() => setReload((n) => n + 1)}>
                Reintentar
              </Button>
            </div>
          ) : null}
          <div className={s.versionList} data-testid="contract-versions">
            {detail?.versions.map((v) => (
              <button
                key={v.version}
                type="button"
                className={s.versionButton}
                aria-pressed={v.version === version}
                onClick={() => setVersion(v.version)}
              >
                <span>
                  <strong>v{v.version}</strong>
                  {v.version === contract.version ? (
                    <span className={s.meta}> · vigente</span>
                  ) : null}
                </span>
                <span className={s.meta}>{relativeTime(v.createdAt, now)}</span>
              </button>
            ))}
          </div>
          <span className={s.subhead}>Bindings</span>
          {contract.bindings.paths.length + contract.bindings.symbols.length === 0 ? (
            <span className={s.meta}>Sin rutas ni símbolos vinculados.</span>
          ) : null}
          <div className={s.chips}>
            {contract.bindings.paths.map((p) => (
              <Mono key={`p:${p}`}>{p}</Mono>
            ))}
            {contract.bindings.symbols.map((sym) => (
              <Badge key={`s:${sym}`} tone="accent">
                {sym}
              </Badge>
            ))}
          </div>
          {contract.declarations.length > 0 ? (
            <>
              <span className={s.subhead}>Declaraciones</span>
              <table className={s.table} data-testid="contract-declarations">
                <thead>
                  <tr>
                    <th scope="col">Nombre</th>
                    <th scope="col">Tipo</th>
                    <th scope="col">Firma</th>
                  </tr>
                </thead>
                <tbody>
                  {contract.declarations.map((d) => (
                    <tr key={d.name}>
                      <td>
                        <Mono>{d.name}</Mono>
                      </td>
                      <td>{SYMBOL_KIND_LABEL[d.kind]}</td>
                      <td>
                        <Mono title={d.signatureHash}>{d.signatureHash.slice(0, 10)}</Mono>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : null}
        </div>

        <div className={s.stack}>
          {shown ? (
            <>
              <div className={s.row}>
                <span className={s.subhead}>Contenido de v{shown.version}</span>
                <span className={s.meta}>por</span>
                <ActorChip actor={shown.author} compact />
              </div>
              <CodeBlock
                text={shown.content}
                label={`Contenido de ${contract.name} v${shown.version}`}
                testId="contract-content"
              />
              {previous ? (
                <DiffView
                  before={previous.content}
                  after={shown.content}
                  beforeLabel={`v${previous.version}`}
                  afterLabel={`v${shown.version}`}
                  testId="contract-version-diff"
                />
              ) : null}
            </>
          ) : (
            <CodeBlock
              text={contract.content}
              label={`Contenido de ${contract.name}`}
              testId="contract-content"
            />
          )}

          <span className={s.subhead}>Propuestas</span>
          {proposals.length === 0 ? <span className={s.meta}>Sin propuestas.</span> : null}
          {proposals.map((p) => (
            <div
              key={p.id}
              className={`${s.card} ${p.status === 'pending' ? s.cardHighlight : ''}`}
              data-testid={`contract-proposal-${p.id}`}
            >
              <div className={s.cardHeader}>
                <Badge tone={PROPOSAL_TONE[p.status]}>{PROPOSAL_STATUS_LABEL[p.status]}</Badge>
                <span className={s.meta}>sobre v{p.baseVersion}</span>
                <ActorChip actor={p.proposedBy} compact />
                <span className={s.grow} />
                <span className={s.meta}>{relativeTime(p.createdAt, now)}</span>
              </div>
              <ExpandableText text={p.summary} />
              {p.reviews.map((r) => (
                <div key={r.memberId} className={s.row}>
                  <Badge tone={r.decision === 'approve' ? 'ok' : 'crit'}>
                    {r.decision === 'approve' ? 'aprobó' : 'rechazó'}
                  </Badge>
                  <MemberName id={r.memberId} />
                  {r.comment ? (
                    <ExpandableText text={r.comment} limit={160} className={s.dim} />
                  ) : null}
                </div>
              ))}
              {p.status === 'pending' ? (
                <a href={formatRoute({ view: 'approvals', id: null })} className={s.meta}>
                  Revisar en aprobaciones
                </a>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
