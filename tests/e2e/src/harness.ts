/**
 * Harness for the end-to-end flows. Everything here drives the BUILT
 * artifacts as a user gets them: the server bundle (`apps/server/dist`), the
 * dashboard export (`apps/web/out`) and the CLI packed with `pnpm pack` and
 * installed from the tarball with npm into a clean folder. Hooks are run with
 * the exact command `pacto init` wrote into `.claude/settings.json` (Claude
 * Code) or `.codex/hooks.json` (Codex), through a shell, the way the tool runs
 * them; the MCP server is launched with the exact command from `.mcp.json` or
 * `.codex/config.toml`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PactoClient } from '@pacto/protocol';
import { parse as parseToml } from 'smol-toml';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SERVER_MAIN = join(ROOT, 'apps', 'server', 'dist', 'main.js');
const WEB_OUT = join(ROOT, 'apps', 'web', 'out');

const children = new Set<ChildProcess>();

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function rmrf(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Windows may hold files of a process that just exited; the OS cleans temp.
  }
}

/** Forward slashes work in cmd.exe, PowerShell, Git Bash and POSIX shells. */
export function slash(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Environment for child processes: the user's PATH, never their Pacto home. */
export function childEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(PACTO_|CLAUDE_)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, NO_COLOR: '1', ...extra };
}

/**
 * Set to run the flows against a server that is already running (the Docker
 * image in CI) instead of the local bundle. PACTO_E2E_DB_FILE then points at
 * its database file (a mounted volume) for the privacy check.
 */
const EXTERNAL_URL = process.env.PACTO_E2E_SERVER_URL?.replace(/\/+$/, '') || null;

export function assertBuilt(): void {
  const required = EXTERNAL_URL ? [] : [SERVER_MAIN, join(WEB_OUT, 'index.html')];
  const missing = required.filter((p) => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(`Build first (pnpm build). Missing: ${missing.join(', ')}`);
  }
}

function sh(command: string, cwd: string): string {
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', env: childEnv({}) });
  if (r.status !== 0) {
    throw new Error(`\`${command}\` failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
}

// ---------------------------------------------------------------- CLI package

export interface InstalledCli {
  /** Absolute path of the installed bin entry. */
  bin: string;
  /** Base command for `pacto init --command`. */
  command: string;
  tarball: string;
}

/** `pnpm pack` the CLI, then `npm install` the tarball into a clean folder. */
export function installCliFromTarball(dir: string): InstalledCli {
  const packDir = join(dir, 'pack');
  mkdirSync(packDir, { recursive: true });
  sh(`pnpm --filter pacto-agents pack --pack-destination "${slash(packDir)}"`, ROOT);
  const tgz = readdirSync(packDir).find((f) => f.endsWith('.tgz'));
  if (!tgz) throw new Error('pnpm pack produced no tarball');
  const tarball = join(packDir, tgz);
  const prefix = join(dir, 'install');
  mkdirSync(prefix, { recursive: true });
  writeFileSync(join(prefix, 'package.json'), '{ "private": true }\n');
  sh(`npm install --no-audit --no-fund --omit=dev "${slash(tarball)}"`, prefix);
  const pkg = JSON.parse(
    readFileSync(join(prefix, 'node_modules', 'pacto-agents', 'package.json'), 'utf8'),
  ) as { bin: Record<string, string> };
  const bin = join(prefix, 'node_modules', 'pacto-agents', pkg.bin.pacto!);
  return { bin, command: `node "${slash(bin)}"`, tarball };
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runCli(cli: InstalledCli, args: string[], cwd: string, home: string): CliResult {
  const r = spawnSync(process.execPath, [cli.bin, ...args], {
    cwd,
    encoding: 'utf8',
    env: childEnv({ PACTO_HOME: home }),
    timeout: 60_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

// ---------------------------------------------------------------- server

export async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() =>
        typeof addr === 'object' && addr ? res(addr.port) : rej(new Error('no port')),
      );
    });
  });
}

export interface RunningServer {
  url: string;
  /** The libSQL file, when the test can read it. */
  dbFile: string | null;
  log: string[];
  stop(): Promise<void>;
}

/**
 * Start the server bundle on a libSQL file in `dir`. Pass `port` to restart a
 * stopped server where clients expect it: same port, same database file.
 */
export async function startBuiltServer(
  dir: string,
  opts: { port?: number } = {},
): Promise<RunningServer> {
  if (EXTERNAL_URL) {
    const res = await fetch(`${EXTERNAL_URL}/api/health`);
    if (!res.ok) throw new Error(`external server not healthy: ${res.status}`);
    return {
      url: EXTERNAL_URL,
      dbFile: process.env.PACTO_E2E_DB_FILE || null,
      log: [],
      stop: async () => {},
    };
  }
  const port = opts.port ?? (await freePort());
  const dbFile = join(dir, 'pacto-e2e.db');
  const log: string[] = [];
  const child = spawn(process.execPath, [SERVER_MAIN], {
    cwd: dir,
    env: childEnv({
      PORT: String(port),
      HOST: '127.0.0.1',
      DATABASE_URL: pathToFileURL(dbFile).href,
      PACTO_STATIC_DIR: WEB_OUT,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  collect(child, log);
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited:\n${log.join('\n')}`);
    try {
      return (await fetch(`${url}/api/health`)).ok;
    } catch {
      return false;
    }
  }, 30_000);
  return { url, dbFile, log, stop: () => stopChild(child) };
}

// ---------------------------------------------------------------- processes

function collect(child: ChildProcess, into: string[]): void {
  for (const stream of [child.stdout, child.stderr]) {
    let buf = '';
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      into.push(...lines);
    });
  }
}

export async function stopChild(child: ChildProcess): Promise<void> {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  await exited;
  clearTimeout(timer);
}

export async function stopAll(): Promise<void> {
  await Promise.all([...children].map(stopChild));
}

export interface RunningDaemon {
  lines: string[];
  stop(): Promise<void>;
}

/** `debounceMs: null` runs the daemon with its default debounce, as a user would. */
export function startDaemon(
  cli: InstalledCli,
  repo: string,
  home: string,
  opts: { debounceMs?: number | null } = {},
): RunningDaemon {
  const lines: string[] = [];
  const debounce = opts.debounceMs === undefined ? 100 : opts.debounceMs;
  const args = [cli.bin, 'daemon', ...(debounce === null ? [] : ['--debounce', String(debounce)])];
  const child = spawn(process.execPath, args, {
    cwd: repo,
    env: childEnv({ PACTO_HOME: home }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  collect(child, lines);
  return { lines, stop: () => stopChild(child) };
}

// ---------------------------------------------------------------- Claude Code and Codex

/** The AI tool a session simulates. */
export type AgentClient = 'claude-code' | 'codex';

interface HookEntry {
  matcher?: string;
  hooks: { type: string; command: string; timeout?: number }[];
}

/** Where each tool reads its hooks from in the repo. */
function hooksFile(repo: string, client: AgentClient): string {
  return client === 'codex'
    ? join(repo, '.codex', 'hooks.json')
    : join(repo, '.claude', 'settings.json');
}

/** The command `pacto init` registered for this event (and tool, if any). */
export function hookCommand(
  repo: string,
  event: string,
  toolName?: string,
  client: AgentClient = 'claude-code',
): string {
  const settings = JSON.parse(readFileSync(hooksFile(repo, client), 'utf8')) as {
    hooks: Record<string, HookEntry[]>;
  };
  const entries = settings.hooks[event] ?? [];
  const entry = entries.find(
    (e) => !e.matcher || !toolName || new RegExp(`^(?:${e.matcher})$`).test(toolName),
  );
  const cmd = entry?.hooks.find((h) => h.type === 'command' && /\bhook\b/.test(h.command));
  if (!cmd) throw new Error(`no Pacto hook for ${event}${toolName ? `/${toolName}` : ''}`);
  return cmd.command;
}

export interface HookRun {
  code: number | null;
  output: Record<string, unknown> | null;
  ms: number;
}

/**
 * Run a hook exactly like the tool does: the configured command, JSON on
 * stdin, in the session's directory. Claude Code also sets CLAUDE_PROJECT_DIR;
 * Codex sets nothing.
 */
export async function runHook(
  repo: string,
  home: string,
  payload: Record<string, unknown> & { hook_event_name: string; tool_name?: string },
  client: AgentClient = 'claude-code',
): Promise<HookRun> {
  const command = hookCommand(repo, payload.hook_event_name, payload.tool_name, client);
  const started = Date.now();
  const child = spawn(command, {
    cwd: repo,
    shell: true,
    env: childEnv(
      client === 'codex' ? { PACTO_HOME: home } : { PACTO_HOME: home, CLAUDE_PROJECT_DIR: repo },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
  child.stderr.resume();
  child.stdin.end(JSON.stringify(payload));
  const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
  const ms = Date.now() - started;
  const text = stdout.trim();
  return { code, output: text ? (JSON.parse(text) as Record<string, unknown>) : null, ms };
}

export function hookContext(run: HookRun): string {
  const h = run.output?.hookSpecificOutput as { additionalContext?: string } | undefined;
  return h?.additionalContext ?? '';
}

export function hookDecision(run: HookRun): { decision?: string; reason?: string } {
  const h = run.output?.hookSpecificOutput as
    { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
  return { decision: h?.permissionDecision, reason: h?.permissionDecisionReason };
}

/**
 * A Claude Code or Codex session: its id, hook payloads (in that tool's
 * shape) and an MCP client started from that tool's config.
 */
export class AgentSession {
  readonly sessionId: string;
  private mcp: Client | null = null;
  private turn = 0;

  constructor(
    readonly repo: string,
    readonly home: string,
    n: number,
    readonly client: AgentClient = 'claude-code',
  ) {
    this.sessionId = `0b5e55e0-e2e0-4c00-8000-${String(n).padStart(12, '0')}`;
  }

  private base(event: string): Record<string, unknown> & { hook_event_name: string } {
    if (this.client === 'codex') {
      // Codex 0.156's payload: no transcript file in exec mode, model and turn id.
      return {
        session_id: this.sessionId,
        transcript_path: null,
        cwd: this.repo,
        hook_event_name: event,
        model: 'gpt-5.5-codex',
        permission_mode: 'default',
        turn_id: `turn-${this.turn}`,
      };
    }
    return {
      session_id: this.sessionId,
      transcript_path: join(this.home, `${this.sessionId}.jsonl`),
      cwd: this.repo,
      permission_mode: 'default',
      hook_event_name: event,
    };
  }

  private run(payload: Record<string, unknown> & { hook_event_name: string; tool_name?: string }) {
    return runHook(this.repo, this.home, payload, this.client);
  }

  start() {
    return this.run({
      ...this.base('SessionStart'),
      source: 'startup',
      ...(this.client === 'codex' ? {} : { model: 'claude-opus-5-5' }),
    });
  }

  prompt(prompt: string) {
    this.turn++;
    return this.run({ ...this.base('UserPromptSubmit'), prompt });
  }

  /** Codex: apply_patch is checked before Codex applies it. */
  prePatch(patch: string) {
    return this.run({
      ...this.base('PreToolUse'),
      tool_name: 'apply_patch',
      tool_input: { command: patch },
      tool_use_id: `call_e2e_${Date.now()}`,
    });
  }

  /** Codex: PostToolUse after a patch applied. */
  postPatch(patch: string, files: string[]) {
    return this.run({
      ...this.base('PostToolUse'),
      tool_name: 'apply_patch',
      tool_input: { command: patch },
      tool_response: `Exit code: 0\nOutput:\nSuccess. Updated the following files:\n${files.map((f) => `M ${f}`).join('\n')}\n`,
      tool_use_id: `call_e2e_${Date.now()}`,
    });
  }

  preEdit(rel: string, oldString: string, newString: string) {
    return this.run({
      ...this.base('PreToolUse'),
      tool_name: 'Edit',
      tool_input: {
        file_path: join(this.repo, ...rel.split('/')),
        old_string: oldString,
        new_string: newString,
        replace_all: false,
      },
      tool_use_id: `toolu_e2e_${Date.now()}`,
    });
  }

  postEdit(rel: string, oldString: string, newString: string) {
    return this.run({
      ...this.base('PostToolUse'),
      tool_name: 'Edit',
      tool_input: {
        file_path: join(this.repo, ...rel.split('/')),
        old_string: oldString,
        new_string: newString,
        replace_all: false,
      },
      tool_response: { filePath: join(this.repo, ...rel.split('/')), success: true },
      tool_use_id: `toolu_e2e_${Date.now()}`,
    });
  }

  stopHook() {
    return this.run({
      ...this.base('Stop'),
      stop_hook_active: false,
      last_assistant_message: 'Listo.',
    });
  }

  /**
   * Call a Pacto MCP tool the way Claude Code does: PreToolUse runs first and
   * its `updatedInput` (which adds this session's id) is what reaches the tool.
   */
  async tool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }> {
    const pre = await this.run({
      ...this.base('PreToolUse'),
      tool_name: `mcp__pacto__${name}`,
      tool_input: args,
      tool_use_id: `toolu_e2e_${Date.now()}`,
    });
    const h = pre.output?.hookSpecificOutput as
      { updatedInput?: Record<string, unknown>; permissionDecision?: string } | undefined;
    // Codex applies a rewritten input only together with permissionDecision "allow".
    const updated =
      this.client === 'codex' && h?.permissionDecision !== 'allow' ? undefined : h?.updatedInput;
    const client = await this.mcpClient();
    const res = (await client.callTool({ name, arguments: updated ?? args })) as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
    return {
      text: res.content.map((c) => c.text ?? '').join('\n'),
      isError: res.isError === true,
    };
  }

  /** The pacto MCP server entry from this tool's config. */
  private mcpEntry(): { command: string; args?: string[]; env?: Record<string, string> } {
    if (this.client === 'codex') {
      const config = parseToml(readFileSync(join(this.repo, '.codex', 'config.toml'), 'utf8')) as {
        mcp_servers?: Record<
          string,
          { command: string; args?: string[]; env?: Record<string, string> }
        >;
      };
      const entry = config.mcp_servers?.pacto;
      if (!entry) throw new Error('.codex/config.toml has no pacto server');
      return entry;
    }
    const mcpJson = JSON.parse(readFileSync(join(this.repo, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args?: string[] }>;
    };
    const entry = mcpJson.mcpServers.pacto;
    if (!entry) throw new Error('.mcp.json has no pacto server');
    return entry;
  }

  private async mcpClient(): Promise<Client> {
    if (this.mcp) return this.mcp;
    const entry = this.mcpEntry();
    const env =
      this.client === 'codex'
        ? childEnv({ PACTO_HOME: this.home, ...entry.env })
        : childEnv({ PACTO_HOME: this.home, CLAUDE_PROJECT_DIR: this.repo });
    const transport = new StdioClientTransport({
      command: entry.command,
      args: entry.args ?? [],
      cwd: this.repo,
      env: env as Record<string, string>,
      stderr: 'ignore',
    });
    const client = new Client({ name: `${this.client}-e2e`, version: '0.0.0' });
    await client.connect(transport);
    this.mcp = client;
    return client;
  }

  async toolNames(): Promise<string[]> {
    const client = await this.mcpClient();
    return (await client.listTools()).tools.map((t) => t.name).sort();
  }

  /** This session's agent token (`pa_…`), as the CLI stored it. */
  agentToken(): string {
    const sessionsDir = join(this.home, 'sessions');
    const files = readdirSync(sessionsDir, { recursive: true }) as string[];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const rec = JSON.parse(readFileSync(join(sessionsDir, f), 'utf8')) as {
        sessionKey?: string;
        toolSessionId?: string | null;
        agentToken?: string;
      };
      if (
        (rec.toolSessionId === this.sessionId || rec.sessionKey?.includes(this.sessionId)) &&
        rec.agentToken
      ) {
        return rec.agentToken;
      }
    }
    throw new Error(`no stored agent session for ${this.sessionId}`);
  }

  /** API client with this session's agent token. */
  async agentApi(baseUrl: string): Promise<PactoClient> {
    return Promise.resolve(new PactoClient({ baseUrl, token: this.agentToken() }));
  }

  async close(): Promise<void> {
    await this.mcp?.close();
    this.mcp = null;
  }
}

// ---------------------------------------------------------------- git

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${r.stderr}`);
  return r.stdout;
}

export function gitIdentity(repo: string, name: string): void {
  git(repo, 'config', 'user.name', name);
  git(repo, 'config', 'user.email', `${name.toLowerCase()}@example.test`);
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'commit.gpgsign', 'false');
}

export function writeFile(repo: string, rel: string, content: string): void {
  const p = join(repo, ...rel.split('/'));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

export function readFile(repo: string, rel: string): string {
  return readFileSync(join(repo, ...rel.split('/')), 'utf8');
}

// ---------------------------------------------------------------- misc

export async function waitFor<T>(
  check: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs = 15_000,
  stepMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await check();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for condition${last ? `: ${String(last)}` : ''}`);
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export function memberCredential(home: string): { memberId: string; token: string } {
  const file = JSON.parse(readFileSync(join(home, 'credentials.json'), 'utf8')) as {
    members: Record<string, { memberId: string; token: string }>;
  };
  const cred = Object.values(file.members)[0];
  if (!cred) throw new Error(`no member credential in ${home}`);
  return cred;
}
