import {
  claimCovers,
  isClaimActive,
  type CheckEditRequest,
  type CheckEditResponse,
  type Claim,
  type Contract,
  type EditVerdictReason,
  type Member,
  type WorkingSet,
} from '@pacto/protocol';
import { ContractScope, byCode, leafChanges, listEs, uniq } from './shared.js';

export interface CheckEditState {
  claims: readonly Claim[];
  contracts: readonly Contract[];
  workingSets: readonly WorkingSet[];
  members: readonly Member[];
  now: number;
}

/**
 * PreToolUse verdict for a pending edit by `memberId`'s agent.
 *
 * `deny` only when the edit makes code diverge from an approved typescript
 * contract: the new signature differs from the declaration AND the edit
 * changes the signature (a new symbol, or a different hash than before).
 * Editing the body of a symbol that already diverged is allowed; an edit
 * that brings a symbol into compliance is always allowed. Removing a
 * declared symbol from a bound file is a violation.
 *
 * `warn` for foreign claims, for symbols another member is changing right
 * now (collision), and for shape changes to code bound to a contract that
 * cannot be compared structurally (drift). Otherwise `allow`.
 */
export function checkEditVerdict(
  state: CheckEditState,
  memberId: string,
  req: CheckEditRequest,
): CheckEditResponse {
  const names = new Map(state.members.map((m) => [m.id, m.name]));
  const name = (id: string) => names.get(id) ?? 'alguien';
  const removed = uniq(req.removedSymbols ?? []);
  const touched = uniq([...req.symbols.map((s) => s.name), ...removed]);
  const reasons: EditVerdictReason[] = [];

  // Contracts: violations (deny) and drift (warn).
  for (const contract of state.contracts) {
    const scope = new ContractScope(contract);
    const violating: string[] = [];
    const uncertainRemovals: string[] = [];
    const drifting: string[] = [];
    for (const s of req.symbols) {
      const d = scope.declarationFor(req.path, s.name, s.exported);
      if (d) {
        const changesSignature =
          s.previousSignatureHash === null || s.previousSignatureHash !== s.signatureHash;
        if (changesSignature && s.signatureHash !== d.signatureHash) violating.push(s.name);
        continue;
      }
      const reshaped =
        s.previousSignatureHash !== null && s.previousSignatureHash !== s.signatureHash;
      if (
        reshaped &&
        !scope.coversByDeclaration(req.path, s.name, s.exported) &&
        scope.binds(req.path, s.name, s.exported)
      ) {
        drifting.push(s.name);
      }
    }
    for (const r of removed) {
      if (scope.declarations.has(r)) {
        // Without bindings the server cannot tell the implementation from a
        // namesake (removals carry no hash), so it warns instead of blocking.
        if (scope.boundPath(req.path)) violating.push(r);
        else if (!scope.pathsBound) uncertainRemovals.push(r);
        continue;
      }
      if (!scope.coversByDeclaration(req.path, r, true) && scope.binds(req.path, r, true)) {
        drifting.push(r);
      }
    }

    const label = `${contract.name} v${contract.version}`;
    if (violating.length) {
      const gone = violating.filter((v) => removed.includes(v));
      reasons.push({
        kind: 'contract',
        severity: 'critical',
        message:
          `Pacto bloquea esta edición: ${listEs(violating)} dejaría de coincidir con el contrato aprobado ${label}` +
          (gone.length ? ` (elimina ${listEs(gone)})` : '') +
          `. Si el cambio es necesario, usa la herramienta de Pacto para proponer un cambio al contrato ${contract.name} ` +
          'y espera a que lo aprueben los humanos de los consumidores; si no, ajusta la edición a la forma acordada.',
        claimId: null,
        contractId: contract.id,
        symbols: violating,
      });
    }
    if (uncertainRemovals.length) {
      reasons.push({
        kind: 'contract',
        severity: 'warning',
        message:
          `Esta edición elimina ${listEs(uncertainRemovals)}, que está declarado en el contrato ${label}. ` +
          `Si es su implementación, primero propón el cambio al contrato ${contract.name} con la herramienta de Pacto.`,
        claimId: null,
        contractId: contract.id,
        symbols: uncertainRemovals,
      });
    }
    if (drifting.length) {
      reasons.push({
        kind: 'contract',
        severity: 'warning',
        message:
          `${req.path} está ligado al contrato ${label} (${contract.kind}) y esta edición cambia la forma de ` +
          `${listEs(drifting)}. Confirma que el contrato sigue valiendo; si no, propón un cambio al contrato ` +
          `${contract.name} con la herramienta de Pacto antes de seguir.`,
        claimId: null,
        contractId: contract.id,
        symbols: drifting,
      });
    }
  }

  // Claims of other members covering the file or the touched symbols.
  for (const claim of state.claims) {
    if (claim.memberId === memberId || !isClaimActive(claim, state.now)) continue;
    if (!claimCovers(claim, req.path, touched)) continue;
    const owner = name(claim.memberId);
    reasons.push({
      kind: 'claim',
      severity: 'warning',
      message:
        `${claim.kind === 'path' ? 'La ruta' : 'El símbolo'} ${claim.pattern} está reservado por ${owner}. ` +
        `Puedes seguir, pero coordina con ${owner} por mensaje en Pacto antes de cambiar su zona.`,
      claimId: claim.id,
      contractId: null,
      symbols:
        claim.kind === 'symbol' ? touched.filter((t) => claimCovers(claim, req.path, [t])) : [],
    });
  }

  // Other members changing the same symbols of the same file right now.
  const mine = new Set(leafChanges(touched.map((n) => ({ name: n }))).map((s) => s.name));
  const byMember = new Map<string, Set<string>>();
  for (const ws of state.workingSets) {
    if (ws.memberId === memberId) continue;
    for (const f of ws.files) {
      if (f.path !== req.path) continue;
      for (const s of leafChanges(f.symbols)) {
        if (!mine.has(s.name)) continue;
        const set = byMember.get(ws.memberId) ?? new Set<string>();
        set.add(s.name);
        byMember.set(ws.memberId, set);
      }
    }
  }
  for (const [other, set] of [...byMember].sort(([a], [b]) => byCode(a, b))) {
    const symbols = [...set].sort();
    reasons.push({
      kind: 'collision',
      severity: 'warning',
      message:
        `${name(other)} tiene cambios sin commit en ${listEs(symbols)} de ${req.path}. ` +
        `Si sigues, habrá conflicto al juntar las ramas: coordina con ${name(other)} por mensaje en Pacto antes de editar.`,
      claimId: null,
      contractId: null,
      symbols,
    });
  }

  const deny = reasons.some((r) => r.kind === 'contract' && r.severity === 'critical');
  return { decision: deny ? 'deny' : reasons.length ? 'warn' : 'allow', reasons };
}
