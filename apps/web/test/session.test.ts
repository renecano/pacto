import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_STORAGE_KEY,
  clearSession,
  consumeFragment,
  defaultServerUrl,
  isValidToken,
  loadSession,
  maskToken,
  normalizeServerUrl,
  parseFragment,
  saveSession,
  tokenKind,
  wsUrlFor,
  type StorageLike,
} from '../src/lib/session';

const MEMBER_TOKEN = 'pm_' + 'A'.repeat(43);
const AGENT_TOKEN = 'pa_' + 'b-_9'.repeat(10);

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe('tokens', () => {
  it('recognizes member and agent tokens', () => {
    expect(tokenKind(MEMBER_TOKEN)).toBe('member');
    expect(tokenKind(AGENT_TOKEN)).toBe('agent');
  });
  it('rejects malformed tokens', () => {
    for (const t of [
      '',
      'pm_',
      'px_' + 'a'.repeat(20),
      'pm_abc',
      'pm_' + 'a'.repeat(300),
      'pm_a b c d e f g h',
      '<script>',
    ]) {
      expect(isValidToken(t)).toBe(false);
      expect(tokenKind(t)).toBeNull();
    }
  });
  it('masks tokens for display', () => {
    expect(maskToken(MEMBER_TOKEN)).toBe('pm_…AAAA');
    expect(maskToken(MEMBER_TOKEN)).not.toContain('AAAAAAAA');
  });
});

describe('server URLs', () => {
  it('normalizes typed URLs', () => {
    expect(normalizeServerUrl('localhost:8787')).toBe('http://localhost:8787');
    expect(normalizeServerUrl(' https://pacto.fly.dev/ ')).toBe('https://pacto.fly.dev');
    expect(normalizeServerUrl('https://x.dev/base/?q=1#f')).toBe('https://x.dev/base');
  });
  it('rejects non-http schemes and credentials', () => {
    expect(normalizeServerUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeServerUrl('ftp://x.dev')).toBeNull();
    expect(normalizeServerUrl('https://user:pw@x.dev')).toBeNull();
    expect(normalizeServerUrl('')).toBeNull();
  });
  it('derives the WebSocket URL', () => {
    expect(wsUrlFor('http://localhost:8787', '/ws')).toBe('ws://localhost:8787/ws');
    expect(wsUrlFor('https://pacto.fly.dev', '/ws')).toBe('wss://pacto.fly.dev/ws');
  });
  it('defaults to the env value, then the page origin', () => {
    expect(defaultServerUrl('http://localhost:3000', 'http://localhost:8790/')).toBe(
      'http://localhost:8790',
    );
    expect(defaultServerUrl('http://localhost:3000', undefined)).toBe('http://localhost:3000');
    expect(defaultServerUrl('http://localhost:3000', 'not a url::')).toBe('http://localhost:3000');
  });
});

describe('fragment parsing', () => {
  it('extracts token and server and keeps the rest', () => {
    expect(parseFragment(`#token=${MEMBER_TOKEN}&server=http%3A%2F%2Flocalhost%3A8790`)).toEqual({
      token: MEMBER_TOKEN,
      server: 'http://localhost:8790',
      rest: '',
    });
    expect(parseFragment(`#/tasks&token=${MEMBER_TOKEN}`)).toEqual({
      token: MEMBER_TOKEN,
      server: null,
      rest: '/tasks',
    });
    expect(parseFragment('#/agents')).toEqual({ token: null, server: null, rest: '/agents' });
    expect(parseFragment('')).toEqual({ token: null, server: null, rest: '' });
  });
});

describe('consumeFragment', () => {
  const loc = (hash: string) => ({ hash, pathname: '/', search: '' });

  it('moves the token to storage and removes it from the URL', () => {
    const storage = memoryStorage();
    const history = { replaceState: vi.fn() };
    const out = consumeFragment(
      loc(`#token=${MEMBER_TOKEN}`),
      history,
      storage,
      'http://localhost:8787',
    );
    expect(out).toEqual({
      kind: 'stored',
      session: { serverUrl: 'http://localhost:8787', token: MEMBER_TOKEN },
    });
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/');
    expect(loadSession(storage)).toEqual({
      serverUrl: 'http://localhost:8787',
      token: MEMBER_TOKEN,
    });
  });

  it('keeps a view in the fragment and honors a server next to the token', () => {
    const storage = memoryStorage();
    const history = { replaceState: vi.fn() };
    consumeFragment(
      loc(`#/approvals&token=${AGENT_TOKEN}&server=http://127.0.0.1:8790`),
      history,
      storage,
      'http://x',
    );
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/#/approvals');
    expect(loadSession(storage)?.serverUrl).toBe('http://127.0.0.1:8790');
  });

  it('never lets a link redirect an existing token to another server', () => {
    const storage = memoryStorage();
    saveSession(storage, { serverUrl: 'https://pacto.fly.dev', token: MEMBER_TOKEN });
    const history = { replaceState: vi.fn() };
    const out = consumeFragment(
      loc('#server=https://evil.example'),
      history,
      storage,
      'https://pacto.fly.dev',
    );
    expect(out.kind).toBe('invalid');
    expect(loadSession(storage)).toEqual({
      serverUrl: 'https://pacto.fly.dev',
      token: MEMBER_TOKEN,
    });
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/');
  });

  it('rejects malformed tokens but still cleans the URL', () => {
    const storage = memoryStorage();
    const history = { replaceState: vi.fn() };
    const out = consumeFragment(loc('#token=<img src=x>'), history, storage, 'http://x');
    expect(out.kind).toBe('invalid');
    expect(storage.data.size).toBe(0);
    expect(history.replaceState).toHaveBeenCalledOnce();
  });

  it('does nothing without credentials in the fragment', () => {
    const history = { replaceState: vi.fn() };
    expect(consumeFragment(loc('#/tasks'), history, memoryStorage(), 'http://x')).toEqual({
      kind: 'none',
    });
    expect(history.replaceState).not.toHaveBeenCalled();
  });
});

describe('stored session', () => {
  it('ignores corrupt or tampered storage', () => {
    const storage = memoryStorage();
    storage.setItem(SESSION_STORAGE_KEY, '{nope');
    expect(loadSession(storage)).toBeNull();
    storage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ serverUrl: 'javascript:x', token: MEMBER_TOKEN }),
    );
    expect(loadSession(storage)).toBeNull();
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ serverUrl: 'http://x', token: 'bad' }));
    expect(loadSession(storage)).toBeNull();
  });
  it('clears the session on sign-out', () => {
    const storage = memoryStorage();
    saveSession(storage, { serverUrl: 'http://x', token: MEMBER_TOKEN });
    clearSession(storage);
    expect(loadSession(storage)).toBeNull();
  });
});
