import {
  claimCovers,
  isClaimActive,
  symbolMatches,
  type Agent,
  type Alert,
  type Claim,
  type Contract,
  type ContractDeclaration,
  type FileChange,
  type Member,
  type Severity,
  type SymbolChange,
  type Task,
  type WorkingSet,
} from '@pacto/protocol';
import { importResolvesTo, isRelativeSpecifier } from './resolve.js';
import {
  ContractScope,
  clip,
  clipDetail,
  clipTitle,
  digest,
  leafChanges,
  listEs,
  sorted,
  topLevel,
  uniq,
} from './shared.js';

/** Everything the radar cross-checks. Read from the database, never from files. */
export interface RadarState {
  workingSets: readonly WorkingSet[];
  claims: readonly Claim[];
  contracts: readonly Contract[];
  tasks: readonly Task[];
  agents: readonly Agent[];
  members: readonly Member[];
  now: number;
}

/** An alert the current state calls for. Reconciliation turns these into `Alert` rows. */
export type DesiredAlert = Pick<
  Alert,
  | 'kind'
  | 'severity'
  | 'fingerprint'
  | 'title'
  | 'detail'
  | 'memberIds'
  | 'agentIds'
  | 'files'
  | 'symbols'
  | 'contractId'
  | 'claimId'
  | 'taskId'
>;

/** One changed file in one working copy. */
interface Entry {
  memberId: string;
  agentId: string | null;
  file: FileChange;
}

function entriesOf(workingSets: readonly WorkingSet[]): Entry[] {
  return workingSets.flatMap((ws) =>
    ws.files.map((file) => ({ memberId: ws.memberId, agentId: ws.agentId, file })),
  );
}

/** Accumulates per-member findings for one rule and one subject (claim, contract, ...). */
class Findings {
  private readonly byMember = new Map<
    string,
    { agentIds: Set<string>; files: Set<string>; items: Map<string, SymbolChange[]> }
  >();

  add(e: Entry, symbols: readonly SymbolChange[]) {
    let f = this.byMember.get(e.memberId);
    if (!f) {
      f = { agentIds: new Set(), files: new Set(), items: new Map() };
      this.byMember.set(e.memberId, f);
    }
    if (e.agentId) f.agentIds.add(e.agentId);
    f.files.add(e.file.path);
    const list = f.items.get(e.file.path) ?? [];
    list.push(...symbols);
    f.items.set(e.file.path, list);
  }

  *members() {
    for (const [memberId, f] of [...this.byMember].sort(([a], [b]) => a.localeCompare(b))) {
      const items = [...f.items].sort(([a], [b]) => a.localeCompare(b));
      const symbols = uniq(items.flatMap(([, list]) => list.map((s) => s.name))).sort();
      yield {
        memberId,
        agentIds: sorted(f.agentIds),
        files: sorted(f.files),
        symbols,
        changes: items.flatMap(([path, list]) => list.map((s) => ({ path, s }))),
        /** Stable description of what changed, for fingerprints. */
        keys: sorted(
          items.flatMap(([path, list]) =>
            list.length === 0
              ? [`${path}`]
              : list.map((s) => `${path}#${s.name}#${s.change}#${s.signatureHash ?? '-'}`),
          ),
        ),
      };
    }
  }
}

const hashOf = (s: SymbolChange) => s.signatureHash ?? 'removed';

/** The pure cross-check: which alerts the current state calls for. */
export function crossCheck(state: RadarState): DesiredAlert[] {
  const names = new Map(state.members.map((m) => [m.id, m.name]));
  const name = (id: string) => names.get(id) ?? 'alguien';
  const entries = entriesOf(state.workingSets);
  const out: DesiredAlert[] = [
    ...claimConflicts(state, entries, name),
    ...symbolCollisions(entries, name),
    ...contractRules(state, entries, name),
    ...dependencyBreaks(entries, name),
    ...taskDependencies(state, name),
  ];
  return out.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
}

type NameOf = (memberId: string) => string;

const describeFiles = (files: readonly string[]) =>
  files.length === 1 ? files[0]! : `${files.length} archivos`;

// ---------------------------------------------------------------------------
// 1. claim_conflict: editing what another member reserved
// ---------------------------------------------------------------------------

function claimConflicts(state: RadarState, entries: Entry[], name: NameOf): DesiredAlert[] {
  const out: DesiredAlert[] = [];
  for (const claim of state.claims) {
    if (!isClaimActive(claim, state.now)) continue;
    const found = new Findings();
    for (const e of entries) {
      if (e.memberId === claim.memberId) continue;
      const names = e.file.symbols.map((s) => s.name);
      if (!claimCovers(claim, e.file.path, names)) continue;
      // A path claim reserves the whole file, edits without symbol changes
      // included (they still conflict in git). A symbol claim, only its symbols.
      const covered =
        claim.kind === 'path'
          ? leafChanges(e.file.symbols)
          : e.file.symbols.filter((s) => symbolMatches(claim.pattern, s.name));
      found.add(e, covered);
    }
    for (const f of found.members()) {
      const breaking = f.changes.filter(({ s }) => s.exported && s.signatureChanged);
      const severity: Severity = breaking.length > 0 ? 'critical' : 'warning';
      const what =
        claim.kind === 'path'
          ? `${describeFiles(f.files)} en ${claim.pattern}`
          : listEs(f.symbols.length ? f.symbols : [claim.pattern]);
      const breakingNames = uniq(breaking.map(({ s }) => s.name));
      out.push({
        kind: 'claim_conflict',
        severity,
        fingerprint: `claim_conflict:${claim.id}:${f.memberId}:${digest(f.keys)}`,
        title: clipTitle(
          `${name(f.memberId)} modifica ${what}, reservado por ${name(claim.memberId)}`,
        ),
        detail: clipDetail(
          `${name(claim.memberId)} reservó ${claim.kind === 'path' ? 'la ruta' : 'el símbolo'} ` +
            `${claim.pattern}${claim.fileGlob ? ` (en ${claim.fileGlob})` : ''}. ` +
            `${name(f.memberId)} tiene cambios sin commit ahí: ${describeChanges(f.changes)}.` +
            (breakingNames.length
              ? ` Además cambia la firma de ${listEs(breakingNames)}, que otros pueden estar usando.`
              : '') +
            ` Qué hacer: antes de seguir, ${name(f.memberId)} debe hablar con ${name(claim.memberId)} ` +
            '(mensaje en Pacto) para que libere la reserva o coordinen el cambio; si no, que saque ese cambio de la zona reservada.',
        ),
        memberIds: uniq([f.memberId, claim.memberId]),
        agentIds: uniq([...f.agentIds, ...(claim.agentId ? [claim.agentId] : [])]),
        files: f.files,
        symbols: f.symbols,
        contractId: null,
        claimId: claim.id,
        taskId: claim.taskId,
      });
    }
  }
  return out;
}

function describeChanges(changes: readonly { path: string; s: SymbolChange }[]): string {
  const byPath = new Map<string, string[]>();
  for (const { path, s } of changes) byPath.set(path, [...(byPath.get(path) ?? []), s.name]);
  const paths = uniq([...byPath.keys()]);
  return listEs(
    paths.map((p) => {
      const syms = uniq(byPath.get(p) ?? []);
      return syms.length ? `${p} (${listEs(syms)})` : p;
    }),
    4,
  );
}

// ---------------------------------------------------------------------------
// 2. symbol_collision: two members modify the same symbol of the same file
// ---------------------------------------------------------------------------

function symbolCollisions(entries: Entry[], name: NameOf): DesiredAlert[] {
  // path -> symbol -> member -> { agents, hashes }
  const index = new Map<
    string,
    Map<string, Map<string, { agentIds: Set<string>; hashes: Set<string> }>>
  >();
  for (const e of entries) {
    for (const s of leafChanges(e.file.symbols)) {
      const bySym = index.get(e.file.path) ?? new Map();
      index.set(e.file.path, bySym);
      const byMember = bySym.get(s.name) ?? new Map();
      bySym.set(s.name, byMember);
      const m = byMember.get(e.memberId) ?? {
        agentIds: new Set<string>(),
        hashes: new Set<string>(),
      };
      byMember.set(e.memberId, m);
      if (e.agentId) m.agentIds.add(e.agentId);
      m.hashes.add(hashOf(s));
    }
  }
  const out: DesiredAlert[] = [];
  for (const [path, bySym] of [...index].sort(([a], [b]) => a.localeCompare(b))) {
    const shared = [...bySym].filter(([, byMember]) => byMember.size >= 2);
    if (shared.length === 0) continue;
    const symbols = shared.map(([s]) => s).sort();
    const memberIds = sorted(uniq(shared.flatMap(([, byMember]) => [...byMember.keys()])));
    const agentIds = sorted(
      uniq(
        shared.flatMap(([, byMember]) => [...byMember.values()].flatMap((m) => [...m.agentIds])),
      ),
    );
    const keys = sorted(
      shared.flatMap(([sym, byMember]) =>
        [...byMember].map(([m, v]) => `${sym}#${m}#${sorted(v.hashes).join(',')}`),
      ),
    );
    const who = listEs(memberIds.map(name));
    out.push({
      kind: 'symbol_collision',
      severity: 'critical',
      fingerprint: `symbol_collision:${digest([path, ...keys])}`,
      title: clipTitle(`${who} modifican ${listEs(symbols)} en ${path}`),
      detail: clipDetail(
        `${who} tienen cambios sin commit en los mismos símbolos de ${path}: ${listEs(symbols, 8)}. ` +
          'Cuando se junten las ramas habrá conflicto, y es probable que un cambio pise al otro. ' +
          'Qué hacer: acuerden ya quién sigue con ese código; el otro puede esperar, descartar su cambio ' +
          'o reservar el símbolo en Pacto antes de seguir.',
      ),
      memberIds,
      agentIds,
      files: [path],
      symbols,
      contractId: null,
      claimId: null,
      taskId: null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. contract_violation and 4. contract_drift
// ---------------------------------------------------------------------------

function contractRules(state: RadarState, entries: Entry[], name: NameOf): DesiredAlert[] {
  const out: DesiredAlert[] = [];
  for (const contract of state.contracts) {
    const scope = new ContractScope(contract);
    const violations = new Findings();
    const drift = new Findings();
    for (const e of entries) {
      const path = e.file.path;
      const broken: SymbolChange[] = [];
      for (const s of e.file.symbols) {
        const d = scope.declarationFor(path, s.name, s.exported);
        if (d && violates(s, d, scope.pathsBound)) broken.push(s);
      }
      if (broken.length) violations.add(e, broken);

      const drifted = leafChanges(e.file.symbols).filter(
        (s) =>
          s.signatureChanged &&
          s.change !== 'added' &&
          !scope.coversByDeclaration(path, s.name, s.exported) &&
          scope.binds(path, s.name, s.exported),
      );
      if (drifted.length) drift.add(e, drifted);
    }

    const others = (memberId: string) =>
      uniq([contract.ownerMemberId, ...contract.consumers.map((c) => c.memberId)]).filter(
        (m) => m !== memberId,
      );
    const involved = (memberId: string) =>
      uniq([memberId, contract.ownerMemberId, ...contract.consumers.map((c) => c.memberId)]);

    for (const f of violations.members()) {
      const removed = uniq(
        f.changes.filter(({ s }) => s.change === 'removed').map(({ s }) => s.name),
      );
      const approvers = others(f.memberId).map(name);
      out.push({
        kind: 'contract_violation',
        severity: 'critical',
        fingerprint: `contract_violation:${contract.id}:${f.memberId}:${digest([
          String(contract.version),
          ...f.keys,
        ])}`,
        title: clipTitle(
          `${name(f.memberId)} rompe el contrato ${contract.name} (v${contract.version}): ${listEs(f.symbols)}`,
        ),
        detail: clipDetail(
          `En ${describeChanges(f.changes)}, el código ya no coincide con lo declarado en ` +
            `${contract.name} v${contract.version}` +
            (removed.length ? ` (elimina ${listEs(removed)})` : '') +
            '. Qué hacer: si el cambio es necesario, propón un cambio al contrato ' +
            `${contract.name} con la herramienta de Pacto y espera la aprobación` +
            (approvers.length ? ` de ${listEs(approvers)}` : '') +
            '; si no, vuelve a la forma acordada.',
        ),
        memberIds: involved(f.memberId),
        agentIds: f.agentIds,
        files: f.files,
        symbols: f.symbols,
        contractId: contract.id,
        claimId: null,
        taskId: null,
      });
    }

    for (const f of drift.members()) {
      const structural = contract.kind === 'typescript';
      out.push({
        kind: 'contract_drift',
        severity: 'warning',
        fingerprint: `contract_drift:${contract.id}:${f.memberId}:${digest([
          String(contract.version),
          ...f.keys,
        ])}`,
        title: clipTitle(
          `${name(f.memberId)} cambia ${listEs(f.symbols)}, ligado al contrato ${contract.name}`,
        ),
        detail: clipDetail(
          `En ${describeChanges(f.changes)} cambió la forma de código ligado al contrato ` +
            `${contract.name} (${contract.kind}, v${contract.version}). ` +
            (structural
              ? 'Ese símbolo no está declarado en el contrato, pero vive en código que lo implementa o lo consume. '
              : `Pacto no puede comparar código con un contrato ${contract.kind} símbolo a símbolo. `) +
            `Qué hacer: confirma que ${contract.name} sigue valiendo; si no, propón un cambio al contrato ` +
            `${contract.name} con la herramienta de Pacto antes de seguir.`,
        ),
        memberIds: involved(f.memberId),
        agentIds: f.agentIds,
        files: f.files,
        symbols: f.symbols,
        contractId: contract.id,
        claimId: null,
        taskId: null,
      });
    }
  }
  return out;
}

/**
 * Does this change make the symbol diverge from its contract declaration?
 * Only changes that touch the signature count: a body-only edit of a symbol
 * that already diverged at the base commit is not this working copy's doing.
 * Removing the symbol counts when its file is bound to the contract or when
 * it was the matching implementation.
 */
export function violates(s: SymbolChange, d: ContractDeclaration, pathsBound: boolean): boolean {
  if (s.change === 'removed') return pathsBound || s.previousSignatureHash === d.signatureHash;
  return s.signatureChanged && s.signatureHash !== d.signatureHash;
}

// ---------------------------------------------------------------------------
// 5. dependency_break: changing the shape of something another member imports
// ---------------------------------------------------------------------------

function dependencyBreaks(entries: Entry[], name: NameOf): DesiredAlert[] {
  const out: DesiredAlert[] = [];
  for (const changer of entries) {
    const changed = leafChanges(changer.file.symbols).filter(
      (s) => s.exported && s.signatureChanged && s.change !== 'added',
    );
    if (changed.length === 0) continue;
    const targets = uniq([changer.file.path, changer.file.previousPath].filter((p) => p !== null));

    // importer member -> { agents, importer files, symbols used }
    const byImporter = new Map<
      string,
      { agentIds: Set<string>; files: Set<string>; used: Map<string, SymbolChange> }
    >();
    for (const imp of entries) {
      if (imp.memberId === changer.memberId) continue;
      for (const ref of imp.file.imports) {
        if (!isRelativeSpecifier(ref.from)) continue;
        if (!targets.some((t) => importResolvesTo(imp.file.path, ref.from, t))) continue;
        const all = ref.names.includes('*');
        const hits = changed.filter((s) => all || ref.names.includes(topLevel(s.name)));
        if (hits.length === 0) continue;
        const g = byImporter.get(imp.memberId) ?? {
          agentIds: new Set<string>(),
          files: new Set<string>(),
          used: new Map<string, SymbolChange>(),
        };
        byImporter.set(imp.memberId, g);
        if (imp.agentId) g.agentIds.add(imp.agentId);
        g.files.add(imp.file.path);
        for (const s of hits) g.used.set(s.name, s);
      }
    }

    for (const [importer, g] of [...byImporter].sort(([a], [b]) => a.localeCompare(b))) {
      const symbols = sorted(g.used.keys());
      const importers = sorted(g.files);
      const path = changer.file.path;
      out.push({
        kind: 'dependency_break',
        severity: 'warning',
        fingerprint: `dependency_break:${changer.memberId}:${importer}:${digest([
          path,
          ...importers,
          ...symbols.map((s) => `${s}#${hashOf(g.used.get(s)!)}`),
        ])}`,
        title: clipTitle(
          `${name(changer.memberId)} cambia ${listEs(symbols)} en ${path}, que ${name(importer)} usa`,
        ),
        detail: clipDetail(
          `${name(importer)} tiene cambios sin commit en ${listEs(importers)} que importan ` +
            `${listEs(symbols)} de ${path}, y ${name(changer.memberId)} está cambiando su firma` +
            (symbols.some((s) => g.used.get(s)!.change === 'removed') ? ' o eliminándolo' : '') +
            '. Qué hacer: avísense antes de seguir; si el cambio es intencional, ' +
            `${name(importer)} tendrá que adaptar su código, y si esa forma importa a los dos, ` +
            'acuérdenla como contrato en Pacto.',
        ),
        memberIds: [changer.memberId, importer],
        agentIds: uniq([...(changer.agentId ? [changer.agentId] : []), ...sorted(g.agentIds)]),
        files: uniq([path, ...importers]),
        symbols,
        contractId: null,
        claimId: null,
        taskId: null,
      });
    }
  }
  return mergeSameFingerprint(out);
}

/** The same member may report the same file from two clients: keep one alert per fingerprint. */
function mergeSameFingerprint(alerts: DesiredAlert[]): DesiredAlert[] {
  const byFp = new Map<string, DesiredAlert>();
  for (const a of alerts) {
    const prev = byFp.get(a.fingerprint);
    byFp.set(
      a.fingerprint,
      prev ? { ...prev, agentIds: sorted(uniq([...prev.agentIds, ...a.agentIds])) } : a,
    );
  }
  return [...byFp.values()];
}

// ---------------------------------------------------------------------------
// 6. task_dependency: work started on a task whose dependencies are not done
// ---------------------------------------------------------------------------

const STARTED = new Set<Task['status']>(['claimed', 'in_progress', 'review']);

function taskDependencies(state: RadarState, name: NameOf): DesiredAlert[] {
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  const out: DesiredAlert[] = [];
  for (const task of state.tasks) {
    if (!STARTED.has(task.status)) continue;
    const pending = task.dependsOn
      .map((id) => byId.get(id))
      .filter((d): d is Task => d !== undefined && d.status !== 'done')
      .sort((a, b) => a.id.localeCompare(b.id));
    if (pending.length === 0) continue;
    const owner =
      task.assigneeMemberId ?? (task.createdBy.kind === 'system' ? null : task.createdBy.memberId);
    const blockers = uniq(pending.map((d) => d.assigneeMemberId).filter((m) => m !== null));
    const quoted = (t: Task) => `"${clip(t.title, 60)}"`;
    out.push({
      kind: 'task_dependency',
      severity: 'info',
      fingerprint: `task_dependency:${task.id}:${digest(pending.map((d) => d.id))}`,
      title: clipTitle(`La tarea ${quoted(task)} avanza sin que terminen sus dependencias`),
      detail: clipDetail(
        `${owner ? `${name(owner)} ya empezó` : 'Ya empezó'} la tarea ${quoted(task)}, que depende de ` +
          `${listEs(pending.map(quoted), 5)}, todavía sin terminar. ` +
          'Qué hacer: confirma con quien las tiene' +
          (blockers.length ? ` (${listEs(blockers.map(name))})` : '') +
          ' qué forma va a tener su resultado, o espera a que estén hechas.',
      ),
      memberIds: uniq([...(owner ? [owner] : []), ...blockers]),
      agentIds: uniq(
        [task.assigneeAgentId, ...pending.map((d) => d.assigneeAgentId)].filter(
          (a): a is string => a !== null,
        ),
      ),
      files: [],
      symbols: [],
      contractId: null,
      claimId: null,
      taskId: task.id,
    });
  }
  return out;
}
