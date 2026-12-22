import { describe, expect, it } from 'vitest';
import { PactoApiError } from '@pacto/protocol';
import { describeActionError } from '../src/lib/errors';
import { relativeTime, untilTime } from '../src/lib/labels';

describe('time labels', () => {
  it('formats past and future instants in Spanish', () => {
    const now = 1_000_000_000;
    expect(relativeTime(now - 1000, now)).toBe('ahora');
    expect(relativeTime(now - 42_000, now)).toBe('hace 42 s');
    expect(relativeTime(now - 5 * 60_000, now)).toBe('hace 5 min');
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('hace 3 h');
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe('hace 2 d');
    expect(untilTime(now + 30 * 60_000, now)).toBe('en 30 min');
    expect(untilTime(now - 1, now)).toBe('ya');
  });
});

describe('describeActionError', () => {
  it('explains every protocol error code in Spanish', () => {
    const codes = [
      ['human_required', 'persona'],
      ['forbidden', 'permiso'],
      ['not_found', 'Ya no existe'],
      ['conflict', 'se adelantó'],
      ['version_mismatch', 'cambiaron'],
      ['unauthorized', 'token'],
      ['rate_limited', 'Demasiadas'],
      ['bad_request', 'rechazó'],
      ['network', 'contactar'],
      ['invalid_response', 'protocolo'],
      ['internal', 'error interno'],
    ] as const;
    for (const [code, text] of codes) {
      expect(describeActionError(new PactoApiError(400, code, 'x'))).toContain(text);
    }
    expect(describeActionError(new Error('boom'))).toBe('boom');
    expect(describeActionError('??')).toBe('Error desconocido.');
  });
});
