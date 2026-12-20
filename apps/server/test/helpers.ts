import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import {
  PactoApiError,
  PactoClient,
  ServerFrame,
  type ClientFrame,
  type PactoEvent,
  type ServerFrame as Frame,
} from '@pacto/protocol';
import { startServer, type PactoServer, type PactoServerOptions } from '../src/server.js';

export interface TestServer extends PactoServer {
  dir: string;
  now: { value: number };
  client(token?: string | null): PactoClient;
  stop(): Promise<void>;
}

export async function startTestServer(opts: Partial<PactoServerOptions> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'pacto-test-'));
  const now = { value: Date.UTC(2026, 11, 20, 12, 0, 0) };
  const server = await startServer({
    databaseUrl: pathToFileURL(join(dir, 'test.db')).href,
    validateResponses: true,
    sweepMs: 0,
    publicRateLimit: 1000,
    staticDir: null,
    clock: () => now.value,
    ...opts,
  });
  return {
    ...server,
    dir,
    now,
    client: (token) => new PactoClient({ baseUrl: server.url, token: token ?? null }),
    async stop() {
      await server.close();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows may hold the file briefly after close; the OS cleans tmp.
      }
    },
  };
}

export interface Team {
  roomId: string;
  inviteCode: string;
  ana: PactoClient;
  beto: PactoClient;
  anaId: string;
  betoId: string;
  anaAgent: PactoClient;
  betoAgent: PactoClient;
  anaAgentId: string;
  betoAgentId: string;
  tokens: { ana: string; beto: string; anaAgent: string; betoAgent: string };
}

/** Ana (owner) and Beto, each with one Claude Code agent. */
export async function setupTeam(s: TestServer): Promise<Team> {
  const anon = s.client();
  const created = await anon.call('createRoom', {
    body: { name: 'Hackatón', repo: 'github.com/acme/app', ownerName: 'Ana' },
  });
  const joined = await anon.call('joinRoom', {
    body: { inviteCode: created.inviteCode, name: 'Beto' },
  });
  const ana = s.client(created.memberToken);
  const beto = s.client(joined.memberToken);
  const a = await ana.call('registerAgent', {
    body: { label: 'Front', tool: 'claude-code', sessionId: 's-ana' },
  });
  const b = await beto.call('registerAgent', { body: { label: 'Back', tool: 'codex' } });
  return {
    roomId: created.room.id,
    inviteCode: created.inviteCode,
    ana,
    beto,
    anaId: created.member.id,
    betoId: joined.member.id,
    anaAgent: s.client(a.agentToken),
    betoAgent: s.client(b.agentToken),
    anaAgentId: a.agent.id,
    betoAgentId: b.agent.id,
    tokens: {
      ana: created.memberToken,
      beto: joined.memberToken,
      anaAgent: a.agentToken,
      betoAgent: b.agentToken,
    },
  };
}

/** Await a rejected call and return the PactoApiError. */
export async function apiError(p: Promise<unknown>): Promise<PactoApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof PactoApiError) return e;
    throw e;
  }
  throw new Error('expected the call to fail');
}

export class WsClient {
  readonly frames: Frame[] = [];
  readonly events: PactoEvent[] = [];
  closeCode: number | null = null;
  private waiters: (() => void)[] = [];

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => {
      const frame = ServerFrame.parse(JSON.parse(d.toString()));
      this.frames.push(frame);
      if (frame.type === 'event') this.events.push(frame.event);
      this.notify();
    });
    ws.on('close', (code) => {
      this.closeCode = code;
      this.notify();
    });
  }

  static async connect(url: string): Promise<WsClient> {
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws`);
    const c = new WsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return c;
  }

  send(frame: ClientFrame | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  private notify() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async waitFor<T>(check: () => T | undefined | null | false, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = check();
      if (v) return v;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out waiting for websocket condition');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.ws.close();
  }
}
