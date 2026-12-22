import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { AgentTool } from '@pacto/protocol';

/**
 * Local secrets and per-session state, kept OUT of the repository, in the
 * user's config directory:
 *
 *   <home>/credentials.json                 member tokens per (server, room)
 *   <home>/sessions/<roomId>/<key>.json      one file per agent session
 *   <home>/clients.json                      stable radar client id per working copy
 *
 * `<home>` is `PACTO_HOME`, else `%APPDATA%/pacto` on Windows, else
 * `$XDG_CONFIG_HOME/pacto` or `~/.config/pacto`. Files are written atomically
 * (temp file + rename) with mode 0600 on POSIX, and read-modify-write cycles
 * take a lock file so parallel hook processes never lose updates.
 */
export function pactoHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PACTO_HOME) return env.PACTO_HOME;
  if (process.platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'pacto');
  const xdg = env.XDG_CONFIG_HOME;
  return join(xdg && xdg.length > 0 ? xdg : join(homedir(), '.config'), 'pacto');
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Write a file atomically with owner-only permissions. */
export function writeSecureFile(file: string, content: string): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (err) {
    // Windows: rename over a file another process holds open can fail
    // transiently (EPERM/EBUSY). Retry briefly before giving up.
    let lastErr = err;
    for (let i = 0; i < 20; i++) {
      sleepSync(25);
      try {
        renameSync(tmp, file);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (lastErr) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
      throw lastErr;
    }
  }
  if (process.platform !== 'win32') chmodSync(file, 0o600);
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 3_000;

/**
 * Run `fn` holding an exclusive lock file next to `file`. Locks older than
 * a few seconds are considered abandoned (a crashed hook) and broken.
 */
export function withFileLock<T>(file: string, fn: () => T): T {
  ensureDir(dirname(file));
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue; // lock vanished between open and stat: retry
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for lock ${lock}`, { cause: err });
      }
      sleepSync(10 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      // removed as stale by someone else
    }
  }
}

/**
 * Async variant of {@link withFileLock}, for critical sections that talk to
 * the server (registering an agent once per session across processes).
 */
export async function withFileLockAsync<T>(
  file: string,
  fn: () => Promise<T>,
  waitMs = LOCK_WAIT_MS,
): Promise<T> {
  ensureDir(dirname(file));
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for lock ${lock}`, { cause: err });
      }
      await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 25)));
    }
  }
  try {
    return await fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      // removed as stale by someone else
    }
  }
}

function readJson(file: string): unknown {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Server origins are compared without trailing slashes. */
export function normalizeServer(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// Member credentials
// ---------------------------------------------------------------------------

export const MemberCredential = z.object({
  server: z.string(),
  roomId: z.string(),
  roomName: z.string(),
  memberId: z.string(),
  memberName: z.string(),
  token: z.string(),
  savedAt: z.number(),
});
export type MemberCredential = z.infer<typeof MemberCredential>;

const CredentialsFile = z.object({
  version: z.literal(1),
  members: z.record(z.string(), MemberCredential),
});
type CredentialsFile = z.infer<typeof CredentialsFile>;

function credentialsPath(home: string): string {
  return join(home, 'credentials.json');
}

function credKey(server: string, roomId: string): string {
  return `${normalizeServer(server)}|${roomId}`;
}

function readCredentials(home: string): CredentialsFile {
  const parsed = CredentialsFile.safeParse(readJson(credentialsPath(home)));
  return parsed.success ? parsed.data : { version: 1, members: {} };
}

export function getMemberCredential(
  home: string,
  server: string,
  roomId: string,
): MemberCredential | null {
  return readCredentials(home).members[credKey(server, roomId)] ?? null;
}

export function saveMemberCredential(home: string, cred: MemberCredential): void {
  const file = credentialsPath(home);
  withFileLock(file, () => {
    const data = readCredentials(home);
    data.members[credKey(cred.server, cred.roomId)] = {
      ...cred,
      server: normalizeServer(cred.server),
    };
    writeSecureFile(file, `${JSON.stringify(data, null, 2)}\n`);
  });
}

// ---------------------------------------------------------------------------
// Agent sessions
// ---------------------------------------------------------------------------

export const SessionRecord = z.object({
  /** The tool's session id (Claude Code `session_id`) or a fallback key for MCP-only clients. */
  sessionKey: z.string(),
  server: z.string(),
  roomId: z.string(),
  agentId: z.string(),
  /** The human member the agent acts for. */
  memberId: z.string(),
  agentToken: z.string(),
  label: z.string(),
  tool: AgentTool,
  createdAt: z.number(),
  /** Last message seq already shown to the agent (inbox cursor). */
  inboxCursor: z.number().int().nonnegative().default(0),
  /** Last event seq already scanned for alerts and notifications. */
  eventCursor: z.number().int().nonnegative().default(0),
  /** Repo paths edited during the current turn (PostToolUse → Stop). */
  turnFiles: z.array(z.string()).default([]),
  /** Titles of tasks seen recently, to summarize progress without a round trip. */
  taskTitles: z.record(z.string(), z.string()).default({}),
  /** When the last "server unreachable" warning was shown (rate limit). */
  lastWarningAt: z.number().default(0),
  /** When this session last edited a file (PostToolUse), for radar attribution. */
  lastEditAt: z.number().default(0),
  /** Radar client id of the working copy that edit happened in. */
  lastEditClientId: z.string().nullable().default(null),
});
export type SessionRecord = z.infer<typeof SessionRecord>;

/** File name for a session: hashed so any session id is a safe file name. */
export function sessionFile(home: string, roomId: string, sessionKey: string): string {
  const h = createHash('sha256').update(sessionKey).digest('hex').slice(0, 32);
  return join(home, 'sessions', roomId.replace(/[^A-Za-z0-9_-]/g, '_'), `${h}.json`);
}

export function loadSession(
  home: string,
  roomId: string,
  sessionKey: string,
): SessionRecord | null {
  const parsed = SessionRecord.safeParse(readJson(sessionFile(home, roomId, sessionKey)));
  if (!parsed.success || parsed.data.sessionKey !== sessionKey) return null;
  return parsed.data;
}

export function saveSession(home: string, record: SessionRecord): void {
  writeSecureFile(
    sessionFile(home, record.roomId, record.sessionKey),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

/** Every readable session record of a room (unparseable files are skipped). */
export function listSessions(home: string, roomId: string): SessionRecord[] {
  const dir = join(home, 'sessions', roomId.replace(/[^A-Za-z0-9_-]/g, '_'));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: SessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const parsed = SessionRecord.safeParse(readJson(join(dir, name)));
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/** Sessions older than this are not used to attribute a working copy. */
export const ATTRIBUTION_WINDOW_MS = 12 * 60 * 60 * 1000;

/**
 * The agent that most recently edited a file in this working copy, according
 * to the local session records written by the PostToolUse hook. Null when no
 * agent of this member edited here recently (a human editing by hand).
 */
export function attributedAgentId(
  home: string,
  q: {
    roomId: string;
    server: string;
    memberId: string;
    clientId: string;
    exclude?: ReadonlySet<string>;
    now?: number;
  },
): string | null {
  const now = q.now ?? Date.now();
  const server = normalizeServer(q.server);
  let best: SessionRecord | null = null;
  for (const s of listSessions(home, q.roomId)) {
    if (s.lastEditClientId !== q.clientId || s.memberId !== q.memberId) continue;
    if (normalizeServer(s.server) !== server || q.exclude?.has(s.agentId)) continue;
    if (now - s.lastEditAt > ATTRIBUTION_WINDOW_MS) continue;
    if (!best || s.lastEditAt > best.lastEditAt) best = s;
  }
  return best?.agentId ?? null;
}

/**
 * Atomically read-modify-write a session record. Returns the updated record,
 * or null when the session does not exist.
 */
export function updateSession(
  home: string,
  roomId: string,
  sessionKey: string,
  fn: (s: SessionRecord) => SessionRecord,
): SessionRecord | null {
  const file = sessionFile(home, roomId, sessionKey);
  return withFileLock(file, () => {
    const current = loadSession(home, roomId, sessionKey);
    if (!current) return null;
    const next = fn(current);
    saveSession(home, next);
    return next;
  });
}

// ---------------------------------------------------------------------------
// Radar client ids (one per working copy)
// ---------------------------------------------------------------------------

const ClientsFile = z.record(z.string(), z.string());

/** Stable id of the radar daemon for a working copy, created on first use. */
export function radarClientId(home: string, repoRoot: string): string {
  const file = join(home, 'clients.json');
  const key = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot;
  return withFileLock(file, () => {
    const parsed = ClientsFile.safeParse(readJson(file));
    const data = parsed.success ? parsed.data : {};
    const existing = data[key];
    if (existing) return existing;
    const id = `wc_${randomBytes(12).toString('hex')}`;
    data[key] = id;
    writeSecureFile(file, `${JSON.stringify(data, null, 2)}\n`);
    return id;
  });
}
