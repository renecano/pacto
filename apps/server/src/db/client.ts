import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type Client } from '@libsql/client';
import { drizzle, type LibSQLDatabase } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import * as schema from './schema.js';

export type Db = LibSQLDatabase<typeof schema>;
export type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | DbTx;

export interface DatabaseOptions {
  /** `file:./pacto.db` locally, `libsql://<db>.turso.io` in production. */
  url: string;
  authToken?: string;
  migrationsFolder?: string;
}

export interface Database {
  db: Db;
  client: Client;
  close(): void;
}

function findMigrations(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/db -> ../../drizzle (dev), dist -> ./drizzle (bundle)
  const candidates = [
    join(here, '..', '..', 'drizzle'),
    join(here, 'drizzle'),
    join(here, '..', 'drizzle'),
  ];
  const found = candidates.find((c) => existsSync(join(c, 'meta', '_journal.json')));
  if (!found) throw new Error(`migrations folder not found (looked in ${candidates.join(', ')})`);
  return found;
}

/** Open the database and bring its schema up to date. */
export async function openDatabase(options: DatabaseOptions): Promise<Database> {
  const client = createClient({ url: options.url, authToken: options.authToken });
  if (options.url.startsWith('file:')) {
    // Local file: WAL for concurrent readers, and wait instead of failing on a busy lock.
    await client.execute('PRAGMA journal_mode = WAL');
    await client.execute('PRAGMA busy_timeout = 5000');
  }
  await client.execute('PRAGMA foreign_keys = ON');
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: options.migrationsFolder ?? findMigrations() });
  return { db, client, close: () => client.close() };
}
