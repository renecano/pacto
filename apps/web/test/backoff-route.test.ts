import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../src/lib/backoff';
import { DEFAULT_ROUTE, formatRoute, parseRoute } from '../src/lib/route';

describe('backoffDelay', () => {
  it('grows exponentially with equal jitter and is capped', () => {
    const opts = { baseMs: 500, maxMs: 30_000 };
    expect(backoffDelay(1, 0, opts)).toBe(250);
    expect(backoffDelay(1, 0.999999, opts)).toBe(500);
    expect(backoffDelay(2, 0, opts)).toBe(500);
    expect(backoffDelay(3, 0.5, opts)).toBe(1500);
    expect(backoffDelay(50, 0, opts)).toBe(15_000);
    expect(backoffDelay(50, 1, opts)).toBe(30_000);
  });
  it('never returns zero, even for odd inputs', () => {
    expect(backoffDelay(0, -1)).toBeGreaterThan(0);
    expect(backoffDelay(Number.NaN, 0.5)).toBeGreaterThan(0);
  });
});

describe('hash routes', () => {
  it('parses views and ids', () => {
    expect(parseRoute('#/tasks')).toEqual({ view: 'tasks', id: null });
    expect(parseRoute('#/contracts/ctr_abc123')).toEqual({ view: 'contracts', id: 'ctr_abc123' });
    expect(parseRoute('#/contracts/<script>')).toEqual({ view: 'contracts', id: null });
    expect(parseRoute('#/nope')).toEqual(DEFAULT_ROUTE);
    expect(parseRoute('')).toEqual(DEFAULT_ROUTE);
    expect(parseRoute('#token=pm_x')).toEqual(DEFAULT_ROUTE);
  });
  it('round-trips', () => {
    expect(parseRoute(formatRoute({ view: 'alerts', id: 'alr_1' }))).toEqual({
      view: 'alerts',
      id: 'alr_1',
    });
    expect(formatRoute({ view: 'messages', id: null })).toBe('#/messages');
  });
});
