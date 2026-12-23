/**
 * The Pacto arm: the same edits, replayed by real clients. Each teammate has a
 * clone, their own Pacto home, the radar daemon (default debounce) and a
 * Claude Code session whose hooks run exactly as Claude Code runs them. An
 * edit goes PreToolUse -> (if not denied) write -> PostToolUse. A deny stops
 * that agent's step, as it does in Claude Code.
 *
 * Detection time: from the moment the step that completes the situation
 * starts to the earliest of a PreToolUse deny or an `alert.raised` event
 * (server timestamp; client and server share the machine clock).
 */
import { PactoClient, type Alert, type PactoEvent } from '@pacto/protocol';
import {
  AgentSession,
  git,
  hookDecision,
  memberCredential,
  rmrf,
  runCli,
  startDaemon,
  tempDir,
  waitFor,
  type InstalledCli,
  type RunningDaemon,
} from '@pacto/e2e/harness';
import type { BenchCase, ClientName } from './cases.js';
import { applyEdit, clientsOf, cloneFor, createOrigin } from './truth.js';

export interface PactoRun {
  detected: boolean;
  /** ms from the completing step to the first deny/alert; null if none. */
  detectMs: number | null;
  mechanism: 'deny' | 'alert' | null;
  denies: { client: ClientName; ms: number }[];
  alerts: { kind: Alert['kind']; severity: Alert['severity']; ms: number; title: string }[];
  /** Alerts raised before the completing step (noise from a single side). */
  earlyAlerts: number;
}

export interface PactoArmOptions {
  cli: InstalledCli;
  serverUrl: string;
  /** How long to keep listening after the completing step. */
  windowMs: number;
  /** Pause between steps, so each teammate's work is seen on its own first. */
  gapMs: number;
  nextSession: () => number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function pactoArm(c: BenchCase, o: PactoArmOptions): Promise<PactoRun> {
  const work = tempDir('pacto-bench-run-');
  const clients = clientsOf(c);
  const daemons: RunningDaemon[] = [];
  const sessions = new Map<ClientName, AgentSession>();
  const homes = new Map<ClientName, string>();
  try {
    createOrigin(work);
    const repos = new Map(clients.map((x) => [x, cloneFor(work, x)]));
    for (const x of clients) homes.set(x, tempDir(`pacto-bench-home-${x}-`));

    // Ana creates the room and commits the config; the rest pull and join.
    const [first, ...rest] = clients;
    const created = runCli(
      o.cli,
      [
        'init',
        '--create',
        `bench ${c.id}`,
        '--name',
        cap(first!),
        '--server',
        o.serverUrl,
        '--command',
        o.cli.command,
        '--yes',
      ],
      repos.get(first!)!,
      homes.get(first!)!,
    );
    if (created.code !== 0) throw new Error(`init --create failed: ${created.stderr}`);
    const code = /Código de invitación para tu equipo: (\S+)/.exec(created.stdout)?.[1];
    if (!code) throw new Error('no invite code in init output');
    git(repos.get(first!)!, 'add', '.pacto', '.mcp.json', '.claude');
    git(repos.get(first!)!, 'commit', '-q', '-m', 'join Pacto');
    git(repos.get(first!)!, 'push', '-q', 'origin', 'main');
    for (const x of rest) {
      git(repos.get(x)!, 'pull', '-q', '--ff-only');
      const joined = runCli(
        o.cli,
        ['init', '--join', code, '--name', cap(x), '--command', o.cli.command, '--yes'],
        repos.get(x)!,
        homes.get(x)!,
      );
      if (joined.code !== 0) throw new Error(`init --join failed: ${joined.stderr}`);
    }
    const creds = new Map(clients.map((x) => [x, memberCredential(homes.get(x)!)]));
    const api = (x: ClientName) =>
      new PactoClient({ baseUrl: o.serverUrl, token: creds.get(x)!.token });
    const observer = api(first!);

    if (c.contract) {
      await api(c.contract.owner).call('createContract', {
        body: {
          name: c.contract.name,
          kind: 'typescript',
          content: c.contract.content,
          consumers: c.contract.consumers.map((x) => ({
            memberId: creds.get(x)!.memberId,
            agentId: null,
          })),
          bindings: { paths: c.contract.paths, symbols: [] },
        },
      });
    }

    for (const x of clients) {
      const s = new AgentSession(repos.get(x)!, homes.get(x)!, o.nextSession());
      const started = await s.start();
      if (started.code !== 0) throw new Error(`SessionStart failed for ${x}`);
      sessions.set(x, s);
      const d = startDaemon(o.cli, repos.get(x)!, homes.get(x)!, { debounceMs: null });
      daemons.push(d);
    }
    for (const d of daemons) {
      await waitFor(() => d.lines.some((l) => l.includes('Conectado')), 30_000);
    }
    // Everyone's daemon has sent its first (clean) report.
    await sleep(1_000);
    const baseSeq = (await observer.call('state')).headSeq;

    let tConflict = 0;
    const denies: PactoRun['denies'] = [];
    for (const [i, step] of c.steps.entries()) {
      if (i === c.steps.length - 1) tConflict = Date.now();
      const s = sessions.get(step.client)!;
      const repo = repos.get(step.client)!;
      for (const e of step.edits) {
        const pre = await s.preEdit(e.file, e.old, e.new);
        if (hookDecision(pre).decision === 'deny') {
          denies.push({ client: step.client, ms: Date.now() - tConflict });
          break; // the agent is blocked: the rest of its step does not happen
        }
        const applied = applyEdit(repo, e);
        if (applied !== 'ok')
          throw new Error(`${c.id}: could not apply ${step.client}'s edit (${applied})`);
        await s.postEdit(e.file, e.old, e.new);
      }
      if (i < c.steps.length - 1) await sleep(o.gapMs);
    }

    // Listen: stop early once something fired and had a moment to settle.
    const events: PactoEvent[] = [];
    let after = baseSeq;
    const deadline = tConflict + o.windowMs;
    let settleUntil = denies.length > 0 ? Date.now() + 1_500 : Infinity;
    while (Date.now() < Math.min(deadline, settleUntil)) {
      const page = await observer.call('events', { query: { after, limit: 500 } });
      for (const ev of page.events) {
        events.push(ev);
        after = ev.seq;
        if (ev.type === 'alert.raised' && settleUntil === Infinity)
          settleUntil = Date.now() + 1_500;
      }
      await sleep(100);
    }

    const raised = events.filter(
      (e): e is Extract<PactoEvent, { type: 'alert.raised' }> => e.type === 'alert.raised',
    );
    const alerts = raised
      .filter((e) => e.at >= tConflict)
      .map((e) => ({
        kind: e.data.alert.kind,
        severity: e.data.alert.severity,
        ms: e.at - tConflict,
        title: e.data.alert.title,
      }));
    const earlyAlerts = raised.length - alerts.length;
    const firstDeny = denies[0]?.ms ?? null;
    const firstAlert = alerts.length ? Math.min(...alerts.map((a) => a.ms)) : null;
    const candidates = [firstDeny, firstAlert].filter((v): v is number => v !== null);
    const detectMs = candidates.length ? Math.min(...candidates) : null;
    return {
      detected: denies.length > 0 || raised.length > 0,
      detectMs,
      mechanism: detectMs === null ? null : detectMs === firstDeny ? 'deny' : 'alert',
      denies,
      alerts,
      earlyAlerts,
    };
  } finally {
    for (const s of sessions.values()) await s.close().catch(() => undefined);
    await Promise.all(daemons.map((d) => d.stop()));
    for (const h of homes.values()) rmrf(h);
    rmrf(work);
  }
}

function cap(x: string): string {
  return x[0]!.toUpperCase() + x.slice(1);
}
