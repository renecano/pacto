import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ID_PREFIX, TOKEN_PREFIX, type IdKind } from '@pacto/protocol';

const ALPHABET = '0123456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';

function randomString(length: number, alphabet = ALPHABET): string {
  // Rejection sampling keeps the distribution uniform.
  const max = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b < max) out += alphabet[b % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

export function newId(kind: IdKind): string {
  return `${ID_PREFIX[kind]}_${randomString(16)}`;
}

/** 256-bit bearer token. Only its SHA-256 is stored. */
export function newToken(kind: keyof typeof TOKEN_PREFIX): string {
  return `${TOKEN_PREFIX[kind]}${randomBytes(32).toString('base64url')}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Invite codes: 12 chars from an unambiguous alphabet (~60 bits), grouped for reading. */
export function newInviteCode(): string {
  const s = randomString(12, '23456789ABCDEFGHJKMNPQRSTUVWXYZ');
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

export function normalizeInviteCode(code: string): string {
  return code
    .trim()
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/^(.{4})(.{4})(.*)$/, '$1-$2-$3');
}
