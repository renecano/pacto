/**
 * Hash routing: the export is a single static page, so views live in the
 * fragment (`#/tasks`, `#/contracts/ctr_x`) and are deep-linkable and served
 * by any static host without rewrites.
 */

export const VIEWS = ['agents', 'tasks', 'contracts', 'alerts', 'approvals', 'messages'] as const;
export type View = (typeof VIEWS)[number];

export interface Route {
  view: View;
  /** Selected item inside the view, e.g. a contract id. */
  id: string | null;
}

export const DEFAULT_ROUTE: Route = { view: 'agents', id: null };

const ID_RE = /^[a-z]+_[A-Za-z0-9]+$/;

export function parseRoute(hash: string): Route {
  const body = (hash.startsWith('#') ? hash.slice(1) : hash).split('&')[0] ?? '';
  const parts = body.replace(/^\/+/, '').split('/').filter(Boolean);
  const view = parts[0] as View | undefined;
  if (!view || !(VIEWS as readonly string[]).includes(view)) return DEFAULT_ROUTE;
  const id = parts[1] && ID_RE.test(parts[1]) ? parts[1] : null;
  return { view, id };
}

export function formatRoute(route: Route): string {
  return `#/${route.view}${route.id ? `/${route.id}` : ''}`;
}
