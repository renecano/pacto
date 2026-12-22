import { and, asc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import {
  LIMITS,
  type ActorRef,
  type Contract,
  type ContractConsumer,
  type CreateContractRequest,
  type Proposal,
  type ProposalReview,
  type ProposeChangeRequest,
  type ReviewProposalRequest,
  type UpdateConsumersRequest,
} from '@pacto/protocol';
import type { AuthCtx, Core, Writer } from '../core.js';
import type { DbOrTx } from '../db/client.js';
import { toContract, toContractVersion, toProposal } from '../db/mappers.js';
import { contracts, contractVersions, proposals } from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound, versionMismatch } from '../errors.js';
import { newId } from '../ids.js';
import { findAgent, findMember } from '../services/lookup.js';
import { insertMessage } from '../services/tasks.js';
import { analyzeContract, dedupeConsumers, normalizeBindings } from './validate.js';

// ---------------------------------------------------------------------------
// The approval rule
// ---------------------------------------------------------------------------

/**
 * Humans whose approval a change needs: the members behind every consumer,
 * plus the owner when someone else proposes, minus the proposer's own member
 * (nobody approves their own change). An empty result means nobody else
 * depends on the contract, so the change applies at once.
 */
export function requiredApproversFor(contract: Contract, proposerMemberId: string): string[] {
  const set = new Set(contract.consumers.map((c) => c.memberId));
  if (contract.ownerMemberId !== proposerMemberId) set.add(contract.ownerMemberId);
  set.delete(proposerMemberId);
  return [...set];
}

/** True when this caller made the proposal: the same agent, or the member behind it. */
export function isProposer(auth: AuthCtx, proposal: Proposal): boolean {
  const by = proposal.proposedBy;
  if (by.kind === 'system') return false;
  if (auth.agent) return by.kind === 'agent' && by.agentId === auth.agent.id;
  return by.memberId === auth.member.id;
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

async function getContractById(db: DbOrTx, roomId: string, id: string): Promise<Contract> {
  const [row] = await db
    .select()
    .from(contracts)
    .where(and(eq(contracts.roomId, roomId), eq(contracts.id, id)));
  if (!row) throw notFound(`contract ${id}`);
  return toContract(row);
}

async function getProposalById(db: DbOrTx, roomId: string, id: string): Promise<Proposal> {
  const [row] = await db
    .select()
    .from(proposals)
    .where(and(eq(proposals.roomId, roomId), eq(proposals.id, id)));
  if (!row) throw notFound(`proposal ${id}`);
  return toProposal(row);
}

async function validateConsumers(
  w: Writer,
  list: readonly ContractConsumer[],
): Promise<ContractConsumer[]> {
  const consumers = dedupeConsumers(list);
  for (const c of consumers) {
    if (!(await findMember(w.tx, w.roomId, c.memberId))) {
      throw badRequest(`consumer member ${c.memberId} is not in this room`);
    }
    if (c.agentId !== null) {
      const agent = await findAgent(w.tx, w.roomId, c.agentId);
      if (!agent) throw badRequest(`consumer agent ${c.agentId} is not in this room`);
      if (agent.memberId !== c.memberId) {
        throw badRequest(`consumer agent ${c.agentId} does not belong to member ${c.memberId}`);
      }
    }
  }
  return consumers;
}

/** "Ana" for a member, "Front (agente de Ana)" for an agent. */
async function actorLabel(w: Writer, actor: ActorRef): Promise<string> {
  if (actor.kind === 'system') return 'Pacto';
  const member = await findMember(w.tx, w.roomId, actor.memberId);
  const name = member?.name ?? 'alguien';
  if (actor.kind === 'member') return name;
  const agent = await findAgent(w.tx, w.roomId, actor.agentId);
  return agent ? `${agent.label} (agente de ${name})` : `un agente de ${name}`;
}

async function memberNames(w: Writer, ids: readonly string[]): Promise<string> {
  const names: string[] = [];
  for (const id of ids) names.push((await findMember(w.tx, w.roomId, id))?.name ?? id);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
}

function clip(text: string, max: number = LIMITS.textLength): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export async function createContract(
  core: Core,
  auth: AuthCtx,
  input: z.output<typeof CreateContractRequest>,
) {
  // Parse before taking the write lock: it is the only slow step.
  const declarations = await analyzeContract(input.kind, input.content);
  const bindings = normalizeBindings(input.bindings);
  return core.write(auth.room.id, auth.actor, async (w) => {
    const [dup] = await w.tx
      .select({ id: contracts.id })
      .from(contracts)
      .where(and(eq(contracts.roomId, auth.room.id), eq(contracts.name, input.name)));
    if (dup) throw conflict(`a contract named "${input.name}" already exists`, { id: dup.id });
    const consumers = await validateConsumers(w, input.consumers ?? []);
    const contract: Contract = {
      id: newId('contract'),
      roomId: auth.room.id,
      name: input.name,
      kind: input.kind,
      description: input.description ?? '',
      ownerMemberId: auth.member.id,
      ownerAgentId: auth.agent?.id ?? null,
      consumers,
      version: 1,
      content: input.content,
      bindings,
      declarations,
      createdAt: w.now,
      updatedAt: w.now,
    };
    await w.tx.insert(contracts).values(contract);
    await w.tx.insert(contractVersions).values({
      contractId: contract.id,
      version: 1,
      content: contract.content,
      bindings,
      author: auth.actor,
      proposalId: null,
      createdAt: w.now,
    });
    await w.emit('contract.created', { contract });
    return { contract };
  });
}

export async function getContract(core: Core, auth: AuthCtx, id: string) {
  return core.read(async (db) => {
    const contract = await getContractById(db, auth.room.id, id);
    const versions = (
      await db
        .select()
        .from(contractVersions)
        .where(eq(contractVersions.contractId, id))
        .orderBy(asc(contractVersions.version))
    ).map(toContractVersion);
    const props = (
      await db
        .select()
        .from(proposals)
        .where(and(eq(proposals.roomId, auth.room.id), eq(proposals.contractId, id)))
        .orderBy(asc(proposals.createdAt))
    ).map(toProposal);
    return { contract, versions, proposals: props };
  });
}

const consumerKey = (c: ContractConsumer) => `${c.memberId}|${c.agentId ?? ''}`;

/**
 * Replace the consumer list. The owner may set any list. Any other member may
 * only add or remove entries for themselves (and their own agents): declaring
 * "I depend on this" is what gives a member a vote on future changes, so the
 * owner cannot be the only one deciding who gets one.
 *
 * The protocol has no dedicated event for metadata changes, so this emits
 * `contract.versioned` with `previousVersion === contract.version` and no
 * proposal: the content version does not move.
 */
export async function updateConsumers(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof UpdateConsumersRequest>,
) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const contract = await getContractById(w.tx, auth.room.id, id);
    const consumers = await validateConsumers(w, input.consumers);
    const before = new Set(contract.consumers.map(consumerKey));
    const after = new Set(consumers.map(consumerKey));
    const touched = [
      ...contract.consumers.filter((c) => !after.has(consumerKey(c))),
      ...consumers.filter((c) => !before.has(consumerKey(c))),
    ];
    if (touched.length === 0) return { contract };
    if (
      contract.ownerMemberId !== auth.member.id &&
      touched.some((c) => c.memberId !== auth.member.id)
    ) {
      throw forbidden(
        'only the contract owner can change other consumers; you may add or remove yourself',
      );
    }
    const next: Contract = { ...contract, consumers, updatedAt: w.now };
    await w.tx
      .update(contracts)
      .set({ consumers, updatedAt: w.now })
      .where(eq(contracts.id, contract.id));
    await w.emit('contract.versioned', {
      contract: next,
      previousVersion: contract.version,
      proposalId: null,
    });
    return { contract: next };
  });
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

async function saveProposal(w: Writer, p: Proposal) {
  await w.tx
    .update(proposals)
    .set({ status: p.status, reviews: p.reviews, resolvedAt: p.resolvedAt })
    .where(eq(proposals.id, p.id));
}

/**
 * An approved proposal becomes the next version of its contract. Pending
 * proposals written against the old version are superseded (their authors
 * must re-propose on top of the new one), and the whole room is told.
 */
async function applyApproved(
  w: Writer,
  contract: Contract,
  proposal: Proposal,
  approvedBy: readonly string[],
): Promise<Contract> {
  const declarations = await analyzeContract(contract.kind, proposal.content);
  const next: Contract = {
    ...contract,
    version: contract.version + 1,
    content: proposal.content,
    bindings: proposal.bindings,
    declarations,
    updatedAt: w.now,
  };
  await w.tx
    .update(contracts)
    .set({
      version: next.version,
      content: next.content,
      bindings: next.bindings,
      declarations: next.declarations,
      updatedAt: next.updatedAt,
    })
    .where(eq(contracts.id, contract.id));
  await w.tx.insert(contractVersions).values({
    contractId: contract.id,
    version: next.version,
    content: next.content,
    bindings: next.bindings,
    author: proposal.proposedBy,
    proposalId: proposal.id,
    createdAt: w.now,
  });
  await w.emit('contract.versioned', {
    contract: next,
    previousVersion: contract.version,
    proposalId: proposal.id,
  });

  const stale = (
    await w.tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.contractId, contract.id), eq(proposals.status, 'pending')))
  )
    .map(toProposal)
    .filter((p) => p.id !== proposal.id && p.baseVersion < next.version);
  for (const p of stale) {
    const superseded: Proposal = { ...p, status: 'superseded', resolvedAt: w.now };
    await saveProposal(w, superseded);
    await w.emit('proposal.resolved', { proposal: superseded });
  }

  // Only Pacto's own words go in a system message: the proposer's summary is
  // someone else's text and must not reach agents under Pacto's trust label.
  const author = await actorLabel(w, proposal.proposedBy);
  const how =
    approvedBy.length > 0
      ? `aprobada por ${await memberNames(w, approvedBy)}`
      : 'sin consumidores que debieran aprobarla';
  await insertMessage(w, {
    from: { kind: 'system' },
    to: { kind: 'broadcast' },
    threadId: null,
    body: clip(
      `El contrato ${contract.name} pasó de la versión ${contract.version} a la ${next.version}: ` +
        `se aplicó la propuesta de ${author} (${how}). ` +
        `Si tu código implementa o consume este contrato, revisa la versión ${next.version} antes de seguir.` +
        (stale.length > 0
          ? ` ${stale.length} propuesta(s) pendiente(s) sobre la versión anterior quedaron reemplazadas: hay que volver a proponerlas sobre la ${next.version}.`
          : ''),
    ),
    taskChangeRequestId: null,
  });
  return next;
}

export async function proposeChange(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof ProposeChangeRequest>,
) {
  const [kindRow] = await core.db
    .select({ kind: contracts.kind })
    .from(contracts)
    .where(and(eq(contracts.roomId, auth.room.id), eq(contracts.id, id)));
  if (!kindRow) throw notFound(`contract ${id}`);
  // Validate the new content before taking the write lock.
  await analyzeContract(kindRow.kind, input.content);
  const proposedBindings = input.bindings ? normalizeBindings(input.bindings) : null;

  return core.write(auth.room.id, auth.actor, async (w) => {
    const contract = await getContractById(w.tx, auth.room.id, id);
    if (input.baseVersion !== contract.version) throw versionMismatch(contract.version);
    const bindings = proposedBindings ?? contract.bindings;
    if (input.content === contract.content && sameJson(bindings, contract.bindings)) {
      throw badRequest('the proposal does not change the contract');
    }
    const requiredApprovers = requiredApproversFor(contract, auth.member.id);
    let proposal: Proposal = {
      id: newId('proposal'),
      roomId: auth.room.id,
      contractId: contract.id,
      baseVersion: contract.version,
      content: input.content,
      bindings,
      summary: input.summary,
      proposedBy: auth.actor,
      status: 'pending',
      requiredApprovers,
      reviews: [],
      createdAt: w.now,
      resolvedAt: null,
    };
    await w.tx.insert(proposals).values(proposal);
    await w.emit('proposal.created', { proposal });

    if (requiredApprovers.length === 0) {
      proposal = { ...proposal, status: 'approved', resolvedAt: w.now };
      await saveProposal(w, proposal);
      await w.emit('proposal.resolved', { proposal });
      const next = await applyApproved(w, contract, proposal, []);
      return { proposal, contract: next };
    }

    const author = await actorLabel(w, auth.actor);
    for (const memberId of requiredApprovers) {
      await insertMessage(w, {
        from: { kind: 'system' },
        to: { kind: 'member', memberId },
        threadId: null,
        body:
          `${author} propone un cambio al contrato ${contract.name} ` +
          `(versión ${contract.version} → ${contract.version + 1}) y necesita tu aprobación. ` +
          'Revísalo y apruébalo o recházalo desde el dashboard de Pacto.',
        taskChangeRequestId: null,
      });
    }
    return { proposal, contract };
  });
}

export async function reviewProposal(
  core: Core,
  auth: AuthCtx,
  id: string,
  input: z.output<typeof ReviewProposalRequest>,
) {
  // The route is member-only already; this guards direct callers too.
  if (auth.agent) throw forbidden('only humans review contract proposals');
  return core.write(auth.room.id, auth.actor, async (w) => {
    const proposal = await getProposalById(w.tx, auth.room.id, id);
    if (proposal.status !== 'pending') throw conflict(`proposal is already ${proposal.status}`);
    if (isProposer(auth, proposal)) {
      throw forbidden('you cannot review your own proposal');
    }
    if (!proposal.requiredApprovers.includes(auth.member.id)) {
      throw forbidden('your approval is not required for this proposal', {
        requiredApprovers: proposal.requiredApprovers,
      });
    }
    if (proposal.reviews.some((r) => r.memberId === auth.member.id)) {
      throw conflict('you already reviewed this proposal');
    }
    const contract = await getContractById(w.tx, auth.room.id, proposal.contractId);
    if (proposal.baseVersion !== contract.version) {
      // Unreachable while approvals supersede stale proposals atomically; kept as a guard.
      throw versionMismatch(contract.version);
    }

    const review: ProposalReview = {
      memberId: auth.member.id,
      decision: input.decision,
      comment: input.comment ?? null,
      at: w.now,
    };
    let next: Proposal = { ...proposal, reviews: [...proposal.reviews, review] };
    await saveProposal(w, next);
    await w.emit('proposal.reviewed', { proposal: next, review });

    if (input.decision === 'reject') {
      next = { ...next, status: 'rejected', resolvedAt: w.now };
      await saveProposal(w, next);
      await w.emit('proposal.resolved', { proposal: next });
      // From the reviewer, so the proposer's agent sees a human's words as such.
      const by = proposal.proposedBy;
      if (by.kind !== 'system') {
        await insertMessage(w, {
          from: auth.actor,
          to:
            by.kind === 'agent'
              ? { kind: 'agent', agentId: by.agentId }
              : { kind: 'member', memberId: by.memberId },
          threadId: null,
          body: clip(
            `Rechacé tu propuesta al contrato ${contract.name} (versión ${contract.version}).` +
              (review.comment ? ` Motivo: ${review.comment}` : ''),
          ),
          taskChangeRequestId: null,
        });
      }
      return { proposal: next, contract };
    }

    const approvedBy = next.reviews.filter((r) => r.decision === 'approve').map((r) => r.memberId);
    if (!next.requiredApprovers.every((m) => approvedBy.includes(m))) {
      return { proposal: next, contract };
    }
    next = { ...next, status: 'approved', resolvedAt: w.now };
    await saveProposal(w, next);
    await w.emit('proposal.resolved', { proposal: next });
    const versioned = await applyApproved(w, contract, next, approvedBy);
    return { proposal: next, contract: versioned };
  });
}

export async function withdrawProposal(core: Core, auth: AuthCtx, id: string) {
  return core.write(auth.room.id, auth.actor, async (w) => {
    const proposal = await getProposalById(w.tx, auth.room.id, id);
    if (!isProposer(auth, proposal)) throw forbidden('only the proposer can withdraw a proposal');
    if (proposal.status !== 'pending') throw conflict(`proposal is already ${proposal.status}`);
    const next: Proposal = { ...proposal, status: 'withdrawn', resolvedAt: w.now };
    await saveProposal(w, next);
    await w.emit('proposal.resolved', { proposal: next });
    const contract = await getContractById(w.tx, auth.room.id, proposal.contractId);
    return { proposal: next, contract };
  });
}
