import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createAdaptorServer } from '@hono/node-server';
import { Core, EventBus, type Clock } from './core.js';
import { openDatabase } from './db/client.js';
import { createApp, type Handlers } from './http/app.js';
import { coreHandlers } from './http/handlers.js';
import { staticApp } from './http/static.js';
import { sweep } from './services/presence.js';
import { Hub, type RadarHandler } from './ws/hub.js';

/** A feature module adds route handlers and, optionally, radar processing. */
export type ServerModule = (core: Core) => { handlers?: Handlers; onRadarReport?: RadarHandler };

export interface PactoServerOptions {
  databaseUrl: string;
  databaseAuthToken?: string;
  port?: number;
  host?: string;
  /** Directory with the dashboard's static export; null to serve the API only. */
  staticDir?: string | null;
  validateResponses?: boolean;
  publicRateLimit?: number;
  /** Presence/claim sweep interval; 0 disables the timer (tests call `sweep`). */
  sweepMs?: number;
  wsIdleTimeoutMs?: number;
  clock?: Clock;
  modules?: ServerModule[];
  version?: string;
}

export interface PactoServer {
  url: string;
  port: number;
  core: Core;
  hub: Hub;
  http: Server;
  close(): Promise<void>;
}

export async function startServer(options: PactoServerOptions): Promise<PactoServer> {
  const database = await openDatabase({
    url: options.databaseUrl,
    authToken: options.databaseAuthToken,
  });
  const core = new Core(database.db, new EventBus(), options.clock ?? Date.now);
  const version = options.version ?? '0.1.0';

  const handlers: Handlers = { ...coreHandlers(core, version) };
  let onRadarReport: RadarHandler | undefined;
  for (const mod of options.modules ?? []) {
    const m = mod(core);
    Object.assign(handlers, m.handlers ?? {});
    if (m.onRadarReport) onRadarReport = m.onRadarReport;
  }

  const app = createApp({
    core,
    handlers,
    version,
    validateResponses: options.validateResponses,
    publicRateLimit: options.publicRateLimit,
    fallback: options.staticDir ? staticApp(options.staticDir) : undefined,
  });
  const http = createAdaptorServer({ fetch: app.fetch }) as Server;
  const hub = new Hub({ core, onRadarReport, idleTimeoutMs: options.wsIdleTimeoutMs });
  hub.attach(http);

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolve());
  });
  const port = (http.address() as AddressInfo).port;

  let sweeping = false;
  const timer =
    options.sweepMs === 0
      ? null
      : setInterval(() => {
          if (sweeping) return;
          sweeping = true;
          sweep(core)
            .catch((err: unknown) => console.error('[pacto] sweep failed', err))
            .finally(() => (sweeping = false));
        }, options.sweepMs ?? 30_000);
  timer?.unref();

  return {
    url: `http://${options.host && options.host !== '0.0.0.0' ? options.host : '127.0.0.1'}:${port}`,
    port,
    core,
    hub,
    http,
    async close() {
      if (timer) clearInterval(timer);
      await hub.close();
      await new Promise<void>((resolve) => {
        http.closeAllConnections?.();
        http.close(() => resolve());
      });
      database.close();
    },
  };
}
