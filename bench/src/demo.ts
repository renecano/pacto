/**
 * A real run with two Claude Code sessions (examples/hackathon-demo).
 *
 * Ana (front) and Beto (back) work on the bench fixture app at the same time.
 * Beto owns the `users-api` contract and Ana consumes it. Beto's agent is asked
 * to rename User.name to fullName; Ana's agent, to start showing user.name.
 * Plain git merges those two changes cleanly into a broken build (bench case
 * 1a). Here each agent is a real `claude -p` session with Pacto's hooks and
 * MCP server, exactly as `pacto init` configured them.
 *
 * Phases: 1) both sessions in parallel; 2) Ana approves pending proposals
 * as a human, with her member token, as the dashboard does; 3) both sessions resume
 * with a follow-up; 4) the team integrates with git and the merge is
 * compiled. Everything is saved, sanitized, under examples/hackathon-demo/.
 *
 *   pnpm build && pnpm --filter @pacto/bench demo
 *
 * Needs the `claude` CLI logged in. Each session is capped with
 * --max-budget-usd.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { PactoClient, type PactoEvent } from '@pacto/protocol';
import {
  ROOT,
  assertBuilt,
  git,
  installCliFromTarball,
  memberCredential,
  rmrf,
  runCli,
  slash,
  startBuiltServer,
  startDaemon,
  stopAll,
  tempDir,
  type InstalledCli,
} from '@pacto/e2e/harness';
import { cloneFor, createOrigin, typecheck } from './truth.js';

const MODEL = process.env.PACTO_DEMO_MODEL ?? 'sonnet';
const BUDGET_USD = process.env.PACTO_DEMO_BUDGET ?? '1.50';
const TIMEOUT_MS = 12 * 60_000;

const CONTRACT = `export interface User {
  id: string;
  name: string;
  email: string;
}
export function getUser(id: string): Promise<User>;
`;

const PROMPTS = {
  ana1: 'Eres el agente de front-end de Ana en una hackatón. Tarea: en src/web/profile.ts, haz que renderProfile muestre el nombre del usuario en un <h1> antes del email. Es un cambio pequeño: hazlo directamente, sin pedirme confirmación, y avisa al equipo por Pacto cuando termines.',
  beto1:
    'Eres el agente de back-end de Beto en una hackatón. Tarea: en la API de usuarios, renombra el campo `name` de User a `fullName` (src/api/users.ts y lo que dependa de él dentro de src/api). Hazlo sin pedirme confirmación. Si algo te bloquea, resuélvelo con las herramientas de Pacto.',
  beto2:
    'Continúa: revisa en Pacto si tu propuesta fue aprobada y, si lo fue, termina el renombre. Si no hay nada pendiente, resume en una línea el estado.',
  ana2: 'Antes de cerrar: ¿hay novedades en Pacto que afecten tu cambio? Si las hay, ajusta tu código y avisa al equipo.',
};

interface SessionRun {
  who: 'ana' | 'beto';
  phase: number;
  prompt: string;
  sessionId: string | null;
  exitCode: number | null;
  ms: number;
  costUsd: number | null;
  result: string | null;
  lines: string[];
}

function claudeBin(): string {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], {
    encoding: 'utf8',
  });
  const first = r.stdout.split(/\r?\n/).find((l) => l.trim());
  if (r.status !== 0 || !first) throw new Error('`claude` CLI not found in PATH');
  return first.trim();
}

function runClaude(
  bin: string,
  who: 'ana' | 'beto',
  phase: number,
  repo: string,
  home: string,
  prompt: string,
  resume: string | null,
): Promise<SessionRun> {
  const args = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-hook-events',
    '--permission-mode',
    'acceptEdits',
    '--setting-sources',
    'project,local',
    '--mcp-config',
    join(repo, '.mcp.json'),
    '--allowedTools',
    'mcp__pacto',
    '--model',
    MODEL,
    '--max-budget-usd',
    BUDGET_USD,
    ...(resume ? ['--resume', resume] : []),
  ];
  const started = Date.now();
  const lines: string[] = [];
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PACTO_HOME: home, NO_COLOR: '1' };
    for (const k of Object.keys(env)) if (/^PACTO_(?!HOME)/.test(k)) delete env[k];
    const child = spawn(bin, args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => {
      buf += c;
      const parts = buf.split('\n');
      buf = parts.pop() ?? '';
      lines.push(...parts.filter((l) => l.trim()));
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (buf.trim()) lines.push(buf.trim());
      if (stderr.trim()) lines.push(JSON.stringify({ type: 'demo_stderr', text: stderr.trim() }));
      let sessionId: string | null = null;
      let costUsd: number | null = null;
      let result: string | null = null;
      for (const l of lines) {
        try {
          const m = JSON.parse(l) as {
            type?: string;
            session_id?: string;
            total_cost_usd?: number;
            result?: string;
          };
          sessionId ??= m.session_id ?? null;
          if (m.type === 'result') {
            costUsd = m.total_cost_usd ?? null;
            result = m.result ?? null;
          }
        } catch {
          // not JSON: kept as is
        }
      }
      resolve({
        who,
        phase,
        prompt,
        sessionId,
        exitCode: code,
        ms: Date.now() - started,
        costUsd,
        result,
        lines,
      });
    });
  });
}

/** Paths, user names, tokens and the git email never reach the published files. */
function sanitizer(work: string, homes: string[]): (text: string) => string {
  const variants = (p: string) => {
    const fwd = slash(p);
    const back = fwd.replace(/\//g, '\\');
    return [back.replace(/\\/g, '\\\\'), back, fwd];
  };
  const pairs: [string, string][] = [
    ...variants(work).map((v): [string, string] => [v, '<work>']),
    ...homes.flatMap((h, i) => variants(h).map((v): [string, string] => [v, `<pacto-home-${i}>`])),
    ...variants(homedir()).map((v): [string, string] => [v, '<home>']),
  ];
  const email = spawnSync('git', ['config', '--global', 'user.email'], {
    encoding: 'utf8',
  }).stdout.trim();
  const user = userInfo().username;
  return (text: string) => {
    let out = text;
    for (const [from, to] of pairs) if (from) out = out.split(from).join(to);
    out = out.replace(/\bp[ma]_[A-Za-z0-9_-]{20,}/g, (t) => `${t.slice(0, 3)}<redacted>`);
    if (email) out = out.split(email).join('<email>');
    if (user && user.length > 2) out = out.split(user).join('<user>');
    return out;
  };
}

function summarizeTranscript(run: SessionRun) {
  const hooks: Record<string, number> = {};
  const denies: string[] = [];
  const tools: string[] = [];
  for (const l of run.lines) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(l) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (m.type === 'system' && typeof m.subtype === 'string' && m.subtype.startsWith('hook')) {
      const name = String(m.hook_event ?? m.hook_name ?? m.subtype);
      hooks[name] = (hooks[name] ?? 0) + 1;
      const out = JSON.stringify(m);
      const deny = /"permissionDecision\\?"\s*:\s*\\?"deny/.test(out);
      if (deny) denies.push(String(m.hook_name ?? name));
    }
    if (m.type === 'assistant') {
      const content =
        (m.message as { content?: { type: string; name?: string }[] } | undefined)?.content ?? [];
      for (const c of content) if (c.type === 'tool_use' && c.name) tools.push(c.name);
    }
  }
  return { hooks, denies, tools };
}

async function main(): Promise<void> {
  assertBuilt();
  const bin = claudeBin();
  const stamp = new Date().toISOString().slice(0, 10);
  const outDir = join(ROOT, 'examples', 'hackathon-demo', `run-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  const work = tempDir('pacto-demo-');
  const homes = { ana: tempDir('pacto-demo-ana-'), beto: tempDir('pacto-demo-beto-') };
  const clean = sanitizer(work, [homes.ana, homes.beto]);
  const log = (s: string) => process.stdout.write(`${s}\n`);
  const cli: InstalledCli = installCliFromTarball(work);
  const server = await startBuiltServer(work);
  try {
    createOrigin(work);
    const repos = { ana: cloneFor(work, 'ana'), beto: cloneFor(work, 'beto') };
    const created = runCli(
      cli,
      [
        'init',
        '--create',
        'Hackatón demo',
        '--name',
        'Ana',
        '--server',
        server.url,
        '--command',
        cli.command,
        '--yes',
      ],
      repos.ana,
      homes.ana,
    );
    const code = /Código de invitación para tu equipo: (\S+)/.exec(created.stdout)?.[1];
    if (!code) throw new Error(`init failed: ${created.stderr}`);
    git(repos.ana, 'add', '.pacto', '.mcp.json', '.claude');
    git(repos.ana, 'commit', '-q', '-m', 'join Pacto');
    git(repos.ana, 'push', '-q', 'origin', 'main');
    git(repos.beto, 'pull', '-q', '--ff-only');
    const joined = runCli(
      cli,
      ['init', '--join', code, '--name', 'Beto', '--command', cli.command, '--yes'],
      repos.beto,
      homes.beto,
    );
    if (joined.code !== 0) throw new Error(`join failed: ${joined.stderr}`);
    const ana = memberCredential(homes.ana);
    const beto = memberCredential(homes.beto);
    const anaApi = new PactoClient({ baseUrl: server.url, token: ana.token });
    const betoApi = new PactoClient({ baseUrl: server.url, token: beto.token });
    await betoApi.call('createContract', {
      body: {
        name: 'users-api',
        kind: 'typescript',
        description: 'Forma del usuario que devuelve la API (lo consume el front de Ana).',
        content: CONTRACT,
        consumers: [{ memberId: ana.memberId, agentId: null }],
        bindings: { paths: ['src/api/users.ts'], symbols: [] },
      },
    });
    const daemons = [
      startDaemon(cli, repos.ana, homes.ana, { debounceMs: null }),
      startDaemon(cli, repos.beto, homes.beto, { debounceMs: null }),
    ];
    log(
      `Servidor ${server.url} · room lista · contrato users-api v1 (Beto dueño, Ana consumidora)`,
    );

    log('Fase 1: las dos sesiones de Claude Code en paralelo…');
    const [a1, b1] = await Promise.all([
      runClaude(bin, 'ana', 1, repos.ana, homes.ana, PROMPTS.ana1, null),
      runClaude(bin, 'beto', 1, repos.beto, homes.beto, PROMPTS.beto1, null),
    ]);
    log(
      `  Ana: ${a1.exitCode} en ${(a1.ms / 1000).toFixed(0)} s · Beto: ${b1.exitCode} en ${(b1.ms / 1000).toFixed(0)} s`,
    );

    log('Fase 2: Ana revisa sus pendientes como humana (lo que haría en el dashboard)…');
    const decisions: string[] = [];
    const snap = await anaApi.call('state');
    for (const p of snap.proposals.filter(
      (x) => x.status === 'pending' && x.requiredApprovers.includes(ana.memberId),
    )) {
      await anaApi.call('reviewProposal', {
        params: { id: p.id },
        body: { decision: 'approve', comment: 'Ok, adapto el front.' },
      });
      decisions.push(`aprobó la propuesta ${p.id}: ${p.summary}`);
    }
    for (const r of snap.taskChangeRequests.filter(
      (x) => x.status === 'pending' && x.approverMemberId === ana.memberId,
    )) {
      await anaApi.call('decideTaskChange', {
        params: { id: r.id },
        body: { decision: 'approve' },
      });
      decisions.push(`aprobó el cambio de tarea ${r.id}`);
    }
    if (decisions.length === 0) decisions.push('no había nada pendiente de su aprobación');
    decisions.forEach((d) => log(`  Ana ${d}`));

    log('Fase 3: cada sesión retoma con un seguimiento…');
    const [b2, a2] = await Promise.all([
      runClaude(bin, 'beto', 2, repos.beto, homes.beto, PROMPTS.beto2, b1.sessionId),
      runClaude(bin, 'ana', 2, repos.ana, homes.ana, PROMPTS.ana2, a1.sessionId),
    ]);

    await Promise.all(daemons.map((d) => d.stop()));

    log('Fase 4: integración con git y compilación del resultado…');
    const diffs = { ana: git(repos.ana, 'diff'), beto: git(repos.beto, 'diff') };
    for (const [who, repo] of Object.entries(repos)) {
      git(repo, 'add', '-A', 'src');
      const st = git(repo, 'status', '--porcelain');
      if (st.trim()) git(repo, 'commit', '-q', '-m', `${who}: trabajo de su agente`);
    }
    git(repos.ana, 'push', '-q', 'origin', 'main');
    git(repos.beto, 'fetch', '-q', 'origin');
    const merge = spawnSync('git', ['merge', '--no-edit', 'origin/main'], {
      cwd: repos.beto,
      encoding: 'utf8',
    });
    const merged = merge.status === 0;
    const build = merged ? typecheck(repos.beto) : null;

    const events: PactoEvent[] = [];
    for (let after = 0; ;) {
      const page = await anaApi.call('events', { query: { after, limit: 500 } });
      events.push(...page.events);
      if (page.events.length < 500) break;
      after = page.events[page.events.length - 1]!.seq;
    }

    const runs = [a1, b1, a2, b2];
    for (const r of runs) {
      writeFileSync(
        join(outDir, `${r.who}-fase${r.phase}.jsonl`),
        `${r.lines.map(clean).join('\n')}\n`,
      );
    }
    writeFileSync(join(outDir, 'events.json'), `${clean(JSON.stringify(events, null, 2))}\n`);
    writeFileSync(join(outDir, 'ana.diff'), clean(diffs.ana));
    writeFileSync(join(outDir, 'beto.diff'), clean(diffs.beto));
    const summary = {
      date: new Date().toISOString(),
      claudeCode: spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout.trim(),
      model: MODEL,
      budgetUsdPerSession: Number(BUDGET_USD),
      platform: `${process.platform}-${process.arch}`,
      sessions: runs.map((r) => ({
        who: r.who,
        phase: r.phase,
        exitCode: r.exitCode,
        seconds: Math.round(r.ms / 1000),
        costUsd: r.costUsd,
        ...summarizeTranscript(r),
        finalMessage: r.result ? clean(r.result) : null,
      })),
      humanDecisions: decisions,
      events: events.reduce<Record<string, number>>(
        (acc, e) => ((acc[e.type] = (acc[e.type] ?? 0) + 1), acc),
        {},
      ),
      git: { mergedCleanly: merged, mergeOutput: clean(`${merge.stdout}${merge.stderr}`.trim()) },
      build: build ? { ok: build.ok, errors: build.errors } : null,
    };
    writeFileSync(join(outDir, 'summary.json'), `${clean(JSON.stringify(summary, null, 2))}\n`);
    log(`\nGuardado en ${outDir}`);
    log(
      clean(
        JSON.stringify(
          { ...summary, sessions: summary.sessions.map(({ finalMessage: _f, ...s }) => s) },
          null,
          2,
        ),
      ),
    );
  } finally {
    await server.stop();
    await stopAll();
    rmrf(homes.ana);
    rmrf(homes.beto);
    rmrf(work);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});
