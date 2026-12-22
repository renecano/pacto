import * as contracts from '../contracts/service.js';
import { loadExtractor } from '../radar/extractor.js';
import { installReconciler } from '../radar/reconcile.js';
import * as radar from '../radar/service.js';
import type { ServerModule } from '../server.js';

/**
 * Contracts with human approval and the radar (working sets → cross-check →
 * alerts). Mounts the contract, proposal, radar and alert routes, handles
 * WebSocket `radar.report` frames, and keeps alerts reconciled after every
 * change to tasks, claims, contracts or working sets.
 */
export const contractsRadarModule: ServerModule = (core) => {
  installReconciler(core);
  // Warm the tree-sitter grammars up front; a failure surfaces on first use.
  loadExtractor().catch(() => undefined);
  return {
    handlers: {
      createContract: async ({ auth, body }) => contracts.createContract(core, auth, body),
      getContract: async ({ auth, params }) => contracts.getContract(core, auth, params.id!),
      updateConsumers: async ({ auth, params, body }) =>
        contracts.updateConsumers(core, auth, params.id!, body),
      proposeChange: async ({ auth, params, body }) =>
        contracts.proposeChange(core, auth, params.id!, body),
      reviewProposal: async ({ auth, params, body }) =>
        contracts.reviewProposal(core, auth, params.id!, body),
      withdrawProposal: async ({ auth, params }) =>
        contracts.withdrawProposal(core, auth, params.id!),
      radarReport: async ({ auth, body }) => radar.radarReport(core, auth, body),
      checkEdit: async ({ auth, body }) => radar.checkEdit(core, auth, body),
      resolveAlert: async ({ auth, params, body }) =>
        radar.resolveAlert(core, auth, params.id!, body),
    },
    onRadarReport: async (auth, report) => (await radar.radarReport(core, auth, report)).alerts,
  };
};
