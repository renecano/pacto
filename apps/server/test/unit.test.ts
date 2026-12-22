import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { staticApp } from '../src/http/static.js';
import { RateLimiter } from '../src/http/rate-limit.js';
import { hashToken, newId, newInviteCode, newToken, normalizeInviteCode } from '../src/ids.js';
import { statusFor } from '../src/services/presence.js';
import { Id } from '@pacto/protocol';

describe('ids and tokens', () => {
  it('produces protocol-valid, unique ids', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newId('task')));
    expect(ids.size).toBe(2000);
    for (const id of ids) expect(Id.safeParse(id).success).toBe(true);
  });
  it('makes 256-bit tokens with a kind prefix and hashes them', () => {
    const t = newToken('agent');
    expect(t.startsWith('pa_')).toBe(true);
    expect(Buffer.from(t.slice(3), 'base64url')).toHaveLength(32);
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(t)).toBe(hashToken(t));
  });
  it('normalizes invite codes', () => {
    const c = newInviteCode();
    expect(c).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    expect(normalizeInviteCode(c.toLowerCase().replace(/-/g, ''))).toBe(c);
    expect(normalizeInviteCode(` ${c.replace(/-/g, ' ')} `)).toBe(c);
  });
});

describe('RateLimiter', () => {
  it('allows `limit` hits per window and resets', () => {
    let now = 0;
    const rl = new RateLimiter(2, 1000, () => now);
    expect([rl.allow('a'), rl.allow('a'), rl.allow('a'), rl.allow('b')]).toEqual([
      true,
      true,
      false,
      true,
    ]);
    now = 1000;
    expect(rl.allow('a')).toBe(true);
  });
});

describe('presence status', () => {
  it('maps silence to active, idle and offline', () => {
    expect(statusFor(0, 4 * 60_000)).toBe('active');
    expect(statusFor(0, 5 * 60_000)).toBe('idle');
    expect(statusFor(0, 30 * 60_000)).toBe('offline');
  });
});

describe('config', () => {
  it('has safe local defaults', () => {
    const c = loadConfig({ PACTO_STATIC_DIR: 'none' });
    expect(c).toMatchObject({
      port: 8787,
      host: '127.0.0.1',
      databaseUrl: 'file:./pacto.db',
      staticDir: null,
      production: false,
    });
  });
  it('binds all interfaces in production and requires a Turso token', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'libsql://x.turso.io' }),
    ).toThrow(/AUTH_TOKEN/);
    const c = loadConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'libsql://x.turso.io',
      DATABASE_AUTH_TOKEN: 't',
      PORT: '8080',
    });
    expect(c).toMatchObject({ host: '0.0.0.0', port: 8080 });
  });
  it('can refuse a local database file where disks are ephemeral', () => {
    const fly = { NODE_ENV: 'production', PACTO_REQUIRE_REMOTE_DB: '1', PACTO_STATIC_DIR: 'none' };
    expect(() => loadConfig(fly)).toThrow(/REMOTE_DB/);
    expect(() => loadConfig({ ...fly, DATABASE_URL: 'file:/data/pacto.db' })).toThrow(/REMOTE_DB/);
    expect(
      loadConfig({ ...fly, DATABASE_URL: 'libsql://x.turso.io', DATABASE_AUTH_TOKEN: 't' })
        .databaseUrl,
    ).toBe('libsql://x.turso.io');
  });
  it('rejects invalid ports', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
  });
});

describe('static dashboard', () => {
  const root = mkdtempSync(join(tmpdir(), 'pacto-static-'));
  mkdirSync(join(root, '_next', 'static'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<h1>home</h1>');
  writeFileSync(join(root, 'room.html'), '<h1>room</h1>');
  writeFileSync(join(root, '_next', 'static', 'a.js'), 'x');
  writeFileSync(join(tmpdir(), 'pacto-secret.txt'), 'secret');
  const app = staticApp(root);

  it('serves files, .html routes and falls back to index.html', async () => {
    expect(await (await app.request('/')).text()).toBe('<h1>home</h1>');
    expect(await (await app.request('/room')).text()).toBe('<h1>room</h1>');
    expect(await (await app.request('/deep/link')).text()).toBe('<h1>home</h1>');
    const js = await app.request('/_next/static/a.js');
    expect(js.headers.get('cache-control')).toContain('immutable');
    expect(js.headers.get('content-type')).toContain('javascript');
  });

  it('never serves files outside its root', async () => {
    for (const p of [
      '/../pacto-secret.txt',
      '/%2e%2e/pacto-secret.txt',
      '/..%2fpacto-secret.txt',
    ]) {
      const res = await app.request(p);
      expect(await res.text()).not.toBe('secret');
    }
    expect((await app.request('/missing.js')).status).toBe(404);
  });
});
