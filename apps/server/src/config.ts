import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  databaseAuthToken: string | undefined;
  staticDir: string | null;
  production: boolean;
}

function findStaticDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'public'), // bundled: dist/public
    resolve(here, '..', '..', 'web', 'out'), // dev: apps/server/src -> apps/web/out
    resolve(here, '..', '..', '..', 'web', 'out'),
  ];
  return candidates.find((c) => existsSync(join(c, 'index.html'))) ?? null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`invalid PORT ${env.PORT}`);
  const databaseUrl = env.DATABASE_URL ?? 'file:./pacto.db';
  if (production && databaseUrl.startsWith('libsql://') && !env.DATABASE_AUTH_TOKEN) {
    throw new Error('DATABASE_AUTH_TOKEN is required for a remote libSQL/Turso database');
  }
  // Hosts with ephemeral disks (Fly.io) set this so a missing secret fails the
  // deploy instead of silently keeping the room in a file that a redeploy wipes.
  if (env.PACTO_REQUIRE_REMOTE_DB === '1' && !/^(libsql|https?|wss?):\/\//.test(databaseUrl)) {
    throw new Error(
      'PACTO_REQUIRE_REMOTE_DB=1: DATABASE_URL must be a remote libSQL/Turso URL (libsql://…), not a local file',
    );
  }
  const staticDir =
    env.PACTO_STATIC_DIR === 'none' ? null : (env.PACTO_STATIC_DIR ?? findStaticDir());
  return {
    port,
    host: env.HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    databaseUrl,
    databaseAuthToken: env.DATABASE_AUTH_TOKEN || undefined,
    staticDir,
    production,
  };
}
