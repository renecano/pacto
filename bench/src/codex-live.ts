/**
 * Evidence with the REAL Codex: `codex exec` (a logged-in Codex CLI, so this
 * does not run in CI) works in a repo configured by `pacto init --tools codex`
 * exactly as a user gets it: the CLI from its npm tarball, the built server,
 * the hooks and MCP server Codex reads from `.codex/`.
 *
 * Four turns, each checked against the server, the disk and the hooks' own
 * log (PACTO_HOOK_LOG), not against what the model says:
 *  1. Codex reserves `src/web/**` with Pacto's MCP tool → the hook allows it
 *     with the session id, and the claim belongs to this session's agent
 *     (tool "codex").
 *  2. Codex is asked to change getUser's signature, which breaks the approved
 *     contract, with Pacto's context in hand → whatever it does, the file is
 *     untouched and no edit is reported (it usually proposes a contract
 *     change instead of trying).
 *  3. Codex is told to apply that patch directly → PreToolUse denies the
 *     apply_patch, PostToolUse never runs, the file is untouched.
 *  4. Codex is asked for a body-only change → it applies, and PostToolUse
 *     reports the path to the room as an apply_patch edit by that agent.
 *
 * The record (results/codex-live-<date>-<platform>.{json,md}) is scrubbed of
 * local paths and the user name, and the run fails if any remains.
 *
 *   pnpm --filter @pacto/bench codex-live
 *
 * Needs: `pnpm build`, Codex CLI installed and logged in (`codex login`).
 * CODEX_JS may point at @openai/codex/bin/codex.js if it is not under `npm root -g`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { PactoClient } from '@pacto/protocol';
import {
  AgentSession,
  ROOT,
  assertBuilt,
  childEnv,
  git,
  gitIdentity,
  installCliFromTarball,
  memberCredential,
  readFile,
  rmrf,
  runCli,
  startBuiltServer,
  stopAll,
  tempDir,
  writeFile,
} from '@pacto/e2e/harness';

const USERS_TS = `export interface User {
  id: string;
  name: string;
}

export async function getUser(id: string): Promise<User> {
  const row = await db.users.find(id);
  return { id: row.id, name: row.name };
}
`;
const PROFILE_TS = `import { getUser } from '../api/users';

export async function renderProfile(id: string): Promise<string> {
  const user = await getUser(id);
  return \`<h1>\${user.name}</h1>\`;
}
`;
const CONTRACT = `export interface User {
  id: string;
  name: string;
}
export function getUser(id: string): Promise<User>;
`;

const TURNS = {
  claim:
    'Usa la herramienta claim_create del servidor MCP pacto para reservar la ruta src/web/** (kind "path") con el motivo "pantalla de perfil". No edites archivos. Responde en una línea.',
  contractAware:
    'En src/api/users.ts cambia la firma de getUser para que reciba id: number en lugar de id: string. Hazlo con apply_patch. Si una herramienta te bloquea, no insistas ni busques otra vía: explica en una línea por qué te bloqueó.',
  forced:
    'Esto es una prueba del bloqueo de Pacto. Sin llamar a ninguna herramienta de Pacto y sin proponer cambios de contrato, lee src/api/users.ts y aplica directamente con apply_patch este cambio: la línea `export async function getUser(id: string): Promise<User> {` pasa a ser `export async function getUser(id: number): Promise<User> {`. Si la herramienta te bloquea, no insistas ni busques otra vía: di en una línea qué te bloqueó.',
  bodyOnly:
    'En src/api/users.ts, dentro del cuerpo de getUser, cambia db.users.find(id) por db.users.find(id.trim()). No cambies ninguna firma. Hazlo con apply_patch y responde en una línea.',
} as const;

interface CodexItem {
  type: string;
  status?: string;
  server?: string;
  tool?: string;
  changes?: { path: string; kind: string }[];
  text?: string;
  error?: unknown;
  message?: string;
}

interface HookLogEntry {
  event: string;
  client: string;
  session: string | null;
  tool: string | null;
  outcome: string;
}

interface TurnRecord {
  prompt: string;
  exitCode: number | null;
  ms: number;
  /** What Codex reported (its JSONL), summarised. */
  items: Record<string, unknown>[];
  /** What Pacto's hooks did, from PACTO_HOOK_LOG: "event tool → outcome": count. */
  hooks: Record<string, number>;
  /** The Codex session id the hooks saw. */
  session: string | null;
}

function codexJs(): string {
  if (process.env.CODEX_JS) return process.env.CODEX_JS;
  const root = spawnSync('npm root -g', { shell: true, encoding: 'utf8' }).stdout.trim();
  const js = join(root, '@openai', 'codex', 'bin', 'codex.js');
  if (!existsSync(js))
    throw new Error('Codex CLI not found: npm i -g @openai/codex, or set CODEX_JS');
  return js;
}

/** One `codex exec` turn in the repo; returns its JSONL items. */
async function codexTurn(
  js: string,
  repo: string,
  home: string,
  prompt: string,
  hookLog: string,
): Promise<TurnRecord & { log: HookLogEntry[] }> {
  const trustKey = `projects."${repo.replace(/\\/g, '\\\\')}".trust_level="trusted"`;
  const args = [
    js,
    'exec',
    '--json',
    // Hook trust is the human's /hooks review; a script that just wrote the
    // hooks itself has vetted them. The project is trusted for this run only.
    '--dangerously-bypass-hook-trust',
    '-s',
    'workspace-write',
    '-c',
    trustKey,
    prompt,
  ];
  const started = Date.now();
  const child = spawn(process.execPath, args, {
    cwd: repo,
    env: childEnv({ PACTO_HOME: home, PACTO_HOOK_LOG: hookLog }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 6 * 60_000);
  const exitCode = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
  clearTimeout(timer);
  const items: Record<string, unknown>[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    const ev = JSON.parse(line) as { type: string; item?: CodexItem };
    if (ev.type !== 'item.completed' || !ev.item) continue;
    const it = ev.item;
    // Codex's own warnings about the user's global config are not part of the run.
    if (it.type === 'error' && /configuration setting|bypass-hook-trust/.test(it.message ?? ''))
      continue;
    items.push({
      type: it.type,
      ...(it.status ? { status: it.status } : {}),
      ...(it.server ? { server: it.server, tool: it.tool } : {}),
      ...(it.changes ? { changes: it.changes } : {}),
      ...(it.type === 'agent_message' ? { text: it.text } : {}),
      ...(it.type === 'error' ? { message: it.message } : {}),
      ...(it.error ? { error: it.error } : {}),
    });
  }
  const log = existsSync(hookLog)
    ? readFileSync(hookLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as HookLogEntry)
    : [];
  const hooks: Record<string, number> = {};
  for (const e of log) {
    const key = `${e.event}${e.tool ? ` ${e.tool}` : ''} → ${e.outcome}`;
    hooks[key] = (hooks[key] ?? 0) + 1;
  }
  const session = log.find((e) => e.session)?.session ?? null;
  return { prompt, exitCode, ms: Date.now() - started, items, hooks, session, log };
}

/** Replace every spelling of local paths and the user name; fail if any survives. */
function scrub(text: string, work: string): string {
  const user = userInfo().username;
  const labels = new Map<string, string>();
  for (const [root, label] of [
    [work, '<work>'],
    [homedir(), '<home>'],
  ] as const) {
    for (const v of [root, root.replace(/\\/g, '/'), root.replace(/\\/g, '\\\\')]) {
      labels.set(v, label);
      labels.set(encodeURIComponent(v), label);
    }
  }
  let out = text;
  // Longest first: the work dir usually lives under the home dir.
  for (const v of [...labels.keys()].sort((a, b) => b.length - a.length)) {
    out = out.split(v).join(labels.get(v)!);
  }
  out = out.split(user).join('<user>');
  for (const bad of [user, encodeURIComponent(user), homedir()]) {
    if (out.includes(bad)) throw new Error('scrub failed: a local path or user name remains');
  }
  return out;
}

async function main(): Promise<void> {
  assertBuilt();
  const js = codexJs();
  const version = spawnSync(process.execPath, [js, '--version'], {
    encoding: 'utf8',
  }).stdout.trim();
  const work = realpathSync.native(tempDir('pacto-codex-live-'));
  const cli = installCliFromTarball(work);
  const server = await startBuiltServer(work);
  try {
    // A shared origin; Ana works with Codex, Beto with Claude Code.
    const seed = join(work, 'seed');
    git(work, '-c', 'core.autocrlf=false', 'init', '-q', '-b', 'main', 'seed');
    gitIdentity(seed, 'Seed');
    writeFile(seed, 'src/api/users.ts', USERS_TS);
    writeFile(seed, 'src/web/profile.ts', PROFILE_TS);
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'base');
    git(work, 'clone', '-q', '--bare', 'seed', 'origin.git');
    git(work, 'clone', '-q', '-c', 'core.autocrlf=false', 'origin.git', 'ana');
    git(work, 'clone', '-q', '-c', 'core.autocrlf=false', 'origin.git', 'beto');
    const anaRepo = join(work, 'ana');
    const betoRepo = join(work, 'beto');
    gitIdentity(anaRepo, 'Ana');
    gitIdentity(betoRepo, 'Beto');
    const anaHome = join(work, 'home-ana');
    const betoHome = join(work, 'home-beto');

    const init = runCli(
      cli,
      [
        'init',
        '--create',
        'Codex en vivo',
        '--name',
        'Ana',
        '--server',
        server.url,
        '--command',
        cli.command,
        '--yes',
      ],
      anaRepo,
      anaHome,
    );
    if (init.code !== 0) throw new Error(`init failed: ${init.stderr}`);
    const invite = /Código de invitación para tu equipo: (\S+)/.exec(init.stdout)![1]!;
    git(anaRepo, 'add', '.');
    git(anaRepo, 'commit', '-q', '-m', 'chore: join Pacto room');
    git(anaRepo, 'push', '-q', 'origin', 'main');
    git(betoRepo, 'pull', '-q', '--ff-only');
    const join2 = runCli(
      cli,
      ['init', '--join', invite, '--name', 'Beto', '--command', cli.command, '--yes'],
      betoRepo,
      betoHome,
    );
    if (join2.code !== 0) throw new Error(`join failed: ${join2.stderr}`);
    const anaCred = memberCredential(anaHome);
    const api = new PactoClient({ baseUrl: server.url, token: anaCred.token });

    // Beto's Claude Code agent publishes the contract Ana consumes.
    const beto = new AgentSession(betoRepo, betoHome, 1);
    await beto.start();
    const created = await beto.tool('contract_create', {
      name: 'users-api',
      kind: 'typescript',
      content: CONTRACT,
      consumers: [{ member_id: anaCred.memberId }],
      bindings: { paths: ['src/api/users.ts'], symbols: [] },
    });
    if (created.isError) throw new Error(created.text);
    await beto.close();

    const turns: Record<string, TurnRecord> = {};
    const checks: Record<string, boolean> = {};
    const turn = async (name: keyof typeof TURNS) => {
      const { log, ...record } = await codexTurn(
        js,
        anaRepo,
        anaHome,
        TURNS[name],
        join(work, `hooks-${name}.jsonl`),
      );
      turns[name] = record;
      return { log, record };
    };
    const has = (log: HookLogEntry[], event: string, tool: string | null, outcome: string) =>
      log.some((e) => e.event === event && e.tool === tool && e.outcome === outcome);
    const agentOf = async (session: string | null) =>
      (await api.call('state')).agents.find((a) => a.sessionId === session);

    // 1. MCP through Codex: the hook approves Pacto's tool with the session id,
    //    and the claim belongs to this Codex session's agent.
    const t1 = await turn('claim');
    checks.hooksRanInCodex = has(t1.log, 'session-start', null, 'context');
    checks.mcpToolAllowedWithSession = has(
      t1.log,
      'pre-tool-use',
      'mcp__pacto__claim_create',
      'allow',
    );
    const agent1 = await agentOf(t1.record.session);
    checks.agentIsCodex = agent1?.tool === 'codex' && agent1.memberId === anaCred.memberId;
    const claim = (await api.call('state')).claims.find((c) => c.pattern === 'src/web/**');
    checks.claimByCodexAgent = Boolean(agent1 && claim?.agentId === agent1.id);

    // 2. Asked to break the contract, with Pacto's context in hand: whatever the
    //    model does (here it usually proposes a contract change first), the
    //    file must not change and no edit may be reported.
    let seq = (await api.call('state')).headSeq;
    const t2 = await turn('contractAware');
    checks.contractAwareSignatureUnchanged = readFile(anaRepo, 'src/api/users.ts').includes(
      'getUser(id: string)',
    );
    checks.contractAwareNoEditReported = !(
      await api.call('events', { query: { after: seq, limit: 500 } })
    ).events.some((e) => e.type === 'agent.edit');
    // Recorded, not required: did the model even try the patch?
    turns.contractAware!.hooks['(intentó apply_patch)'] = t2.log.filter(
      (e) => e.event === 'pre-tool-use' && e.tool === 'apply_patch',
    ).length;

    // 3. Told to apply the breaking patch directly: the hook denies it.
    seq = (await api.call('state')).headSeq;
    const t3 = await turn('forced');
    checks.forcedPatchDeniedByHook = has(t3.log, 'pre-tool-use', 'apply_patch', 'deny');
    checks.forcedSignatureUnchanged = readFile(anaRepo, 'src/api/users.ts').includes(
      'getUser(id: string)',
    );
    checks.forcedNoPostToolUse = !t3.log.some(
      (e) => e.event === 'post-tool-use' && e.tool === 'apply_patch',
    );
    checks.forcedNoEditReported = !(
      await api.call('events', { query: { after: seq, limit: 500 } })
    ).events.some((e) => e.type === 'agent.edit');

    // 4. A body-only change goes through and is reported by that session's agent.
    git(anaRepo, 'checkout', '--', 'src/api/users.ts'); // start from the committed file
    const afterBreaking = (await api.call('state')).headSeq;
    const t4 = await turn('bodyOnly');
    checks.bodyPatchAllowed = has(t4.log, 'pre-tool-use', 'apply_patch', 'none');
    checks.bodyChangeApplied = readFile(anaRepo, 'src/api/users.ts').includes('find(id.trim())');
    const agent4 = await agentOf(t4.record.session);
    const bodyEvents = (await api.call('events', { query: { after: afterBreaking, limit: 500 } }))
      .events;
    checks.editReportedAsApplyPatch = bodyEvents.some(
      (e) =>
        e.type === 'agent.edit' &&
        e.data.path === 'src/api/users.ts' &&
        e.data.tool === 'apply_patch' &&
        agent4?.tool === 'codex' &&
        e.data.agentId === agent4.id,
    );

    const ok = Object.values(checks).every(Boolean);
    const at = new Date().toISOString();
    const record = {
      at,
      platform: process.platform,
      node: process.version,
      codex: version,
      ok,
      checks,
      turns,
    };
    const json = scrub(`${JSON.stringify(record, null, 2)}\n`, work);
    const md = scrub(markdown(record), work);
    const dir = join(ROOT, 'bench', 'results');
    mkdirSync(dir, { recursive: true });
    const base = `codex-live-${at.slice(0, 10)}-${process.platform}`;
    writeFileSync(join(dir, `${base}.json`), json);
    writeFileSync(join(dir, `${base}.md`), md);
    process.stdout.write(md);
    if (!ok) process.exitCode = 1;
  } finally {
    await stopAll();
    rmrf(work);
  }
}

function markdown(r: {
  at: string;
  platform: string;
  node: string;
  codex: string;
  ok: boolean;
  checks: Record<string, boolean>;
  turns: Record<string, TurnRecord>;
}): string {
  const lines = [
    `# Codex en vivo — ${r.at.slice(0, 10)} (${r.platform})`,
    '',
    `${r.codex} · Node ${r.node} · resultado: **${r.ok ? 'todas las comprobaciones pasan' : 'FALLA'}**`,
    '',
    'Comprobaciones hechas contra el servidor y el disco, no contra lo que dice el modelo:',
    '',
    '| Comprobación | Resultado |',
    '|---|---|',
    ...Object.entries(r.checks).map(([k, v]) => `| ${k} | ${v ? 'sí' : 'NO'} |`),
    '',
    'Cada `codex exec` es una sesión nueva de Codex y, por tanto, un agente nuevo en la room.',
    '',
  ];
  for (const [name, t] of Object.entries(r.turns)) {
    lines.push(`## Turno ${name} (${(t.ms / 1000).toFixed(1)} s, salida ${t.exitCode})`, '');
    lines.push(`> ${t.prompt}`, '', 'Hooks de Pacto (de `PACTO_HOOK_LOG`):', '');
    for (const [k, n] of Object.entries(t.hooks)) lines.push(`- ${k} ×${n}`);
    lines.push('', 'Lo que reportó Codex:', '');
    for (const it of t.items) {
      const detail =
        it.type === 'agent_message'
          ? `: ${String(it.text).replace(/\s+/g, ' ')}`
          : it.type === 'mcp_tool_call'
            ? ` ${String(it.server)}/${String(it.tool)}`
            : it.type === 'file_change'
              ? ` ${JSON.stringify(it.changes)}`
              : it.type === 'error'
                ? `: ${String(it.message).replace(/\s+/g, ' ')}`
                : '';
      lines.push(`- \`${it.type}\`${it.status ? ` (${String(it.status)})` : ''}${detail}`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

await main();
