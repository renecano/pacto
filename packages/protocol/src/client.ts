import type { z } from 'zod';
import { ApiError, type ErrorCode } from './api.js';
import { buildPath, routes, type RouteDef, type RouteName, type Routes } from './routes.js';

type Infer<T> = T extends z.ZodType ? z.input<T> : never;
type Out<T> = T extends z.ZodType ? z.output<T> : never;

type ParamsOf<P extends string> = P extends `${string}:${infer K}/${infer Rest}`
  ? K | ParamsOf<`/${Rest}`>
  : P extends `${string}:${infer K}`
    ? K
    : never;

/** Arguments of a client call, derived from the route definition. */
export type CallArgs<R extends RouteDef> = (R['body'] extends z.ZodType
  ? { body: Infer<R['body']> }
  : { body?: undefined }) &
  (R['query'] extends z.ZodType ? { query?: Partial<Infer<R['query']>> } : { query?: undefined }) &
  ([ParamsOf<R['path']>] extends [never]
    ? { params?: undefined }
    : { params: Record<ParamsOf<R['path']>, string> });

export class PactoApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | 'network' | 'invalid_response',
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PactoApiError';
  }
}

export interface PactoClientOptions {
  /** Server origin, e.g. `https://pacto.fly.dev`. */
  baseUrl: string;
  token?: string | null;
  fetch?: typeof fetch;
  /** Validate responses with zod (default true). */
  validate?: boolean;
  /** Per-request timeout in ms (default 10 000). */
  timeoutMs?: number;
}

/**
 * Minimal typed client for the Pacto REST API. Works in browsers and Node 22+.
 *
 * @example
 *   const pacto = new PactoClient({ baseUrl, token });
 *   const { task } = await pacto.call('createTask', { body: { title: 'API users' } });
 */
export class PactoClient {
  readonly baseUrl: string;
  token: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly validate: boolean;
  private readonly timeoutMs: number;

  constructor(options: PactoClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token ?? null;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.validate = options.validate ?? true;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async call<N extends RouteName>(
    name: N,
    ...[args]: CallArgs<Routes[N]> extends { body?: undefined; params?: undefined }
      ? [args?: CallArgs<Routes[N]>]
      : [args: CallArgs<Routes[N]>]
  ): Promise<Out<Routes[N]['response']>> {
    const def = routes[name] as RouteDef;
    const a = (args ?? {}) as {
      body?: unknown;
      query?: Record<string, unknown>;
      params?: Record<string, string>;
    };
    let url = this.baseUrl + buildPath(def.path, a.params);
    if (a.query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(a.query)) if (v !== undefined) qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (def.body) headers['content-type'] = 'application/json';
    if (def.auth !== 'none') {
      if (!this.token) throw new PactoApiError(401, 'unauthorized', `route ${name} needs a token`);
      headers.authorization = `Bearer ${this.token}`;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: def.method,
        headers,
        body: def.body ? JSON.stringify(a.body ?? {}) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // fetch reports every transport failure as "fetch failed"; the cause
      // (ECONNREFUSED, ECONNRESET, a timeout...) is what tells them apart.
      const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
      const detail =
        typeof cause?.code === 'string'
          ? ` (${cause.code})`
          : typeof cause?.message === 'string'
            ? ` (${cause.message})`
            : '';
      throw new PactoApiError(
        0,
        'network',
        `cannot reach ${this.baseUrl}: ${(err as Error).message}${detail}`,
      );
    }

    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      throw new PactoApiError(res.status, 'invalid_response', `non-JSON response (${res.status})`);
    }
    if (!res.ok) {
      const parsed = ApiError.safeParse(json);
      if (parsed.success) {
        const e = parsed.data.error;
        throw new PactoApiError(res.status, e.code, e.message, e.details);
      }
      throw new PactoApiError(res.status, 'internal', `HTTP ${res.status}`);
    }
    if (!this.validate) return json as Out<Routes[N]['response']>;
    const out = def.response.safeParse(json);
    if (!out.success) {
      throw new PactoApiError(
        res.status,
        'invalid_response',
        `response of ${name} does not match the protocol: ${out.error.message}`,
      );
    }
    return out.data as Out<Routes[N]['response']>;
  }
}
