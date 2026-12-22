import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ATTRIBUTION_WINDOW_MS,
  attributedAgentId,
  getMemberCredential,
  loadSession,
  pactoHome,
  radarClientId,
  saveMemberCredential,
  saveSession,
  updateSession,
  withFileLockAsync,
  type SessionRecord,
} from '../src/store.js';
import { rmrf, tempDir } from './helpers.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(rmrf));
function home(): string {
  const d = tempDir('pacto-store-');
  dirs.push(d);
  return d;
}

const session = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionKey: 'sess-1',
  server: 'http://x',
  roomId: 'room_1',
  agentId: 'agt_1',
  memberId: 'mem_1',
  agentToken: 'pa_secret',
  label: 'Front',
  tool: 'claude-code',
  createdAt: 1,
  inboxCursor: 0,
  eventCursor: 0,
  turnFiles: [],
  taskTitles: {},
  lastWarningAt: 0,
  lastEditAt: 0,
  lastEditClientId: null,
  ...over,
});

describe('pactoHome', () => {
  it('honors PACTO_HOME, then the OS convention', () => {
    expect(pactoHome({ PACTO_HOME: '/custom' })).toBe('/custom');
    if (process.platform === 'win32') {
      expect(pactoHome({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' })).toBe(
        join('C:\\Users\\a\\AppData\\Roaming', 'pacto'),
      );
    } else {
      expect(pactoHome({ XDG_CONFIG_HOME: '/xdg' })).toBe('/xdg/pacto');
    }
  });
});

describe('credentials', () => {
  it('stores member tokens per (server, room) with owner-only permissions', () => {
    const h = home();
    const cred = {
      server: 'http://a/',
      roomId: 'room_1',
      roomName: 'R',
      memberId: 'mem_1',
      memberName: 'Ana',
      token: 'pm_x',
      savedAt: 1,
    };
    saveMemberCredential(h, cred);
    saveMemberCredential(h, { ...cred, server: 'http://b', token: 'pm_y' });
    expect(getMemberCredential(h, 'http://a', 'room_1')?.token).toBe('pm_x');
    expect(getMemberCredential(h, 'http://b/', 'room_1')?.token).toBe('pm_y');
    expect(getMemberCredential(h, 'http://a', 'room_2')).toBeNull();
    if (process.platform !== 'win32') {
      expect(statSync(join(h, 'credentials.json')).mode & 0o777).toBe(0o600);
    }
    // No temp or lock files left behind.
    expect(readdirSync(h).sort()).toEqual(['credentials.json']);
  });
});

describe('sessions', () => {
  it('round-trips and updates atomically', () => {
    const h = home();
    saveSession(h, session());
    expect(loadSession(h, 'room_1', 'sess-1')?.agentId).toBe('agt_1');
    expect(loadSession(h, 'room_1', 'other')).toBeNull();
    const next = updateSession(h, 'room_1', 'sess-1', (s) => ({ ...s, inboxCursor: 7 }));
    expect(next?.inboxCursor).toBe(7);
    expect(updateSession(h, 'room_1', 'missing', (s) => s)).toBeNull();
  });

  it('session ids with any characters map to safe file names', () => {
    const h = home();
    saveSession(h, session({ sessionKey: '../../etc/passwd:*?' }));
    expect(loadSession(h, 'room_1', '../../etc/passwd:*?')?.agentId).toBe('agt_1');
    const files = readdirSync(join(h, 'sessions', 'room_1'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{32}\.json$/);
  });

  it('concurrent updates never lose writes (lock file)', async () => {
    const h = home();
    saveSession(h, session());
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        withFileLockAsync(join(h, 'x'), async () => {
          updateSession(h, 'room_1', 'sess-1', (s) => ({
            ...s,
            turnFiles: [...s.turnFiles, `f${i}`],
          }));
          await new Promise((r) => setTimeout(r, 1));
        }),
      ),
    );
    expect(loadSession(h, 'room_1', 'sess-1')?.turnFiles).toHaveLength(20);
  });
});

describe('radarClientId', () => {
  it('is stable per working copy and distinct across copies', () => {
    const h = home();
    const a = radarClientId(h, '/repos/app');
    expect(radarClientId(h, '/repos/app')).toBe(a);
    expect(radarClientId(h, '/repos/app-2')).not.toBe(a);
    expect(a).toMatch(/^wc_[0-9a-f]{24}$/);
    expect(JSON.parse(readFileSync(join(h, 'clients.json'), 'utf8'))).toBeTypeOf('object');
  });
});

describe('attributedAgentId', () => {
  it('picks the session that edited this working copy last, for this member only', () => {
    const h = home();
    const now = 10 * ATTRIBUTION_WINDOW_MS;
    const q = { roomId: 'room_1', server: 'http://x/', memberId: 'mem_1', clientId: 'wc_a', now };
    expect(attributedAgentId(h, q)).toBeNull();

    saveSession(
      h,
      session({
        sessionKey: 's1',
        agentId: 'agt_1',
        lastEditAt: now - 5_000,
        lastEditClientId: 'wc_a',
      }),
    );
    saveSession(
      h,
      session({
        sessionKey: 's2',
        agentId: 'agt_2',
        lastEditAt: now - 1_000,
        lastEditClientId: 'wc_a',
      }),
    );
    // Newer, but in another working copy, of another member, or too old to count.
    saveSession(
      h,
      session({ sessionKey: 's3', agentId: 'agt_3', lastEditAt: now, lastEditClientId: 'wc_b' }),
    );
    saveSession(
      h,
      session({
        sessionKey: 's4',
        agentId: 'agt_4',
        memberId: 'mem_2',
        lastEditAt: now,
        lastEditClientId: 'wc_a',
      }),
    );
    saveSession(
      h,
      session({
        sessionKey: 's5',
        agentId: 'agt_5',
        server: 'http://other',
        lastEditAt: now,
        lastEditClientId: 'wc_a',
      }),
    );
    expect(attributedAgentId(h, q)).toBe('agt_2');
    expect(attributedAgentId(h, { ...q, exclude: new Set(['agt_2']) })).toBe('agt_1');
    expect(attributedAgentId(h, { ...q, now: now + ATTRIBUTION_WINDOW_MS })).toBeNull();
  });
});
