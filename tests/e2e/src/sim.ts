/**
 * Concurrent clients against a real server.
 *
 * A room fills up with humans and agents. Every one of them keeps a WebSocket
 * open, the way the dashboard and the daemon do, and folds the live events into
 * its own copy of the room with the protocol's reducer. In parallel, each
 * agent drives a hackathon-shaped workload over REST, with random think time:
 * - creating, claiming and updating tasks;
 * - claims and messages;
 * - radar reports that collide on purpose;
 * - change requests and contract proposals.
 * The humans answer what waits for them.
 *
 * In between, races are fired on purpose, where only one of several
 * simultaneous requests may win:
 * - everyone claims the same task;
 * - stale updates;
 * - every human approves the same change request.
 *
 * What it checks:
 * - every client receives every event, in order, with no gaps or duplicates;
 * - every client's folded state equals the server's snapshot for that client;
 * - each race has exactly one winner, and the losers get the documented error.
 *
 * What it measures:
 * - the latency of each operation;
 * - the fan-out latency, from the server's event timestamp to its arrival at
 *   each client (same machine, same clock).
 */
import {
  PactoApiError,
  PactoClient,
  WS_HEARTBEAT_MS,
  WS_PATH,
  applyEvent,
  type FileChange,
  type PactoEvent,
  type RoomSnapshot,
  type SymbolChange,
} from '@pacto/protocol';

export interface SimOptions {
  serverUrl: string;
  members: number;
  agentsPerMember: number;
  durationMs: number;
  /** Think time between two operations of one agent, in ms. */
  thinkMs?: [number, number];
  /** Rounds of deliberate races during the run. */
  raceRounds?: number;
  seed?: number;
  log?: (line: string) => void;
}

export interface OpStats {
  op: string;
  count: number;
  /** Errors the protocol documents for that situation (e.g. a lost race). */
  expectedErrors: number;
  unexpectedErrors: number;
  p50: number;
  p95: number;
  max: number;
}

export interface RaceResult {
  kind: string;
  contenders: number;
  winners: number;
  losers: number;
  /** Loser errors that are not the documented one. */
  wrongErrors: string[];
}

export interface SimResult {
  members: number;
  agents: number;
  sockets: number;
  durationMs: number;
  ops: OpStats[];
  totalOps: number;
  opsPerSecond: number;
  unexpectedErrors: string[];
  events: number;
  eventsPerSecond: number;
  /** Events by type, as one human's socket received them. */
  eventTypes: Record<string, number>;
  /** Events delivered to all sockets together. */
  deliveries: number;
  fanoutMs: { p50: number; p95: number; p99: number; max: number };
  ordering: { gaps: number; duplicates: number; outOfOrder: number };
  consistency: { clientsChecked: number; mismatches: string[] };
  races: RaceResult[];
}

// ------------------------------------------------------------------- helpers

/** Small deterministic PRNG (mulberry32), so a seed replays the same choices. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A stable 16-hex hash for (symbol, variant), FNV-1a based. */
function sigHash(name: string, variant: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const ch of `${name}|${variant}`) {
    h1 = Math.imul(h1 ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch.charCodeAt(0), 0x811c9dc5) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function hex(rand: () => number, len = 16): string {
  let s = '';
  while (s.length < len) s += Math.floor(rand() * 16).toString(16);
  return s;
}

// ------------------------------------------------------------- a live client

/**
 * One WebSocket client folding events into its own snapshot, like the
 * dashboard does. It records ordering problems and per-event latency.
 */
class LiveClient {
  state!: RoomSnapshot;
  lastSeq = 0;
  readonly fanout: number[] = [];
  readonly types = new Map<string, number>();
  gaps = 0;
  duplicates = 0;
  outOfOrder = 0;
  private ws: WebSocket | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private failure: Error | null = null;

  constructor(
    readonly name: string,
    readonly api: PactoClient,
    private readonly token: string,
    private readonly wsUrl: string,
  ) {}

  async connect(): Promise<void> {
    this.state = await this.api.call('state');
    this.lastSeq = this.state.headSeq;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: ws not ready`)), 15_000);
      ws.addEventListener('open', () =>
        ws.send(JSON.stringify({ type: 'auth', token: this.token, lastSeq: this.lastSeq })),
      );
      ws.addEventListener('message', (m) => {
        const frame = JSON.parse(String(m.data)) as {
          type: string;
          event?: PactoEvent;
          code?: string;
          message?: string;
        };
        if (frame.type === 'ready') {
          clearTimeout(timer);
          // Like the dashboard and the daemon: the server closes silent sockets.
          this.heartbeat = setInterval(
            () => ws.send(JSON.stringify({ type: 'ping', t: Date.now() })),
            WS_HEARTBEAT_MS,
          );
          resolve();
        } else if (frame.type === 'event' && frame.event) {
          this.onEvent(frame.event);
        } else if (frame.type === 'error') {
          this.failure = new Error(`${this.name}: ws error ${frame.code}: ${frame.message}`);
        }
      });
      ws.addEventListener('error', () => reject(new Error(`${this.name}: ws failed`)));
      ws.addEventListener('close', (e) => {
        if (e.code !== 1000) this.failure ??= new Error(`${this.name}: ws closed ${e.code}`);
      });
    });
  }

  private onEvent(e: PactoEvent): void {
    this.fanout.push(Date.now() - e.at);
    this.types.set(e.type, (this.types.get(e.type) ?? 0) + 1);
    if (e.seq <= this.lastSeq) this.duplicates++;
    else if (e.seq !== this.lastSeq + 1) {
      if (e.seq < this.lastSeq) this.outOfOrder++;
      else this.gaps++;
    }
    this.lastSeq = Math.max(this.lastSeq, e.seq);
    const r = applyEvent(this.state, e);
    this.state = r.state;
  }

  check(): void {
    if (this.failure) throw this.failure;
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.ws?.close(1000);
  }
}

// ----------------------------------------------------------------- the room

interface Actor {
  name: string;
  memberId: string;
  agentId: string | null;
  api: PactoClient;
  live: LiveClient;
}

/**
 * Objects of the deliberate races. The background workload leaves them alone:
 * otherwise a background claim or decision can win before the contenders
 * start, and the race measures nothing.
 */
const RACE = '[carrera]';

const FILES = Array.from({ length: 24 }, (_, i) => `src/mod${i % 6}/file${i}.ts`);
const SYMBOLS = ['getUser', 'listUsers', 'createOrder', 'Cart.addItem', 'formatMoney', 'User'];

export async function simulate(o: SimOptions): Promise<SimResult> {
  const rand = rng(o.seed ?? 1);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const [thinkMin, thinkMax] = o.thinkMs ?? [50, 400];
  const log = o.log ?? (() => undefined);
  const wsUrl = `${o.serverUrl.replace(/^http/, 'ws')}${WS_PATH}`;
  const anon = new PactoClient({ baseUrl: o.serverUrl, token: null });

  // --- the room: humans join with the invite code, each registers agents.
  const created = await anon.call('createRoom', {
    body: { name: 'Simulación', repo: 'github.com/sim/app', ownerName: 'Humano 0' },
  });
  const humans: Actor[] = [];
  const agents: Actor[] = [];
  const addHuman = (name: string, memberId: string, token: string) => {
    const api = new PactoClient({ baseUrl: o.serverUrl, token });
    const actor = {
      name,
      memberId,
      agentId: null,
      api,
      live: new LiveClient(name, api, token, wsUrl),
    };
    humans.push(actor);
    return actor;
  };
  addHuman('Humano 0', created.member.id, created.memberToken);
  for (let i = 1; i < o.members; i++) {
    const j = await anon.call('joinRoom', {
      body: { inviteCode: created.inviteCode, name: `Humano ${i}` },
    });
    addHuman(`Humano ${i}`, j.member.id, j.memberToken);
  }
  for (const h of humans) {
    for (let k = 0; k < o.agentsPerMember; k++) {
      const name = `${h.name.replace('Humano', 'agente')}.${k}`;
      const r = await h.api.call('registerAgent', {
        body: { label: name.replace(' ', '-'), tool: 'claude-code', sessionId: null },
      });
      const api = new PactoClient({ baseUrl: o.serverUrl, token: r.agentToken });
      agents.push({
        name,
        memberId: h.memberId,
        agentId: r.agent.id,
        api,
        live: new LiveClient(name, api, r.agentToken, wsUrl),
      });
    }
  }
  const owner = humans[0]!;
  const { contract } = await owner.api.call('createContract', {
    body: {
      name: 'users-api',
      kind: 'typescript',
      description: 'Contrato de la simulación',
      content: 'export interface User {\n  id: string;\n}\n',
      consumers: humans.slice(1).map((h) => ({ memberId: h.memberId, agentId: null })),
      bindings: { paths: ['src/api/users.ts'], symbols: [] },
    },
  });
  const everyone = [...humans, ...agents];
  await Promise.all(everyone.map((a) => a.live.connect()));
  log(`room ready: ${humans.length} humans, ${agents.length} agents, ${everyone.length} sockets`);

  // --- measured operations.
  const samples = new Map<string, number[]>();
  const errors = new Map<string, { expected: number; unexpected: number }>();
  const unexpected: string[] = [];
  const op = async <T>(
    name: string,
    fn: () => Promise<T>,
    expectedCodes: string[] = [],
  ): Promise<T | null> => {
    const t0 = performance.now();
    try {
      const r = await fn();
      (samples.get(name) ?? samples.set(name, []).get(name)!).push(performance.now() - t0);
      return r;
    } catch (err) {
      const e = errors.get(name) ?? { expected: 0, unexpected: 0 };
      errors.set(name, e);
      const code = err instanceof PactoApiError ? err.code : 'exception';
      if (expectedCodes.includes(code)) e.expected++;
      else {
        e.unexpected++;
        if (unexpected.length < 50) {
          unexpected.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return null;
    }
  };
  // --- one agent's workload.
  const deadline = Date.now() + o.durationMs;
  const reports = new Map<string, number>();
  const workingSets = new Map<string, Map<string, FileChange>>();
  const agentLoop = async (a: Actor): Promise<void> => {
    const clientId = `wc_${a.agentId!}`;
    while (Date.now() < deadline) {
      a.live.check();
      const s = a.live.state;
      const r = rand();
      if (r < 0.12) {
        await op('createTask', () =>
          a.api.call('createTask', {
            body: { title: `Tarea de ${a.name} ${hex(rand, 4)}`, assignToSelf: rand() < 0.5 },
          }),
        );
      } else if (r < 0.24) {
        const open = s.tasks.filter(
          (t) => t.status === 'open' && !t.assigneeMemberId && !t.title.startsWith(RACE),
        );
        if (open.length > 0) {
          const t = pick(open);
          // Someone else may have taken it since our copy was updated: conflict is expected.
          await op('claimTask', () => a.api.call('claimTask', { params: { id: t.id } }), [
            'conflict',
          ]);
        }
      } else if (r < 0.36) {
        const mine = s.tasks.filter((t) => t.assigneeAgentId === a.agentId && t.status !== 'done');
        if (mine.length > 0) {
          const t = pick(mine);
          const next =
            t.status === 'claimed' ? 'in_progress' : t.status === 'in_progress' ? 'review' : 'done';
          await op(
            'updateTask',
            () =>
              a.api.call('updateTask', {
                params: { id: t.id },
                body: { status: next, expectedVersion: t.version },
              }),
            ['version_mismatch', 'conflict'],
          );
        }
      } else if (r < 0.44) {
        await op('createClaim', () =>
          a.api.call('createClaim', {
            body: {
              kind: rand() < 0.5 ? 'path' : 'symbol',
              pattern: rand() < 0.5 ? `${pick(FILES)}` : pick(SYMBOLS),
            },
          }),
        );
      } else if (r < 0.48) {
        const mine = s.claims.filter((c) => c.agentId === a.agentId);
        if (mine.length > 0) {
          await op(
            'releaseClaim',
            () => a.api.call('releaseClaim', { params: { id: pick(mine).id } }),
            ['not_found', 'conflict'],
          );
        }
      } else if (r < 0.62) {
        const to =
          rand() < 0.5
            ? { kind: 'broadcast' as const }
            : { kind: 'agent' as const, agentId: pick(agents.filter((x) => x !== a)).agentId! };
        await op('sendMessage', () =>
          a.api.call('sendMessage', {
            body: { to, body: `Hola desde ${a.name}: ${hex(rand, 8)}` },
          }),
        );
      } else if (r < 0.9) {
        // Like the daemon: the whole working set every time, and it changes a
        // little between reports (a file more, a symbol touched, or a commit).
        const ws = workingSets.get(clientId) ?? new Map<string, FileChange>();
        workingSets.set(clientId, ws);
        if (rand() < 0.1) ws.clear();
        else {
          const path = pick(FILES);
          const name = pick(SYMBOLS);
          const changed = rand() < 0.3;
          const prev: SymbolChange[] = ws.get(path)?.symbols.filter((x) => x.name !== name) ?? [];
          ws.set(path, {
            path,
            status: 'modified',
            previousPath: null,
            language: 'typescript',
            symbols: [
              ...prev,
              {
                name,
                kind: 'function' as const,
                exported: true,
                change: 'modified' as const,
                // Like the real radar: the signature hash only changes when the
                // signature does, so repeated saves keep the same alerts.
                signatureChanged: changed,
                signatureHash: sigHash(name, changed ? a.agentId! : 'base'),
                previousSignatureHash: sigHash(name, 'base'),
              },
            ].slice(-4),
            imports: [],
          });
          if (ws.size > 4) ws.delete(ws.keys().next().value!);
        }
        const unique = [...ws.values()];
        const generatedAt = Math.max(Date.now(), (reports.get(clientId) ?? 0) + 1);
        reports.set(clientId, generatedAt);
        await op('radarReport', () =>
          a.api.call('radarReport', {
            body: { clientId, agentId: a.agentId, branch: 'main', files: unique, generatedAt },
          }),
        );
      } else if (r < 0.95) {
        const others = s.tasks.filter(
          (t) =>
            t.assigneeMemberId &&
            t.assigneeMemberId !== a.memberId &&
            t.status !== 'done' &&
            !t.title.startsWith(RACE),
        );
        if (others.length > 0) {
          await op(
            'requestTaskChange',
            () =>
              a.api.call('requestTaskChange', {
                body: {
                  taskId: pick(others).id,
                  change: { status: 'blocked' },
                  reason: 'depende de mi parte',
                },
              }),
            ['conflict'],
          );
        }
      } else {
        const c = s.contracts.find((x) => x.id === contract.id);
        if (c) {
          await op(
            'proposeChange',
            () =>
              a.api.call('proposeChange', {
                params: { id: c.id },
                body: {
                  baseVersion: c.version,
                  content: `export interface User {\n  id: string;\n  f${hex(rand, 6)}?: string;\n}\n`,
                  summary: `Campo opcional nuevo (${a.name})`,
                },
              }),
            ['version_mismatch', 'conflict'],
          );
        }
      }
      await sleep(thinkMin + rand() * (thinkMax - thinkMin));
    }
  };

  // --- a human answers what waits for them, like the dashboard's approvals view.
  const humanLoop = async (h: Actor): Promise<void> => {
    while (Date.now() < deadline) {
      h.live.check();
      const s = h.live.state;
      for (const q of s.taskChangeRequests.filter(
        (x) => x.status === 'pending' && x.approverMemberId === h.memberId && x.reason !== RACE,
      )) {
        await op(
          'decideTaskChange',
          () =>
            h.api.call('decideTaskChange', {
              params: { id: q.id },
              body: { decision: rand() < 0.7 ? 'approve' : 'reject' },
            }),
          ['conflict'],
        );
      }
      for (const p of s.proposals.filter(
        (x) =>
          x.status === 'pending' &&
          x.requiredApprovers.includes(h.memberId) &&
          !x.reviews.some((r) => r.memberId === h.memberId),
      )) {
        await op(
          'reviewProposal',
          () =>
            h.api.call('reviewProposal', {
              params: { id: p.id },
              body: { decision: rand() < 0.8 ? 'approve' : 'reject' },
            }),
          ['conflict', 'version_mismatch'],
        );
      }
      await sleep(250 + rand() * 500);
    }
  };

  // --- deliberate races: only one of several simultaneous requests may win.
  const races: RaceResult[] = [];
  const race = async (
    kind: string,
    contenders: (() => Promise<unknown>)[],
    loserCode: string,
  ): Promise<void> => {
    const settled = await Promise.allSettled(contenders.map((f) => f()));
    const wrong = settled
      .filter((x): x is PromiseRejectedResult => x.status === 'rejected')
      .map((x) => x.reason as unknown)
      .filter((e) => !(e instanceof PactoApiError && e.code === loserCode))
      .map((e) => (e instanceof Error ? e.message : String(e)));
    const winners = settled.filter((x) => x.status === 'fulfilled').length;
    races.push({
      kind,
      contenders: contenders.length,
      winners,
      losers: contenders.length - winners,
      wrongErrors: wrong,
    });
  };
  const raceLoop = async (): Promise<void> => {
    const rounds = o.raceRounds ?? 3;
    for (let i = 0; i < rounds; i++) {
      await sleep(o.durationMs / (rounds + 1));
      // 1. Every agent claims the same fresh task at once.
      const { task } = await owner.api.call('createTask', {
        body: { title: `${RACE} reclamo ${i}` },
      });
      await race(
        'claimTask: todos reclaman la misma tarea',
        agents.map((a) => () => a.api.call('claimTask', { params: { id: task.id } })),
        'conflict',
      );
      // 2. Stale writers: everyone updates with the same expectedVersion.
      const fresh = await owner.api.call('createTask', { body: { title: `${RACE} versión ${i}` } });
      await race(
        'updateTask: misma expectedVersion',
        humans.map(
          (h, k) => () =>
            h.api.call('updateTask', {
              params: { id: fresh.task.id },
              body: { title: `${RACE} versión ${i} por ${k}`, expectedVersion: fresh.task.version },
            }),
        ),
        'version_mismatch',
      );
      // 3. A change request decided twice at once by its approver.
      const target = await owner.api.call('createTask', {
        body: { title: `${RACE} pedido ${i}`, assignToSelf: true },
      });
      const req = await agents[agents.length - 1]!.api.call('requestTaskChange', {
        body: { taskId: target.task.id, change: { status: 'blocked' }, reason: RACE },
      });
      await race(
        'decideTaskChange: la misma decisión dos veces',
        [0, 1, 2].map(
          () => () =>
            owner.api.call('decideTaskChange', {
              params: { id: req.request.id },
              body: { decision: 'approve' },
            }),
        ),
        'conflict',
      );
    }
  };

  const started = Date.now();
  const headBefore = humans[0]!.live.lastSeq;
  await Promise.all([...agents.map(agentLoop), ...humans.map(humanLoop), raceLoop()]);
  const elapsed = Date.now() - started;

  // --- drain: every socket must reach the server's head.
  const head = (await owner.api.call('state')).headSeq;
  const drainDeadline = Date.now() + 20_000;
  while (everyone.some((a) => a.live.lastSeq < head) && Date.now() < drainDeadline)
    await sleep(100);
  for (const a of everyone) a.live.check();

  // --- consistency: each client's folded state vs the server's snapshot for it.
  const mismatches: string[] = [];
  const norm = (s: RoomSnapshot) => {
    const byId = <T extends { id: string }>(xs: readonly T[]) =>
      [...xs].sort((x, y) => x.id.localeCompare(y.id));
    return {
      headSeq: s.headSeq,
      members: byId(s.members),
      // lastSeenAt moves with every request and is not an event (presence
      // changes are): compare everything else.
      agents: byId(s.agents).map(({ lastSeenAt: _l, ...rest }) => rest),
      tasks: byId(s.tasks),
      handoffs: byId(s.handoffs),
      questions: byId(s.questions),
      taskChangeRequests: byId(s.taskChangeRequests),
      claims: byId(s.claims),
      contracts: byId(s.contracts),
      proposals: byId(s.proposals),
      alerts: byId(s.alerts),
      workingSets: [...s.workingSets].sort((x, y) => x.clientId.localeCompare(y.clientId)),
      messages: s.messages.map((m) => m.id),
    };
  };
  for (const a of everyone) {
    if (a.live.lastSeq < head) {
      mismatches.push(`${a.name}: stuck at seq ${a.live.lastSeq} of ${head}`);
      continue;
    }
    const server = norm(await a.api.call('state'));
    const client = norm(a.live.state);
    for (const key of Object.keys(server) as (keyof typeof server)[]) {
      if (JSON.stringify(server[key]) !== JSON.stringify(client[key])) {
        mismatches.push(`${a.name}: ${key} differs from the server snapshot`);
      }
    }
  }
  for (const a of everyone) a.live.close();

  const ops: OpStats[] = [...new Set([...samples.keys(), ...errors.keys()])].sort().map((name) => {
    const xs = samples.get(name) ?? [];
    const e = errors.get(name) ?? { expected: 0, unexpected: 0 };
    return {
      op: name,
      count: xs.length + e.expected + e.unexpected,
      expectedErrors: e.expected,
      unexpectedErrors: e.unexpected,
      p50: percentile(xs, 50),
      p95: percentile(xs, 95),
      max: percentile(xs, 100),
    };
  });
  const fanout = everyone.flatMap((a) => a.live.fanout);
  const totalOps = ops.reduce((n, x) => n + x.count, 0);
  const events = head - headBefore;
  return {
    members: humans.length,
    agents: agents.length,
    sockets: everyone.length,
    durationMs: elapsed,
    ops,
    totalOps,
    opsPerSecond: totalOps / (elapsed / 1000),
    unexpectedErrors: unexpected,
    events,
    eventsPerSecond: events / (elapsed / 1000),
    eventTypes: Object.fromEntries([...humans[0]!.live.types].sort((x, y) => y[1] - x[1])),
    deliveries: fanout.length,
    fanoutMs: {
      p50: percentile(fanout, 50),
      p95: percentile(fanout, 95),
      p99: percentile(fanout, 99),
      max: percentile(fanout, 100),
    },
    ordering: {
      gaps: everyone.reduce((n, a) => n + a.live.gaps, 0),
      duplicates: everyone.reduce((n, a) => n + a.live.duplicates, 0),
      outOfOrder: everyone.reduce((n, a) => n + a.live.outOfOrder, 0),
    },
    consistency: { clientsChecked: everyone.length, mismatches },
    races,
  };
}
