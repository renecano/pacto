import { TOKEN_PREFIX } from '@pacto/protocol';

/**
 * Where the dashboard keeps its credentials, and how a token arrives in it.
 *
 * Tokens travel in the URL *fragment* (`#token=pm_...`), never in the query
 * string: browsers do not send the fragment to any server, so it does not end
 * up in access logs, proxies or `Referer` headers. As soon as the page loads,
 * the token moves to `localStorage` and is removed from the address bar.
 */

export const SESSION_STORAGE_KEY = 'pacto.session.v1';

export type TokenKind = 'member' | 'agent';

export interface Session {
  /** Server origin (plus optional base path), without a trailing slash. */
  serverUrl: string;
  token: string;
}

/** Same shape the server accepts: `pm_`/`pa_` plus base64url, 10-200 chars in total. */
const TOKEN_RE = /^p[ma]_[A-Za-z0-9_-]{8,197}$/;

export function isValidToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

export function tokenKind(token: string): TokenKind | null {
  if (!isValidToken(token)) return null;
  if (token.startsWith(TOKEN_PREFIX.member)) return 'member';
  if (token.startsWith(TOKEN_PREFIX.agent)) return 'agent';
  return null;
}

/**
 * Normalize a server URL typed by a person: only http(s), no credentials,
 * no query or fragment, no trailing slash. Returns null when invalid.
 */
export function normalizeServerUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

/** WebSocket URL for a server URL: same host, `ws(s)` scheme, `/ws` path. */
export function wsUrlFor(serverUrl: string, wsPath: string): string {
  const url = new URL(serverUrl);
  const scheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${url.host}${url.pathname.replace(/\/+$/, '')}${wsPath}`;
}

export interface FragmentParse {
  token: string | null;
  server: string | null;
  /** The fragment with the credential parameters removed (may be empty). */
  rest: string;
}

/**
 * Parse `#token=...&server=...` out of a fragment. Other content (a view such
 * as `#/agents`) is kept in `rest`. Accepts both `#token=x` and `#/view&token=x`.
 */
export function parseFragment(hash: string): FragmentParse {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!body) return { token: null, server: null, rest: '' };
  let token: string | null = null;
  let server: string | null = null;
  const kept: string[] = [];
  for (const part of body.split('&')) {
    const eq = part.indexOf('=');
    const key = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? '' : safeDecode(part.slice(eq + 1));
    if (key === 'token') token = value;
    else if (key === 'server') server = value;
    else if (part) kept.push(part);
  }
  return { token, server, rest: kept.join('&') };
}

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadSession(storage: StorageLike): Session | null {
  let raw: string | null;
  try {
    raw = storage.getItem(SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Session>;
    const serverUrl = typeof v.serverUrl === 'string' ? normalizeServerUrl(v.serverUrl) : null;
    if (!serverUrl || typeof v.token !== 'string' || !isValidToken(v.token)) return null;
    return { serverUrl, token: v.token };
  } catch {
    return null;
  }
}

export function saveSession(storage: StorageLike, session: Session): void {
  storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearSession(storage: StorageLike): void {
  storage.removeItem(SESSION_STORAGE_KEY);
}

export interface LocationLike {
  hash: string;
  pathname: string;
  search: string;
}

export interface HistoryLike {
  replaceState(data: unknown, unused: string, url?: string | null): void;
}

export type FragmentOutcome =
  { kind: 'none' } | { kind: 'stored'; session: Session } | { kind: 'invalid'; reason: string };

/**
 * If the fragment carries a token, store it (with the server URL from the
 * fragment, or `defaultServer`) and strip both from the address bar.
 *
 * A `server` parameter is only honored together with a `token`: a link can
 * never redirect a token that is already stored to another server.
 */
export function consumeFragment(
  location: LocationLike,
  history: HistoryLike,
  storage: StorageLike,
  defaultServer: string,
): FragmentOutcome {
  const parsed = parseFragment(location.hash);
  if (parsed.token === null && parsed.server === null) return { kind: 'none' };
  // Whatever happens next, credentials leave the address bar right away.
  const cleanUrl = `${location.pathname}${location.search}${parsed.rest ? `#${parsed.rest}` : ''}`;
  history.replaceState(null, '', cleanUrl);
  if (parsed.token === null)
    return { kind: 'invalid', reason: 'El enlace trae un servidor pero no un token.' };
  if (!isValidToken(parsed.token)) {
    return { kind: 'invalid', reason: 'El token del enlace no tiene un formato válido.' };
  }
  const serverUrl = normalizeServerUrl(parsed.server ?? defaultServer);
  if (!serverUrl)
    return { kind: 'invalid', reason: 'La URL del servidor del enlace no es válida.' };
  const session = { serverUrl, token: parsed.token };
  saveSession(storage, session);
  return { kind: 'stored', session };
}

/** Default server: build-time env (for `next dev` against another port) or the page's origin. */
export function defaultServerUrl(origin: string, envValue: string | undefined): string {
  const fromEnv = envValue ? normalizeServerUrl(envValue) : null;
  return fromEnv ?? normalizeServerUrl(origin) ?? origin;
}

/** Shows only the prefix and the last characters of a token. */
export function maskToken(token: string): string {
  if (token.length <= 10) return `${token.slice(0, 3)}…`;
  return `${token.slice(0, 3)}…${token.slice(-4)}`;
}
