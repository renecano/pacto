import { join, relative, sep } from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type { Alert, Member, PactoEvent, RoomSnapshot } from '@pacto/protocol';
import { createExtractor, type Extractor } from '@pacto/radar';
import { clientFor, type ProjectContext } from '../project.js';
import { agentName, inline, memberName, type Directory } from '../render.js';
import { attributedAgentId, radarClientId } from '../store.js';
import { PactoConnection } from './connection.js';
import { gitDir, ignoredPaths, isIgnoredSync } from './git.js';
import {
  MonotonicClock,
  RadarSnapshotter,
  snapshotKey,
  toReport,
  type Snapshot,
} from './snapshot.js';

export interface DaemonOptions {
  project: ProjectContext;
  /** One line of human-readable output (Spanish). */
  log: (line: string) => void;
  debounceMs?: number;
  /** Safety rescan interval (git state can change without file events). */
  rescanMs?: number;
  heartbeatMs?: number;
  backoff?: { baseMs: number; capMs: number };
  extractor?: Extractor;
  /** Called when the daemon cannot continue (token rejected). */
  onFatal?: (reason: string) => void;
}

/** Directory names worth asking git about before the watcher descends into them. */
const HEAVY_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  'coverage',
  '.turbo',
  '.cache',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.pnpm-store',
]);

export interface Daemon {
  /** Resolves after the first scan has run. */
  ready: Promise<void>;
  clientId: string;
  /** Force a scan now (tests). */
  scanNow(): Promise<void>;
  stop(): Promise<void>;
}

function now(): string {
  return new Date().toLocaleTimeString('es', { hour12: false });
}

/**
 * The radar daemon: watches the working copy, turns uncommitted changes into
 * symbol-level snapshots (never contents) and streams them to the room over
 * the WebSocket. Prints alerts and events that concern the human running it.
 */
export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const { project } = opts;
  if (!project.member) throw new Error('no member credentials');
  const token = project.member.token;
  const repoRoot = project.repoRoot;
  const clientId = radarClientId(project.home, repoRoot);
  const extractor = opts.extractor ?? (await createExtractor());
  const snapshotter = new RadarSnapshotter(repoRoot, extractor);
  const rest = clientFor(project.server, token, 5_000);
  const log = (line: string) => opts.log(`[${now()}] ${line}`);

  let me: Member | null = null;
  let dir: Directory = { members: [], agents: [] };
  let latest: Snapshot | null = null;
  let sentKey: string | null = null;
  let radarUnsupported = false;
  let refSeq = 0;
  const generatedAt = new MonotonicClock();
  /** Report ref → agent it was attributed to, until the server answers. */
  const inFlight = new Map<string, string | null>();
  /** Agents the server refused as authors (deleted, or another member's). */
  const refusedAgents = new Set<string>();
  const shownAlerts = new Map<string, string>();

  // ---------------------------------------------------------------- output

  const involvesMe = (a: Alert) => me !== null && a.memberIds.includes(me.id);
  function showAlert(a: Alert): void {
    const key = `${a.status}:${a.severity}:${a.title}`;
    if (shownAlerts.get(a.id) === key) return;
    shownAlerts.set(a.id, key);
    const sev = a.severity === 'critical' ? 'CRÍTICA' : a.severity === 'warning' ? 'aviso' : 'info';
    const where = [...a.files, ...a.symbols].slice(0, 4).map((x) => inline(x, 100));
    log(`[alerta ${sev}] ${inline(a.title, 200)}${where.length ? ` · ${where.join(', ')}` : ''}`);
  }

  function actorName(e: PactoEvent): string {
    const a = e.actor;
    if (a.kind === 'system') return 'Pacto';
    if (a.kind === 'agent') return agentName(dir, a.agentId);
    return memberName(dir, a.memberId);
  }

  function onEvent(e: PactoEvent): void {
    switch (e.type) {
      case 'member.joined':
        dir = {
          ...dir,
          members: [...dir.members.filter((m) => m.id !== e.data.member.id), e.data.member],
        };
        log(`${inline(e.data.member.name)} se unió a la room.`);
        return;
      case 'agent.registered':
      case 'agent.updated':
        dir = {
          ...dir,
          agents: [...dir.agents.filter((a) => a.id !== e.data.agent.id), e.data.agent],
        };
        return;
      default:
        break;
    }
    if (!me) return;
    const mine = (actor: PactoEvent['actor']) =>
      actor.kind !== 'system' && actor.memberId === me!.id;
    switch (e.type) {
      case 'alert.raised':
        if (involvesMe(e.data.alert)) showAlert(e.data.alert);
        break;
      case 'alert.resolved':
        if (involvesMe(e.data.alert) && shownAlerts.has(e.data.alert.id)) {
          shownAlerts.delete(e.data.alert.id);
          log(`[alerta resuelta] ${inline(e.data.alert.title, 200)}`);
        }
        break;
      case 'message.sent': {
        const m = e.data.message;
        if (mine(m.from)) break;
        const toMe =
          m.to.kind === 'broadcast' ||
          (m.to.kind === 'member' && m.to.memberId === me.id) ||
          (m.to.kind === 'agent' &&
            dir.agents.find((a) => a.id === (m.to as { agentId: string }).agentId)?.memberId ===
              me.id);
        if (toMe) log(`[mensaje] ${actorName(e)}: ${inline(m.body, 300)}`);
        break;
      }
      case 'task.handoff':
        if (e.data.handoff.toMemberId === me.id && !mine(e.actor)) {
          log(
            `[traspaso] ${actorName(e)} te traspasó la tarea "${inline(e.data.task.title, 120)}".`,
          );
        }
        break;
      case 'question.asked':
        if (e.data.question.toMemberId === me.id) {
          log(
            `[pregunta para ti] ${actorName(e)}: ${inline(e.data.question.body, 300)} (respóndela en el dashboard)`,
          );
        }
        break;
      case 'proposal.created':
        if (e.data.proposal.requiredApprovers.includes(me.id)) {
          log(
            `[aprobación pendiente] ${actorName(e)} propone cambiar un contrato: ${inline(e.data.proposal.summary, 200)} (revísala en el dashboard)`,
          );
        }
        break;
      case 'task_change.requested':
        if (e.data.request.approverMemberId === me.id) {
          log(
            `[aprobación pendiente] ${actorName(e)} pide cambiar tu tarea ${e.data.request.taskId}: ${inline(e.data.request.reason, 200)}`,
          );
        }
        break;
      case 'contract.versioned':
        log(
          `[contrato] ${e.data.contract.name} subió de v${e.data.previousVersion} a v${e.data.contract.version}.`,
        );
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------- reporting

  /** The agent whose edits this working copy holds, from the hooks' local records. */
  function currentAgent(snap: Snapshot): string | null {
    if (!me || snap.files.length === 0) return null;
    return attributedAgentId(project.home, {
      roomId: project.config.roomId,
      server: project.server,
      memberId: me.id,
      clientId,
      exclude: refusedAgents,
    });
  }

  function sendLatest(force = false): void {
    if (!latest || radarUnsupported || !conn.isReady) return;
    const agentId = currentAgent(latest);
    const key = `${agentId ?? '-'}|${snapshotKey(latest)}`;
    if (!force && key === sentKey) return;
    const ref = `r${++refSeq}`;
    const report = toReport(latest, clientId, agentId, generatedAt.next());
    if (conn.send({ type: 'radar.report', ref, report })) {
      sentKey = key;
      inFlight.set(ref, agentId);
      if (inFlight.size > 64) inFlight.delete(inFlight.keys().next().value!);
    }
  }

  const conn = new PactoConnection({
    server: project.server,
    token,
    heartbeatMs: opts.heartbeatMs,
    backoff: opts.backoff,
    onReady: (frame, reconnect) => {
      me = frame.member;
      log(
        reconnect
          ? 'Reconectado; reenvío el estado del radar.'
          : `Conectado a la room "${inline(frame.room.name)}" como ${inline(frame.member.name)}.`,
      );
      radarUnsupported = false;
      // Read the room first: the server may hold a newer report of this working
      // copy (a previous run with a clock ahead of ours) that would shadow ours.
      rest
        .call('state')
        .then((snap: RoomSnapshot) => {
          dir = { members: snap.members, agents: snap.agents };
          const held = snap.workingSets.find((w) => w.clientId === clientId);
          if (held) generatedAt.raiseFloor(held.generatedAt);
          for (const a of snap.alerts) if (involvesMe(a) && a.status === 'open') showAlert(a);
        })
        .catch(() => undefined)
        .finally(() => sendLatest(true));
    },
    onFrame: (frame) => {
      if (frame.type === 'event') onEvent(frame.event);
      else if (frame.type === 'radar.ack') {
        inFlight.delete(frame.ref);
        for (const a of frame.alerts) if (a.status === 'open') showAlert(a);
      } else if (frame.type === 'error') {
        const attributed = frame.ref !== undefined ? inFlight.get(frame.ref) : undefined;
        if (frame.ref !== undefined) inFlight.delete(frame.ref);
        if (frame.code === 'unsupported') {
          if (!radarUnsupported) {
            log(
              'El servidor no tiene el radar habilitado: sigo vigilando y avisaré de eventos, pero no envío reportes hasta reconectar.',
            );
          }
          radarUnsupported = true;
          sentKey = null;
        } else if (frame.code === 'forbidden' && attributed) {
          // The agent no longer exists on the server: report without it.
          refusedAgents.add(attributed);
          sentKey = null;
          sendLatest();
        } else if (frame.ref) {
          log(
            `El servidor rechazó un reporte del radar (${inline(frame.code)}): ${inline(frame.message, 200)}`,
          );
          sentKey = null;
        }
      }
    },
    onState: (state, info) => {
      if (state === 'closed') log(`Conexión perdida (${info ?? ''}); reintento…`);
    },
    onFatal: (reason) => {
      log(
        `El servidor rechazó tus credenciales (${inline(reason, 100)}). Ejecuta \`pacto init\` de nuevo.`,
      );
      opts.onFatal?.(reason);
    },
  });

  // --------------------------------------------------------------- scanning

  let scanning: Promise<void> | null = null;
  let again = false;
  async function scan(): Promise<void> {
    if (scanning) {
      again = true;
      return scanning;
    }
    scanning = (async () => {
      do {
        again = false;
        try {
          latest = await snapshotter.snapshot();
          sendLatest();
        } catch (err) {
          log(
            `No pude leer el estado de git: ${inline(err instanceof Error ? err.message : String(err), 200)}`,
          );
        }
      } while (again);
    })();
    try {
      await scanning;
    } finally {
      scanning = null;
    }
  }

  let debounce: NodeJS.Timeout | null = null;
  function schedule(): void {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      void scan();
    }, opts.debounceMs ?? 400);
  }

  // --------------------------------------------------------------- watching

  let ignoredDirs = new Set<string>();
  let ignoredFiles = new Set<string>();
  async function refreshIgnored(): Promise<void> {
    const list = await ignoredPaths(repoRoot);
    ignoredDirs = new Set(list.filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1)));
    ignoredFiles = new Set(list.filter((p) => !p.endsWith('/')));
  }
  await refreshIgnored();
  const heavyChecked = new Map<string, boolean>();

  function ignored(path: string): boolean {
    const rel = relative(repoRoot, path).split(sep).join('/');
    if (rel === '' || rel.startsWith('..')) return false;
    const parts = rel.split('/');
    if (parts[0] === '.git') return true;
    if (ignoredFiles.has(rel)) return true;
    for (let i = 1; i <= parts.length; i++) {
      if (ignoredDirs.has(parts.slice(0, i).join('/'))) return true;
    }
    const last = parts[parts.length - 1]!;
    if (HEAVY_DIRS.has(last)) {
      let v = heavyChecked.get(rel);
      if (v === undefined) {
        v = isIgnoredSync(repoRoot, rel);
        heavyChecked.set(rel, v);
      }
      return v;
    }
    return false;
  }

  const watchers: FSWatcher[] = [];
  const watching: Promise<void>[] = [];
  // Listen for `ready` as soon as a watcher exists: chokidar may finish its
  // initial crawl while this function is still awaiting something else.
  const track = (w: FSWatcher) => {
    watching.push(new Promise<void>((resolve) => w.once('ready', () => resolve())));
    watchers.push(w);
    return w;
  };
  const tree = track(watch(repoRoot, { ignored, ignoreInitial: true, persistent: true }));
  tree.on('all', (_event, path) => {
    if (path.endsWith('.gitignore')) void refreshIgnored().then(schedule);
    else schedule();
  });
  tree.on('error', (err) => log(`Error del observador de archivos: ${inline(String(err), 200)}`));
  const gd = await gitDir(repoRoot);
  if (gd) {
    // Commits, checkouts and staging change the working set without touching files.
    const meta = track(
      watch([join(gd, 'HEAD'), join(gd, 'index')], { ignoreInitial: true, persistent: true }),
    );
    meta.on('all', schedule);
  }

  const rescan = setInterval(() => void scan(), opts.rescanMs ?? 60_000);
  rescan.unref();

  conn.start();
  // Ready means watching and scanned: an edit made right after `ready` must
  // never fall into the gap before chokidar finishes its initial crawl.
  const ready = Promise.all(watching).then(() => scan());

  return {
    ready,
    clientId,
    scanNow: scan,
    async stop() {
      clearInterval(rescan);
      if (debounce) clearTimeout(debounce);
      await Promise.all(watchers.map((w) => w.close()));
      await conn.stop();
      if (scanning) await scanning.catch(() => undefined);
    },
  };
}
