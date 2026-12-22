import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PactoClient } from '@pacto/protocol';
import {
  startServer,
  type PactoServer,
  type PactoServerOptions,
} from '@pacto/server/src/server.js';
import type { Extractor } from '@pacto/radar';
import { createExtractor } from '@pacto/radar';
import type { HookDeps } from '../src/hooks/common.js';
import { saveMemberCredential } from '../src/store.js';

export const FIXTURES = join(import.meta.dirname, 'fixtures', 'hooks');

export interface TestServer extends PactoServer {
  dir: string;
  client(token?: string | null): PactoClient;
  stop(): Promise<void>;
}

/** A real Pacto server on a temp libSQL file. */
export async function startTestServer(
  opts: Partial<PactoServerOptions> & { dir?: string } = {},
): Promise<TestServer> {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'pacto-cli-srv-'));
  const server = await startServer({
    databaseUrl: pathToFileURL(join(dir, 'test.db')).href,
    validateResponses: true,
    sweepMs: 0,
    publicRateLimit: 1000,
    staticDir: null,
    ...opts,
  });
  return {
    ...server,
    dir,
    client: (token) => new PactoClient({ baseUrl: server.url, token: token ?? null }),
    async stop() {
      await server.close();
    },
  };
}

export function rmrf(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows may hold files briefly; the OS cleans the temp dir.
  }
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function gitInit(dir: string): void {
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 'test@pacto.dev');
  run('config', 'user.name', 'Pacto Test');
  run('config', 'core.autocrlf', 'false');
  run('config', 'commit.gpgsign', 'false');
}

export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
}

export function write(dir: string, rel: string, content: string): string {
  const p = join(dir, ...rel.split('/'));
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content);
  return p;
}

/**
 * A room with two humans: Ana (owner, whose machine runs the CLI under test)
 * and Beto (a teammate with his own Codex agent "Back").
 */
export interface Team {
  roomId: string;
  inviteCode: string;
  anaId: string;
  betoId: string;
  ana: PactoClient;
  beto: PactoClient;
  betoAgent: PactoClient;
  betoAgentId: string;
  tokens: { ana: string; beto: string; betoAgent: string };
  /** Ana's repo checkout with `.pacto/config.json`. */
  repo: string;
  /** Ana's PACTO_HOME (credentials and sessions). */
  home: string;
  env: NodeJS.ProcessEnv;
}

export async function setupTeam(s: TestServer, opts: { git?: boolean } = {}): Promise<Team> {
  const anon = s.client();
  const created = await anon.call('createRoom', {
    body: { name: 'Hackatón', repo: 'github.com/acme/app', ownerName: 'Ana' },
  });
  const joined = await anon.call('joinRoom', {
    body: { inviteCode: created.inviteCode, name: 'Beto' },
  });
  const beto = s.client(joined.memberToken);
  const b = await beto.call('registerAgent', { body: { label: 'Back', tool: 'codex' } });

  const repo = tempDir('pacto-cli-repo-');
  if (opts.git) gitInit(repo);
  write(
    repo,
    '.pacto/config.json',
    `${JSON.stringify({ server: s.url, roomId: created.room.id, roomName: created.room.name }, null, 2)}\n`,
  );
  const home = tempDir('pacto-cli-home-');
  saveMemberCredential(home, {
    server: s.url,
    roomId: created.room.id,
    roomName: created.room.name,
    memberId: created.member.id,
    memberName: created.member.name,
    token: created.memberToken,
    savedAt: Date.now(),
  });
  const env: NodeJS.ProcessEnv = {
    PACTO_HOME: home,
    CLAUDE_PROJECT_DIR: repo,
    PATH: process.env.PATH,
    Path: process.env.Path,
    SystemRoot: process.env.SystemRoot,
  };
  return {
    roomId: created.room.id,
    inviteCode: created.inviteCode,
    anaId: created.member.id,
    betoId: joined.member.id,
    ana: s.client(created.memberToken),
    beto,
    betoAgent: s.client(b.agentToken),
    betoAgentId: b.agent.id,
    tokens: { ana: created.memberToken, beto: joined.memberToken, betoAgent: b.agentToken },
    repo,
    home,
    env,
  };
}

let sharedExtractor: Promise<Extractor> | null = null;

export function hookDeps(env: NodeJS.ProcessEnv, overrides: Partial<HookDeps> = {}): HookDeps {
  return {
    env,
    cwd: (env.CLAUDE_PROJECT_DIR as string | undefined) ?? process.cwd(),
    timeoutMs: 2_500,
    extractor: () => (sharedExtractor ??= createExtractor()),
    ...overrides,
  };
}

/**
 * Load a hook payload fixture (recorded from Claude Code) and fill in the
 * placeholders: `${REPO}` (native path), `${REPO_WIN}` (backslashes, as
 * Claude Code sends on Windows), `${SESSION}`.
 */
export function fixture(name: string, vars: { repo: string; session: string }): string {
  const raw = readFileSync(join(FIXTURES, name), 'utf8');
  const esc = (s: string) => JSON.stringify(s).slice(1, -1);
  return raw
    .replaceAll('${REPO_WIN}', esc(vars.repo.replace(/\//g, '\\')))
    .replaceAll('${REPO}', esc(vars.repo))
    .replaceAll('${SESSION}', esc(vars.session));
}

export interface RecordedRequest {
  method: string;
  url: string;
  body: string;
  authorization: string | null;
}

/**
 * Record every HTTP request made through global fetch (PactoClient binds it
 * at construction), to assert what leaves the machine.
 */
export function recordFetch(): { requests: RecordedRequest[]; restore: () => void } {
  const original = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      method: init?.method ?? 'GET',
      url: String(input),
      body: typeof init?.body === 'string' ? init.body : '',
      authorization: headers.get('authorization'),
    });
    return original(input, init);
  }) as typeof fetch;
  return { requests, restore: () => (globalThis.fetch = original) };
}

export async function waitFor<T>(
  check: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs = 10_000,
  stepMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
