import { cache, db } from './db';

export interface User {
  id: string;
  name: string;
  email: string;
}

export async function getUser(id: string): Promise<User> {
  const row = await db.users.find(id);
  const user = { id: row.id, name: row.name, email: row.email };
  return user;
}

export async function listUsers(): Promise<User[]> {
  const rows = await db.users.all();
  return rows.map((r) => ({ id: r.id, name: r.name, email: r.email }));
}

export function displayName(user: User): string {
  return user.name.trim();
}

export function isCached(id: string): boolean {
  return cache.has(id);
}
