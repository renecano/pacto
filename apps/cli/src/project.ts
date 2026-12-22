import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { PactoClient } from '@pacto/protocol';
import { getMemberCredential, normalizeServer, pactoHome } from './store.js';

/** `.pacto/config.json`: safe to commit. Never holds a token. */
export const RepoConfig = z.object({
  server: z.url(),
  roomId: z.string().min(3),
  roomName: z.string().min(1),
});
export type RepoConfig = z.infer<typeof RepoConfig>;

export const CONFIG_DIR = '.pacto';
export const CONFIG_FILE = 'config.json';

export function configPath(repoRoot: string): string {
  return join(repoRoot, CONFIG_DIR, CONFIG_FILE);
}

/** Walk up from `start` to the nearest directory with `.pacto/config.json`. */
export function findRepoRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(configPath(dir))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readRepoConfig(repoRoot: string): RepoConfig | null {
  try {
    const parsed = RepoConfig.safeParse(JSON.parse(readFileSync(configPath(repoRoot), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface MemberAuth {
  token: string;
  /** Unknown when the token comes from `PACTO_TOKEN`. */
  memberId: string | null;
  memberName: string | null;
}

export interface ProjectContext {
  repoRoot: string;
  config: RepoConfig;
  /** Server origin: `PACTO_SERVER` overrides the repo config. */
  server: string;
  home: string;
  /** The human's credentials, or null if this machine never joined the room. */
  member: MemberAuth | null;
}

/**
 * Where the agent's project lives: `PACTO_PROJECT_DIR` (explicit), else
 * `CLAUDE_PROJECT_DIR` (set by Claude Code for hooks and MCP servers), else cwd.
 */
export function projectStartDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  for (const v of [env.PACTO_PROJECT_DIR, env.CLAUDE_PROJECT_DIR]) if (v && v.length > 0) return v;
  return cwd;
}

/** Resolve the Pacto project for a directory. Null when the repo is not joined to a room. */
export function loadProject(
  start: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectContext | null {
  const repoRoot = findRepoRoot(start);
  if (!repoRoot) return null;
  const config = readRepoConfig(repoRoot);
  if (!config) return null;
  const server = normalizeServer(env.PACTO_SERVER || config.server);
  const home = pactoHome(env);
  let member: MemberAuth | null = null;
  if (env.PACTO_TOKEN) {
    member = { token: env.PACTO_TOKEN, memberId: null, memberName: null };
  } else {
    const cred = getMemberCredential(home, server, config.roomId);
    if (cred) member = { token: cred.token, memberId: cred.memberId, memberName: cred.memberName };
  }
  return { repoRoot, config, server, home, member };
}

export function clientFor(server: string, token: string | null, timeoutMs: number): PactoClient {
  return new PactoClient({ baseUrl: server, token, timeoutMs });
}
