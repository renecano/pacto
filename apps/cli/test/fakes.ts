/**
 * Test-only stand-ins for the server routes that PR 2-B implements (radar
 * cross-check and contracts). They are deliberately simple and canned, but
 * every response is validated against the frozen protocol schemas, so the
 * CLI is tested against exactly the wire format B must produce.
 */
import { randomBytes } from 'node:crypto';
import {
  CheckEditResponse,
  Contract,
  ContractDetailResponse,
  ProposalResponse,
  RadarReport,
  RadarReportResponse,
  type Alert,
  type CheckEditRequest,
  type WorkingSet,
} from '@pacto/protocol';
import type { AuthCtx } from '@pacto/server/src/core.js';
import { contracts, proposals } from '@pacto/server/src/db/schema.js';
import { forbidden, notFound } from '@pacto/server/src/errors.js';
import type { ServerModule } from '@pacto/server/src/server.js';

export interface RadarRecorder {
  checks: { body: CheckEditRequest; auth: { memberId: string; agentId: string | null } }[];
  reports: RadarReport[];
  /** Programmable verdict for checkEdit. */
  verdict: (req: CheckEditRequest) => CheckEditResponse | Promise<CheckEditResponse>;
  /** Alerts returned in radar.ack. */
  alerts: (auth: AuthCtx) => Alert[];
  /** Agent ids the server does not know (like B's check: the report is refused). */
  unknownAgents: Set<string>;
}

export function newRadarRecorder(): RadarRecorder {
  return {
    checks: [],
    reports: [],
    verdict: () => ({ decision: 'allow', reasons: [] }),
    alerts: () => [],
    unknownAgents: new Set(),
  };
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function fakeAlert(auth: AuthCtx, overrides: Partial<Alert> = {}): Alert {
  return {
    id: id('alr'),
    roomId: auth.room.id,
    kind: 'symbol_collision',
    severity: 'warning',
    fingerprint: `fp-${randomBytes(4).toString('hex')}`,
    title: 'Dos copias de trabajo modifican getUser',
    detail: 'Ana y Beto cambian la misma función.',
    memberIds: [auth.member.id],
    agentIds: [],
    files: ['src/api/users.ts'],
    symbols: ['getUser'],
    contractId: null,
    claimId: null,
    taskId: null,
    status: 'open',
    createdAt: Date.now(),
    resolvedAt: null,
    resolvedBy: null,
    ...overrides,
  };
}

/** checkEdit + radarReport (HTTP) + radar.report (WebSocket), recording their inputs. */
export function fakeRadarModule(rec: RadarRecorder): ServerModule {
  return () => {
    const onReport = async (auth: AuthCtx, report: RadarReport) => {
      if (report.agentId && rec.unknownAgents.has(report.agentId)) {
        throw forbidden('the report names an agent that is not yours');
      }
      rec.reports.push(RadarReport.parse(report));
      return rec.alerts(auth);
    };
    return {
      handlers: {
        checkEdit: async ({ auth, body }) => {
          rec.checks.push({
            body,
            auth: { memberId: auth.member.id, agentId: auth.agent?.id ?? null },
          });
          return CheckEditResponse.parse(await rec.verdict(body));
        },
        radarReport: async ({ auth, body }) => {
          const alerts = await onReport(auth, body);
          const workingSet: WorkingSet = {
            roomId: auth.room.id,
            memberId: auth.member.id,
            clientId: body.clientId,
            agentId: body.agentId ?? null,
            branch: body.branch ?? null,
            baseCommit: body.baseCommit ?? null,
            files: body.files,
            generatedAt: body.generatedAt,
            receivedAt: Date.now(),
          };
          return RadarReportResponse.parse({ workingSet, alerts });
        },
      },
      onRadarReport: onReport,
    };
  };
}

/**
 * Minimal contracts: create (persisted, so the snapshot shows it), get and
 * propose (pending until a human approves; approval is out of scope here).
 */
export function fakeContractsModule(): ServerModule {
  return (core) => ({
    handlers: {
      createContract: async ({ auth, body }) =>
        core.write(auth.room.id, auth.actor, async (w) => {
          const contract = Contract.parse({
            id: id('ctr'),
            roomId: auth.room.id,
            name: body.name,
            kind: body.kind,
            description: body.description ?? '',
            ownerMemberId: auth.member.id,
            ownerAgentId: auth.agent?.id ?? null,
            consumers: body.consumers ?? [],
            version: 1,
            content: body.content,
            bindings: body.bindings ?? { paths: [], symbols: [] },
            declarations: [],
            createdAt: w.now,
            updatedAt: w.now,
          });
          await w.tx.insert(contracts).values(contract);
          await w.emit('contract.created', { contract });
          return { contract };
        }),
      getContract: async ({ auth, params }) => {
        const rows = await core.db.select().from(contracts);
        const row = rows.find((r) => r.id === params.id && r.roomId === auth.room.id);
        if (!row) throw notFound(`contract ${params.id}`);
        const contract = Contract.parse(row);
        return ContractDetailResponse.parse({
          contract,
          versions: [
            {
              contractId: contract.id,
              version: contract.version,
              content: contract.content,
              bindings: contract.bindings,
              author: { kind: 'member', memberId: contract.ownerMemberId },
              proposalId: null,
              createdAt: contract.createdAt,
            },
          ],
          proposals: (await core.db.select().from(proposals)).filter(
            (p) => p.contractId === contract.id,
          ),
        });
      },
      proposeChange: async ({ auth, params, body }) =>
        core.write(auth.room.id, auth.actor, async (w) => {
          const rows = await w.tx.select().from(contracts);
          const contract = Contract.parse(rows.find((r) => r.id === params.id));
          const approvers = [...new Set(contract.consumers.map((c) => c.memberId))];
          const proposal = {
            id: id('prp'),
            roomId: auth.room.id,
            contractId: contract.id,
            baseVersion: body.baseVersion,
            content: body.content,
            bindings: body.bindings ?? contract.bindings,
            summary: body.summary,
            proposedBy: auth.actor,
            status: 'pending' as const,
            requiredApprovers: approvers,
            reviews: [],
            createdAt: w.now,
            resolvedAt: null,
          };
          await w.tx.insert(proposals).values(proposal);
          await w.emit('proposal.created', { proposal });
          return ProposalResponse.parse({ proposal, contract });
        }),
    },
  });
}
