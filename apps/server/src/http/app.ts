import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { z } from 'zod';
import { routes, type RouteDef, type RouteName, type Routes } from '@pacto/protocol';
import type { AuthCtx, Core } from '../core.js';
import { HttpError, humanRequired } from '../errors.js';
import { touchAgent } from '../services/agents.js';
import { authenticate } from '../services/rooms.js';
import { RateLimiter } from './rate-limit.js';

type Body<R extends RouteDef> = R['body'] extends z.ZodType ? z.output<R['body']> : undefined;
type Query<R extends RouteDef> = R['query'] extends z.ZodType ? z.output<R['query']> : undefined;

export interface HandlerCtx<N extends RouteName> {
  auth: Routes[N]['auth'] extends 'none' ? null : AuthCtx;
  params: Record<string, string>;
  body: Body<Routes[N]>;
  query: Query<Routes[N]>;
}

export type Handler<N extends RouteName> = (
  ctx: HandlerCtx<N>,
) => Promise<z.input<Routes[N]['response']>>;

/** Handlers keyed by route name. A route without a handler is not mounted. */
export type Handlers = { [N in RouteName]?: Handler<N> };

export interface AppOptions {
  core: Core;
  handlers: Handlers;
  /** Validate every response against the protocol (on in tests and dev). */
  validateResponses?: boolean;
  /** Requests per minute per IP on unauthenticated routes (room create/join). */
  publicRateLimit?: number;
  /** Extra Hono app mounted after the API (the static dashboard). */
  fallback?: Hono;
  version: string;
}

function bearer(c: Context): string | null {
  const h = c.req.header('authorization');
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1]! : null;
}

function clientIp(c: Context): string {
  return (
    c.req.header('fly-client-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
      ?.remoteAddress ??
    'unknown'
  );
}

export function createApp(options: AppOptions): Hono {
  const { core, handlers } = options;
  const app = new Hono();
  const limiter = new RateLimiter(options.publicRateLimit ?? 30, 60_000, core.clock);

  app.use('*', secureHeaders());
  // Bearer tokens, no cookies: a permissive CORS policy carries no ambient credentials.
  app.use('/api/*', cors({ origin: '*', allowHeaders: ['authorization', 'content-type'] }));
  app.use('/api/*', bodyLimit({ maxSize: 4 * 1024 * 1024 }));

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details && { details: err.details }),
          },
        },
        err.status as 400,
      );
    }
    if (err instanceof Error && err.message.includes('Payload Too Large')) {
      return c.json({ error: { code: 'bad_request', message: 'body too large' } }, 413);
    }
    console.error('[pacto] unhandled error', err);
    return c.json({ error: { code: 'internal', message: 'internal error' } }, 500);
  });

  for (const name of Object.keys(routes) as RouteName[]) {
    const handler = handlers[name] as Handler<RouteName> | undefined;
    if (!handler) continue;
    const def = routes[name] as RouteDef;
    app.on(def.method, def.path, async (c) => {
      let auth: AuthCtx | null = null;
      if (def.auth === 'none') {
        if (!limiter.allow(`${name}:${clientIp(c)}`)) {
          throw new HttpError(429, 'rate_limited', 'too many requests, try again in a minute');
        }
      } else {
        auth = await authenticate(core, bearer(c));
        if (def.auth === 'member' && auth.agent) {
          throw humanRequired(`${name} requires a human member's token, not an agent's`);
        }
        if (auth.agent) await touchAgent(core, auth.agent);
      }

      let body: unknown;
      if (def.body) {
        let raw: unknown;
        try {
          raw = await c.req.json();
        } catch {
          throw new HttpError(400, 'bad_request', 'body must be JSON');
        }
        const parsed = def.body.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(400, 'bad_request', 'invalid body', { issues: parsed.error.issues });
        }
        body = parsed.data;
      }
      let query: unknown;
      if (def.query) {
        const parsed = def.query.safeParse(c.req.query());
        if (!parsed.success) {
          throw new HttpError(400, 'bad_request', 'invalid query', { issues: parsed.error.issues });
        }
        query = parsed.data;
      }

      const out = await handler({
        auth,
        params: c.req.param() as Record<string, string>,
        body,
        query,
      } as HandlerCtx<RouteName>);
      if (options.validateResponses) {
        const check = def.response.safeParse(out);
        if (!check.success) {
          console.error(`[pacto] response of ${name} breaks the protocol`, check.error.issues);
          throw new HttpError(500, 'internal', `response of ${name} breaks the protocol`);
        }
      }
      return c.json(out as object, def.method === 'POST' && name.startsWith('create') ? 201 : 200);
    });
  }

  app.all('/api/*', (c) =>
    c.json(
      { error: { code: 'not_found', message: `no route ${c.req.method} ${c.req.path}` } },
      404,
    ),
  );
  if (options.fallback) app.route('/', options.fallback);
  return app;
}
