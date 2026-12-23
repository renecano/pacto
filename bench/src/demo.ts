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
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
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
  waitFor,
  type InstalledCli,
} from '@pacto/e2e/harness';
import { DashboardRecorder } from './recorder.js';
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
  // By name: Node resolves claude(.exe) from PATH. Asking `where`/`which` for
  // the full path breaks on Windows when the user folder has non-ASCII
  // characters (the console code page mangles them).
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`\`claude\` CLI not usable: ${r.error?.message ?? r.stderr}`);
  return 'claude';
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
function sanitizer(works: string[], homes: string[]): (text: string) => string {
  // Every spelling a path takes in transcripts and events: escaped, Windows,
  // POSIX, URL-encoded (with and without the drive) and the folder name
  // Claude Code derives from it (C--Users-…).
  const variants = (p: string) => {
    const fwd = slash(p);
    const back = fwd.replace(/\//g, '\\');
    const url = encodeURI(fwd);
    return [
      back.replace(/\\/g, '\\\\'),
      back,
      fwd,
      url,
      url.replace(/^[A-Za-z]:/, ''),
      p.replace(/[^A-Za-z0-9]/g, '-'),
    ];
  };
  const pairs: [string, string][] = [
    ...works.flatMap((w) => variants(w).map((v): [string, string] => [v, '<work>'])),
    ...homes.flatMap((h, i) => variants(h).map((v): [string, string] => [v, `<pacto-home-${i}>`])),
    ...variants(homedir()).map((v): [string, string] => [v, '<home>']),
    ...variants(tmpdir()).map((v): [string, string] => [v, '<tmp>']),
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
    if (user && user.length > 2) {
      for (const u of [user, encodeURIComponent(user)]) out = out.split(u).join('<user>');
    }
    return out;
  };
}

/** What must never appear in anything published: the machine's user, home and git email. */
function personalNeedles(): string[] {
  const user = userInfo().username;
  const email = spawnSync('git', ['config', '--global', 'user.email'], {
    encoding: 'utf8',
  }).stdout.trim();
  return [
    user.length > 2 ? user : '',
    user.length > 2 ? encodeURIComponent(user) : '',
    homedir().replace(/[^A-Za-z0-9]/g, '-'),
    slash(homedir()),
    email,
  ].filter(Boolean);
}

/** Last line of defense: refuse to write a file that still names the machine's user. */
function assertPublishable(files: Record<string, string>): void {
  const needles = personalNeedles();
  const leaks = Object.entries(files).flatMap(([name, text]) =>
    needles.filter((n) => text.includes(n)).map(() => name),
  );
  if (leaks.length > 0) {
    throw new Error(`refusing to publish: personal data left in ${[...new Set(leaks)].join(', ')}`);
  }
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
    // One hook_response per hook run (hook_started/hook_progress would count it twice).
    if (m.type === 'system' && m.subtype === 'hook_response') {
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
  // On Windows the temp folder can come as an 8.3 short path (C:\Users\USUARI~1\…).
  // Claude Code's permissions do not recognize it as inside the project (the
  // agents could not even read their files), so everything the sessions, hooks
  // and daemons see uses the real long path. Node's cpSync fails on long paths
  // with non-ASCII characters, so the fixture copy keeps the short one.
  const real = (p: string) => realpathSync.native(p);
  const work = tempDir('pacto-demo-');
  const homes = { ana: real(tempDir('pacto-demo-ana-')), beto: real(tempDir('pacto-demo-beto-')) };
  const clean = sanitizer([work, real(work)], [homes.ana, homes.beto]);
  const log = (s: string) => process.stdout.write(`${s}\n`);
  const cli: InstalledCli = installCliFromTarball(work);
  const server = await startBuiltServer(work);
  try {
    createOrigin(work);
    const repos = { ana: real(cloneFor(work, 'ana')), beto: real(cloneFor(work, 'beto')) };
    // The room is named after the `origin` remote, and the dashboard shows it:
    // a local path there would put the machine's user name on screen. Each
    // clone gets a neutral origin and pushes and fetches through `local`.
    for (const repo of Object.values(repos)) {
      git(repo, 'remote', 'rename', 'origin', 'local');
      git(repo, 'remote', 'add', 'origin', 'https://github.com/equipo-hackaton/app.git');
    }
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
    git(repos.ana, 'push', '-q', 'local', 'main');
    git(repos.beto, 'pull', '-q', '--ff-only', 'local', 'main');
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
    const { contract } = await betoApi.call('createContract', {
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

    // Ana's dashboard, recorded for the README GIF. Pixels cannot be
    // sanitized afterwards, so what the dashboard shows is checked first.
    assertPublishable({ 'room state': JSON.stringify(await anaApi.call('state')) });
    const rec = await DashboardRecorder.open(server.url, ana.token, '/agents');
    await rec.snap(2500);
    rec.start(1500);

    log('Fase 1: las dos sesiones de Claude Code en paralelo…');
    const [a1, b1] = await Promise.all([
      runClaude(bin, 'ana', 1, repos.ana, homes.ana, PROMPTS.ana1, null),
      runClaude(bin, 'beto', 1, repos.beto, homes.beto, PROMPTS.beto1, null),
    ]);
    log(
      `  Ana: ${a1.exitCode} en ${(a1.ms / 1000).toFixed(0)} s · Beto: ${b1.exitCode} en ${(b1.ms / 1000).toFixed(0)} s`,
    );

    rec.stop();
    const afterPhase1 = await anaApi.call('state');
    if (afterPhase1.alerts.some((a) => a.status === 'open')) {
      await rec.show('/alerts');
      await rec.snap(3000);
    }

    log('Fase 2: Ana revisa sus pendientes como humana, en el dashboard…');
    const decisions: string[] = [];
    const pending = afterPhase1.proposals.filter(
      (x) => x.status === 'pending' && x.requiredApprovers.includes(ana.memberId),
    );
    await rec.show('/approvals', 1000);
    await rec.snap(3500);
    for (const p of pending) {
      const approve = rec.page.getByTestId('proposal-approve').first();
      await rec.page.getByTestId('proposal-comment').first().fill('Ok, adapto el front.');
      await rec.snap(1500);
      await approve.click();
      await waitFor(
        async () =>
          (await anaApi.call('state')).proposals.find((x) => x.id === p.id)?.status !== 'pending',
        10_000,
      );
      decisions.push(`aprobó en el dashboard la propuesta ${p.id}: ${p.summary}`);
    }
    for (const r of afterPhase1.taskChangeRequests.filter(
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
    await rec.show(`/contracts/${contract.id}`, 1000);
    await rec.snap(4000);

    await rec.show('/agents');
    rec.start(1500);
    log('Fase 3: cada sesión retoma con un seguimiento…');
    const [b2, a2] = await Promise.all([
      runClaude(bin, 'beto', 2, repos.beto, homes.beto, PROMPTS.beto2, b1.sessionId),
      runClaude(bin, 'ana', 2, repos.ana, homes.ana, PROMPTS.ana2, a1.sessionId),
    ]);

    rec.stop();
    await rec.show('/messages', 1000);
    await rec.snap(4000);
    await rec.show('/tasks', 1000);
    await rec.snap(3000);
    const gif = rec.writeGif(join(ROOT, 'docs', 'media', 'demo.gif'));
    await rec.close();
    log(`  GIF: ${gif.frames} cuadros, ${(gif.bytes / 1e6).toFixed(1)} MB`);

    await Promise.all(daemons.map((d) => d.stop()));

    log('Fase 4: integración con git y compilación del resultado…');
    const diffs = { ana: git(repos.ana, 'diff'), beto: git(repos.beto, 'diff') };
    for (const [who, repo] of Object.entries(repos)) {
      git(repo, 'add', '-A', 'src');
      const st = git(repo, 'status', '--porcelain');
      if (st.trim()) git(repo, 'commit', '-q', '-m', `${who}: trabajo de su agente`);
    }
    git(repos.ana, 'push', '-q', 'local', 'main');
    git(repos.beto, 'fetch', '-q', 'local');
    const merge = spawnSync('git', ['merge', '--no-edit', 'local/main'], {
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
    const files: Record<string, string> = {
      'events.json': `${clean(JSON.stringify(events, null, 2))}\n`,
      'ana.diff': clean(diffs.ana),
      'beto.diff': clean(diffs.beto),
    };
    for (const r of runs)
      files[`${r.who}-fase${r.phase}.jsonl`] = `${r.lines.map(clean).join('\n')}\n`;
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
      gif: { file: 'docs/media/demo.gif', frames: gif.frames, bytes: gif.bytes },
      events: events.reduce<Record<string, number>>(
        (acc, e) => ((acc[e.type] = (acc[e.type] ?? 0) + 1), acc),
        {},
      ),
      git: { mergedCleanly: merged, mergeOutput: clean(`${merge.stdout}${merge.stderr}`.trim()) },
      build: build ? { ok: build.ok, errors: build.errors } : null,
    };
    files['summary.json'] = `${clean(JSON.stringify(summary, null, 2))}\n`;
    assertPublishable(files);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(outDir, name), text);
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
