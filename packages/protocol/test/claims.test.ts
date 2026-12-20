import { describe, expect, it } from 'vitest';
import {
  claimCovers,
  claimsOverlap,
  isClaimActive,
  pathMatches,
  symbolMatches,
  toRepoPath,
} from '../src/index.js';
import { T0, claim } from './fixtures.js';

describe('toRepoPath', () => {
  it('turns Windows absolute paths into repo-relative POSIX paths', () => {
    expect(toRepoPath('C:\\proj\\src\\api\\users.ts', 'C:\\proj')).toBe('src/api/users.ts');
    expect(toRepoPath('c:/Proj/src/a.ts', 'C:\\proj')).toBe('src/a.ts');
  });
  it('handles POSIX absolute paths', () => {
    expect(toRepoPath('/home/a/proj/src/a.ts', '/home/a/proj/')).toBe('src/a.ts');
  });
  it('rejects paths outside the repo', () => {
    expect(toRepoPath('/etc/passwd', '/home/a/proj')).toBeNull();
    expect(toRepoPath('D:\\other\\a.ts', 'C:\\proj')).toBeNull();
    expect(toRepoPath('../x.ts')).toBeNull();
    expect(toRepoPath('/home/a/proj', '/home/a/proj')).toBeNull();
  });
  it('normalizes ./ and ..', () => {
    expect(toRepoPath('./src/../lib/a.ts')).toBe('lib/a.ts');
  });
});

describe('pathMatches', () => {
  it('matches globs, including dotfiles', () => {
    expect(pathMatches('src/api/**', 'src/api/users/get.ts')).toBe(true);
    expect(pathMatches('src/**/*.ts', 'src/.hidden/a.ts')).toBe(true);
    expect(pathMatches('src/api/**', 'src/web/a.ts')).toBe(false);
  });
  it('treats a bare directory as everything under it', () => {
    expect(pathMatches('src/api', 'src/api/users.ts')).toBe(true);
    expect(pathMatches('src/api', 'src/apix/users.ts')).toBe(false);
  });
});

describe('symbolMatches', () => {
  it('covers a symbol and its members', () => {
    expect(symbolMatches('UserService', 'UserService')).toBe(true);
    expect(symbolMatches('UserService', 'UserService.save')).toBe(true);
    expect(symbolMatches('UserService', 'UserServiceImpl')).toBe(false);
  });
  it('supports globs and enclosing matches', () => {
    expect(symbolMatches('User*', 'UserDTO')).toBe(true);
    expect(symbolMatches('User*', 'UserService.save')).toBe(true);
    expect(symbolMatches('UserService.*', 'UserService.save')).toBe(true);
    expect(symbolMatches('UserService.*', 'OrderService.save')).toBe(false);
  });
});

describe('claims', () => {
  it('is active until released or expired', () => {
    expect(isClaimActive(claim(), T0)).toBe(true);
    expect(isClaimActive(claim({ releasedAt: T0 }), T0 + 1)).toBe(false);
    expect(isClaimActive(claim({ expiresAt: T0 + 10 }), T0 + 10)).toBe(false);
    expect(isClaimActive(claim({ expiresAt: T0 + 10 }), T0 + 9)).toBe(true);
  });
  it('symbol claims only cover listed symbols, within their fileGlob', () => {
    const c = claim({ kind: 'symbol', pattern: 'getUser', fileGlob: 'src/api/**' });
    expect(claimCovers(c, 'src/api/users.ts', ['getUser'])).toBe(true);
    expect(claimCovers(c, 'src/api/users.ts', ['listUsers'])).toBe(false);
    expect(claimCovers(c, 'src/web/users.ts', ['getUser'])).toBe(false);
  });
  it('detects overlapping claims conservatively', () => {
    expect(
      claimsOverlap(claim({ pattern: 'src/api/**' }), claim({ pattern: 'src/api/users.ts' })),
    ).toBe(true);
    expect(claimsOverlap(claim({ pattern: 'src/**' }), claim({ pattern: 'src/api/*.ts' }))).toBe(
      true,
    );
    expect(claimsOverlap(claim({ pattern: 'src/api/**' }), claim({ pattern: 'src/web/**' }))).toBe(
      false,
    );
    expect(claimsOverlap(claim({ pattern: 'a.ts' }), claim({ pattern: 'b.ts' }))).toBe(false);
    const sym = (pattern: string, fileGlob: string | null) =>
      claim({ kind: 'symbol', pattern, fileGlob });
    expect(claimsOverlap(sym('User', null), sym('User.save', null))).toBe(true);
    expect(claimsOverlap(sym('User', 'src/a/**'), sym('User', 'src/b/**'))).toBe(false);
    expect(claimsOverlap(claim({ pattern: 'src/a/**' }), sym('User', 'src/a/x.ts'))).toBe(true);
    expect(claimsOverlap(claim({ pattern: 'src/a/**' }), sym('User', null))).toBe(false);
  });
});
