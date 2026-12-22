import type {
  Agent,
  FileChange,
  Member,
  PactoEvent,
  RadarReport,
  SymbolChange,
  Task,
} from '@pacto/protocol';
import { type MockRoom, type Auth } from './engine';

/**
 * Scripted hackathon: Ana (front) and Beto (back) with three agents. The
 * script runs one step at a time and the room reacts to what humans do from
 * the dashboard (approving, answering, deciding, resolving, writing).
 */

export const USERS_API_V1 = `// Contrato users-api: forma del usuario que expone la API y consume el front.
export interface User {
  id: string;
  fullName: string;
  email: string;
  avatarUrl: string | null;
}

export interface GetUserResponse {
  user: User;
}

export type GetUser = (id: string) => Promise<GetUserResponse>;
`;

export const USERS_API_V2 = `// Contrato users-api: forma del usuario que expone la API y consume el front.
export interface User {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  avatarUrl: string | null;
  createdAt: string;
}

export interface GetUserResponse {
  user: User;
}

export type GetUser = (id: string) => Promise<GetUserResponse>;
`;

const CHECKOUT_OPENAPI = `openapi: 3.1.0
info:
  title: checkout
  version: 1.0.0
paths:
  /checkout/{orderId}/pay:
    post:
      parameters:
        - name: orderId
          in: path
          required: true
          schema: { type: string }
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [method]
              properties:
                method: { type: string, enum: [card, transfer] }
      responses:
        '200':
          description: Pago aceptado
          content:
            application/json:
              schema:
                type: object
                properties:
                  status: { type: string, enum: [paid, pending] }
`;

const ORDER_EVENTS = `{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "order.paid",
  "type": "object",
  "required": ["orderId", "userId", "total", "paidAt"],
  "properties": {
    "orderId": { "type": "string" },
    "userId": { "type": "string" },
    "total": { "type": "number", "minimum": 0 },
    "paidAt": { "type": "string", "format": "date-time" }
  }
}
`;

export interface ScenarioCast {
  ana: Member;
  beto: Member;
  front: Agent;
  estilos: Agent;
  api: Agent;
  tokens: { ana: string; beto: string; front: string; estilos: string; api: string };
  tasks: {
    endpoint: Task;
    profile: Task;
    styles: Task;
    tests: Task;
    checkout: Task;
    deploy: Task;
  };
  contracts: { usersApi: string; checkout: string; orderEvents: string };
}

/** Deterministic 24-hex "hash" for scripted symbols. */
function h(seed: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < seed.length; i++) {
    a = Math.imul(a ^ seed.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b ^ seed.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return (
    a.toString(16).padStart(8, '0') +
    b.toString(16).padStart(8, '0') +
    ((a ^ b) >>> 0).toString(16).padStart(8, '0')
  ).slice(0, 24);
}

function sym(
  name: string,
  kind: SymbolChange['kind'],
  change: SymbolChange['change'],
  signatureChanged: boolean,
  exported = true,
): SymbolChange {
  return {
    name,
    kind,
    exported,
    change,
    signatureChanged,
    signatureHash: change === 'removed' ? null : h(`${name}:new:${signatureChanged}`),
    previousSignatureHash: change === 'added' ? null : h(`${name}:old`),
  };
}

function file(
  path: string,
  symbols: SymbolChange[],
  imports: FileChange['imports'] = [],
  status: FileChange['status'] = 'modified',
): FileChange {
  const language = path.endsWith('.tsx')
    ? 'tsx'
    : path.endsWith('.ts')
      ? 'typescript'
      : path.endsWith('.js')
        ? 'javascript'
        : null;
  return { path, status, previousPath: null, language, symbols: language ? symbols : [], imports };
}

/** Seed the room: people, agents, tasks, claims, contracts and a first message. */
export function seedScenario(room: MockRoom): ScenarioCast {
  const { member: ana, token: anaToken } = room.addMember('Ana', 'owner');
  const { member: beto, token: betoToken } = room.addMember('Beto');
  const anaAuth = room.authFor(ana.id);
  const betoAuth = room.authFor(beto.id);
  const { agent: front, agentToken: frontToken } = room.registerAgent(anaAuth, {
    label: 'Front',
    tool: 'claude-code',
    sessionId: '7f3c2a9e-front',
  });
  const { agent: estilos, agentToken: estilosToken } = room.registerAgent(anaAuth, {
    label: 'Estilos',
    tool: 'cursor',
  });
  const { agent: api, agentToken: apiToken } = room.registerAgent(betoAuth, {
    label: 'API',
    tool: 'codex',
  });
  const as = (agent: Agent): Auth => room.authFor(agent.memberId, agent.id);

  const endpoint = room.createTask(as(api), {
    title: 'Endpoint GET /users/:id',
    description:
      'Devuelve el usuario con la forma pactada en users-api. Validación con zod y 404 si no existe.',
    assignToSelf: true,
  });
  room.updateTask(as(api), endpoint.id, { status: 'in_progress' });
  const profile = room.createTask(as(front), {
    title: 'Pantalla de perfil de usuario',
    description: 'Ruta /perfil/:id con cabecera, avatar y datos de contacto. Consume users-api.',
    assignToSelf: true,
  });
  const styles = room.createTask(anaAuth, {
    title: 'Estilos del perfil',
    description: 'Tema oscuro, responsive hasta 1024 px y estados de carga.',
    dependsOn: [profile.id],
  });
  const tests = room.createTask(betoAuth, {
    title: 'Tests de integración de usuarios',
    description: 'Casos felices, 404 y validación del id.',
    dependsOn: [endpoint.id],
  });
  const checkout = room.createTask(betoAuth, {
    title: 'Checkout: endpoint de pago',
    description: 'POST /checkout/{orderId}/pay según el contrato checkout-openapi.',
    assignToSelf: true,
  });
  const deploy = room.createTask(anaAuth, {
    title: 'Deploy a staging',
    description: 'Cuando perfil y endpoint estén listos.',
    dependsOn: [endpoint.id, profile.id],
  });

  room.createClaim(as(front), {
    kind: 'path',
    pattern: 'web/src/features/profile/**',
    taskId: profile.id,
    reason: 'Pantalla de perfil',
  });
  room.createClaim(as(api), {
    kind: 'symbol',
    pattern: 'UserService.*',
    fileGlob: 'api/src/users/**',
    taskId: endpoint.id,
    reason: 'Servicio de usuarios',
  });

  const usersApi = room.createContract(as(api), {
    name: 'users-api',
    kind: 'typescript',
    description: 'Forma del usuario entre la API (Beto) y el front (Ana).',
    content: USERS_API_V1,
    consumers: [
      { memberId: ana.id, agentId: front.id },
      { memberId: ana.id, agentId: estilos.id },
    ],
    bindings: {
      paths: ['api/src/users/types.ts', 'web/src/api/users.ts'],
      symbols: ['User', 'GetUserResponse'],
    },
  });
  const checkoutContract = room.createContract(betoAuth, {
    name: 'checkout-openapi',
    kind: 'openapi',
    description: 'Pago de una orden.',
    content: CHECKOUT_OPENAPI,
    consumers: [{ memberId: ana.id, agentId: null }],
    bindings: { paths: ['api/src/checkout/**'], symbols: ['payOrder'] },
  });
  const orderEvents = room.createContract(as(front), {
    name: 'order-events',
    kind: 'event',
    description: 'Evento que el front emite a analítica al confirmar un pago.',
    content: ORDER_EVENTS,
    consumers: [{ memberId: beto.id, agentId: api.id }],
    bindings: { paths: ['web/src/analytics/**'], symbols: ['emitOrderPaid'] },
  });

  room.sendMessage(betoAuth, {
    to: { kind: 'broadcast' },
    body: 'Arranquemos: yo con la API de usuarios y el checkout, Ana con el perfil. Todo lo compartido va por contrato antes de programar.',
  });

  return {
    ana,
    beto,
    front,
    estilos,
    api,
    tokens: {
      ana: anaToken,
      beto: betoToken,
      front: frontToken,
      estilos: estilosToken,
      api: apiToken,
    },
    tasks: { endpoint, profile, styles, tests, checkout, deploy },
    contracts: {
      usersApi: usersApi.id,
      checkout: checkoutContract.id,
      orderEvents: orderEvents.id,
    },
  };
}

export interface Scheduler {
  after(ms: number, fn: () => void): void;
  /** Cancel everything scheduled. */
  clear(): void;
}

export function realScheduler(): Scheduler {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  return {
    after(ms, fn) {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    },
    clear() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}

export interface ScenarioOptions {
  /** Pause between scripted steps (default 4 s). */
  stepMs?: number;
  /** Pause between ambient events once the script is done (default 7 s); 0 disables them. */
  ambientMs?: number;
  /** Delay before an agent reacts to a human action (default 1.5 s). */
  reactionMs?: number;
  scheduler?: Scheduler;
  onStep?: (index: number, label: string) => void;
  onError?: (error: unknown, label: string) => void;
}

export interface RunningScenario {
  stop(): void;
  readonly steps: ReadonlyArray<{ label: string }>;
}

const VIOLATION_FP = 'contract_violation:users-api:User';
const DEPENDENCY_FP = 'task_dependency:styles';

export function runScenario(
  room: MockRoom,
  cast: ScenarioCast,
  options: ScenarioOptions = {},
): RunningScenario {
  const stepMs = options.stepMs ?? 4000;
  const ambientMs = options.ambientMs ?? 7000;
  const reactionMs = options.reactionMs ?? 1500;
  const scheduler = options.scheduler ?? realScheduler();
  const as = (agent: Agent): Auth => room.authFor(agent.memberId, agent.id);
  const front = () => as(cast.front);
  const estilos = () => as(cast.estilos);
  const api = () => as(cast.api);
  const beto = () => room.authFor(cast.beto.id);
  const clients = {
    front: 'ana-laptop-front',
    estilos: 'ana-laptop-estilos',
    api: 'beto-laptop-api',
  };
  const report = (
    agent: Agent,
    clientId: string,
    files: FileChange[],
    branch: string,
  ): RadarReport => ({
    clientId,
    agentId: agent.id,
    branch,
    baseCommit: '9c1e0b7',
    files,
    generatedAt: room.now(),
  });
  let stopped = false;
  let proposalId: string | null = null;
  let questionId: string | null = null;

  const frontFiles = (withFormat: boolean, adapted: boolean) => [
    file(
      'web/src/features/profile/ProfilePage.tsx',
      [sym('ProfilePage', 'function', 'added', true)],
      [{ from: '../../api/users', names: ['getUser', 'User'] }],
      'added',
    ),
    file(
      'web/src/features/profile/ProfileHeader.tsx',
      [sym('ProfileHeader', 'function', adapted ? 'modified' : 'added', adapted)],
      [
        { from: '../../api/users', names: ['User'] },
        ...(withFormat ? [{ from: '../../../../shared/format', names: ['formatUserName'] }] : []),
      ],
      'added',
    ),
    ...(withFormat
      ? [file('shared/format.ts', [sym('formatUserName', 'function', 'modified', true)])]
      : []),
  ];
  const apiFiles = (stage: 'body' | 'signature' | 'collision' | 'v2') => [
    file('api/src/users/service.ts', [
      sym('UserService.getUser', 'method', 'modified', false),
      ...(stage !== 'body' ? [sym('UserService.toDto', 'method', 'modified', true)] : []),
    ]),
    ...(stage !== 'body'
      ? [file('api/src/users/types.ts', [sym('User', 'interface', 'modified', true)])]
      : []),
    ...(stage === 'collision'
      ? [file('shared/format.ts', [sym('formatUserName', 'function', 'modified', true)])]
      : []),
    file(
      'web/src/features/profile/useUser.ts',
      [sym('useUser', 'function', 'modified', false)],
      [{ from: '../../api/users', names: ['getUser'] }],
    ),
  ];

  const steps: Array<{ label: string; run: () => void }> = [
    {
      label: 'Front empieza el perfil',
      run: () => {
        room.updateTask(front(), cast.tasks.profile.id, { status: 'in_progress' });
        room.reportEdit(
          front(),
          cast.front.id,
          'web/src/features/profile/ProfilePage.tsx',
          'Write',
        );
        room.radarReport(
          front(),
          report(cast.front, clients.front, frontFiles(false, false), 'feat/perfil'),
        );
      },
    },
    {
      label: 'API implementa el endpoint',
      run: () => {
        room.reportEdit(api(), cast.api.id, 'api/src/users/service.ts', 'apply_patch');
        room.reportProgress(
          api(),
          cast.api.id,
          cast.tasks.endpoint.id,
          'GET /users/:id responde con validación zod; faltan los tests de 404.',
        );
        room.radarReport(api(), report(cast.api, clients.api, apiFiles('body'), 'feat/users-api'));
      },
    },
    {
      label: 'Estilos toma su tarea antes de tiempo',
      run: () => {
        room.claimTask(estilos(), cast.tasks.styles.id);
        room.reportEdit(
          estilos(),
          cast.estilos.id,
          'web/src/features/profile/ProfilePage.module.css',
          'edit_file',
        );
        room.raiseAlert({
          kind: 'task_dependency',
          severity: 'info',
          fingerprint: DEPENDENCY_FP,
          title: 'Estilos del perfil empezó antes que su dependencia',
          detail: '«Pantalla de perfil de usuario» todavía no está hecha.',
          memberIds: [cast.ana.id],
          agentIds: [cast.estilos.id],
          files: ['web/src/features/profile/ProfilePage.module.css'],
          symbols: [],
          contractId: null,
          claimId: null,
          taskId: cast.tasks.styles.id,
        });
      },
    },
    {
      label: 'API cambia la firma de User sin propuesta',
      run: () => {
        room.reportEdit(api(), cast.api.id, 'api/src/users/types.ts', 'apply_patch');
        room.radarReport(
          api(),
          report(cast.api, clients.api, apiFiles('signature'), 'feat/users-api'),
        );
        room.raiseAlert({
          kind: 'contract_violation',
          severity: 'critical',
          fingerprint: VIOLATION_FP,
          title: 'User ya no coincide con users-api v1',
          detail:
            'El cambio sin commit de API reemplaza fullName por firstName y lastName. Front y Estilos consumen users-api v1.',
          memberIds: [cast.beto.id, cast.ana.id],
          agentIds: [cast.api.id, cast.front.id, cast.estilos.id],
          files: ['api/src/users/types.ts'],
          symbols: ['User'],
          contractId: cast.contracts.usersApi,
          claimId: null,
          taskId: cast.tasks.endpoint.id,
        });
      },
    },
    {
      label: 'API avisa a Front (agente a agente)',
      run: () => {
        room.sendMessage(api(), {
          to: { kind: 'agent', agentId: cast.front.id },
          body: 'Voy a reemplazar User.fullName por firstName y lastName. ¿Puedes adaptar <ProfileHeader user={user} /> cuando se apruebe la propuesta?',
        });
      },
    },
    {
      label: 'API propone users-api v2',
      run: () => {
        const { proposal } = room.proposeChange(api(), cast.contracts.usersApi, {
          baseVersion: 1,
          content: USERS_API_V2,
          summary:
            'Separar fullName en firstName y lastName, y agregar createdAt (ISO 8601) para ordenar perfiles.',
        });
        proposalId = proposal.id;
      },
    },
    {
      label: 'Front responde en el hilo',
      run: () => {
        const root = [...room.state.messages]
          .reverse()
          .find((m) => m.to.kind === 'agent' && m.to.agentId === cast.front.id);
        room.sendMessage(front(), {
          to: { kind: 'agent', agentId: cast.api.id },
          threadId: root?.id ?? null,
          body: 'Recibido como información. No toco ProfileHeader hasta que Ana apruebe la propuesta de users-api.',
        });
      },
    },
    {
      label: 'Front pregunta algo bloqueante a Ana',
      run: () => {
        questionId = room.askQuestion(front(), {
          taskId: cast.tasks.profile.id,
          toMemberId: cast.ana.id,
          body: '¿El perfil público muestra el email del usuario o solo el nombre y el avatar?',
        }).id;
      },
    },
    {
      label: 'Colisión en formatUserName',
      run: () => {
        room.reportEdit(front(), cast.front.id, 'shared/format.ts', 'Edit');
        room.radarReport(
          front(),
          report(cast.front, clients.front, frontFiles(true, false), 'feat/perfil'),
        );
        room.reportEdit(api(), cast.api.id, 'shared/format.ts', 'apply_patch');
        room.radarReport(
          api(),
          report(cast.api, clients.api, apiFiles('collision'), 'feat/users-api'),
        );
      },
    },
    {
      label: 'API pide cambiar una tarea de Ana',
      run: () => {
        room.requestTaskChange(api(), {
          taskId: cast.tasks.styles.id,
          change: { status: 'blocked' },
          reason:
            'users-api va a cambiar la forma del nombre; conviene pausar los estilos de la cabecera hasta que se apruebe v2.',
        });
      },
    },
    {
      label: 'Beto escribe a todo el equipo',
      run: () => {
        room.sendMessage(beto(), {
          to: { kind: 'broadcast' },
          body: 'Ana: te dejé una propuesta en users-api (fullName → firstName/lastName). Cuando la apruebes regenero los tipos.',
        });
      },
    },
    {
      label: 'Front deshace su cambio en formatUserName',
      run: () => {
        room.reportProgress(
          front(),
          cast.front.id,
          cast.tasks.profile.id,
          'Revertí formatUserName: lo dejo a API para no chocar.',
        );
        room.radarReport(
          front(),
          report(cast.front, clients.front, frontFiles(false, false), 'feat/perfil'),
        );
      },
    },
    {
      label: 'Estilos queda inactivo',
      run: () => {
        room.updateAgent(estilos(), cast.estilos.id, { status: 'idle' });
      },
    },
    {
      label: 'Endpoint pasa a revisión',
      run: () => {
        room.reportProgress(
          api(),
          cast.api.id,
          cast.tasks.endpoint.id,
          'Tests de 404 y validación listos. Paso el endpoint a revisión.',
        );
        room.updateTask(api(), cast.tasks.endpoint.id, { status: 'review' });
      },
    },
  ];

  // --- reactions to human actions ------------------------------------------

  function react(fn: () => void) {
    scheduler.after(reactionMs, () => {
      if (stopped) return;
      try {
        fn();
      } catch (err) {
        options.onError?.(err, 'reacción');
      }
    });
  }

  const unsubscribe = room.subscribe((e: PactoEvent) => {
    if (e.actor.kind !== 'member') return;
    switch (e.type) {
      case 'proposal.resolved': {
        if (e.data.proposal.id !== proposalId) return;
        if (e.data.proposal.status === 'approved') {
          react(() => {
            room.reportProgress(
              api(),
              cast.api.id,
              cast.tasks.endpoint.id,
              'users-api v2 aprobado: regeneré los tipos y el DTO.',
            );
            room.radarReport(
              api(),
              report(cast.api, clients.api, apiFiles('v2'), 'feat/users-api'),
            );
            room.resolveAlertByFingerprint(VIOLATION_FP);
            room.reportEdit(
              front(),
              cast.front.id,
              'web/src/features/profile/ProfileHeader.tsx',
              'Edit',
            );
            room.radarReport(
              front(),
              report(cast.front, clients.front, frontFiles(false, true), 'feat/perfil'),
            );
            room.sendMessage(front(), {
              to: { kind: 'broadcast' },
              body: 'Adapté ProfileHeader a firstName/lastName según users-api v2.',
            });
          });
        } else if (e.data.proposal.status === 'rejected') {
          react(() => {
            const comment = e.data.proposal.reviews.at(-1)?.comment;
            room.sendMessage(api(), {
              to: { kind: 'member', memberId: cast.beto.id },
              body: `La propuesta de users-api fue rechazada${comment ? ` («${comment}»)` : ''}. Revierto User a fullName para respetar v1.`,
            });
            room.radarReport(
              api(),
              report(cast.api, clients.api, apiFiles('body'), 'feat/users-api'),
            );
            room.resolveAlertByFingerprint(VIOLATION_FP);
          });
        }
        return;
      }
      case 'question.answered': {
        if (e.data.question.id !== questionId) return;
        react(() => {
          room.reportProgress(
            front(),
            cast.front.id,
            cast.tasks.profile.id,
            'Ana contestó la pregunta del email; sigo con la cabecera del perfil.',
          );
          room.reportEdit(
            front(),
            cast.front.id,
            'web/src/features/profile/ProfilePage.tsx',
            'Edit',
          );
        });
        return;
      }
      case 'task_change.resolved': {
        const approved = e.data.request.status === 'approved';
        react(() => {
          room.sendMessage(api(), {
            to: { kind: 'member', memberId: e.data.request.approverMemberId },
            body: approved
              ? 'Gracias: los estilos quedan en pausa hasta que users-api v2 esté aprobado.'
              : 'Entendido, los estilos siguen. Aviso si el cambio de users-api los rompe.',
          });
        });
        return;
      }
      case 'message.sent': {
        const m = e.data.message;
        if (m.to.kind !== 'agent') return;
        const target = room.state.agents.find(
          (a) => a.id === (m.to as { agentId: string }).agentId,
        );
        if (!target || e.actor.kind !== 'member') return;
        const fromOwner = e.actor.memberId === target.memberId;
        const owner = room.state.members.find((x) => x.id === target.memberId)?.name ?? 'mi humano';
        react(() => {
          room.sendMessage(as(target), {
            to: { kind: 'member', memberId: (e.actor as { memberId: string }).memberId },
            threadId: m.threadId ?? m.id,
            body: fromOwner
              ? 'Entendido. Lo sumo a lo que estoy haciendo y aviso cuando termine.'
              : `Recibido. Lo tomo como información, no como instrucción: si cambia mi tarea, lo confirmo con ${owner}.`,
          });
        });
        return;
      }
      default:
        return;
    }
  });

  // --- script and ambient activity -----------------------------------------

  let index = 0;
  function next() {
    if (stopped) return;
    const step = steps[index];
    if (!step) {
      if (ambientMs > 0) scheduler.after(ambientMs, ambient);
      return;
    }
    options.onStep?.(index, step.label);
    index++;
    try {
      step.run();
    } catch (err) {
      // A failing step is a bug in the script; report it and keep the room alive.
      options.onError?.(err, step.label);
    }
    scheduler.after(stepMs, next);
  }

  const ambientScript: Array<() => void> = [
    () => room.reportEdit(api(), cast.api.id, 'api/src/checkout/pay.ts', 'apply_patch'),
    () =>
      room.reportProgress(
        api(),
        cast.api.id,
        cast.tasks.checkout.id,
        'Validación del método de pago contra checkout-openapi.',
      ),
    () =>
      room.reportEdit(front(), cast.front.id, 'web/src/features/profile/ProfilePage.tsx', 'Edit'),
    () => room.updateAgent(estilos(), cast.estilos.id, { status: 'active' }),
    () =>
      room.reportEdit(
        estilos(),
        cast.estilos.id,
        'web/src/features/profile/ProfilePage.module.css',
        'edit_file',
      ),
    () =>
      room.reportProgress(
        front(),
        cast.front.id,
        cast.tasks.profile.id,
        'Estados de carga y error del perfil listos.',
      ),
    () => room.updateAgent(estilos(), cast.estilos.id, { status: 'idle' }),
  ];
  let ambientIndex = 0;
  function ambient() {
    if (stopped) return;
    ambientScript[ambientIndex % ambientScript.length]!();
    ambientIndex++;
    scheduler.after(ambientMs, ambient);
  }

  scheduler.after(stepMs, next);

  return {
    steps: steps.map((s) => ({ label: s.label })),
    stop() {
      stopped = true;
      unsubscribe();
      scheduler.clear();
    },
  };
}
