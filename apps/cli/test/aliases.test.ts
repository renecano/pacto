import { afterEach, describe, expect, it } from 'vitest';
import { AliasResolver, parseJsonc } from '../src/daemon/aliases.js';
import { rmrf, tempDir, write } from './helpers.js';

let dirs: string[] = [];
afterEach(() => {
  dirs.forEach(rmrf);
  dirs = [];
});

function repo(files: Record<string, string>): string {
  const dir = tempDir('pacto-aliases-');
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  return dir;
}

const TS = 'export const x = 1;\n';

describe('parseJsonc', () => {
  it('accepts comments and trailing commas, and keeps strings intact', () => {
    expect(
      parseJsonc(`{
        // a comment
        "a": "http://x/*not a comment*/", /* block */
        "b": [1, 2,],
      }`),
    ).toEqual({ a: 'http://x/*not a comment*/', b: [1, 2] });
    expect(parseJsonc('{ "q": "say \\"hi\\" // still a string" }')).toEqual({
      q: 'say "hi" // still a string',
    });
  });
});

describe('AliasResolver', () => {
  it('rewrites a paths alias to a relative specifier from the importer', () => {
    const root = repo({
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
      'src/api/users.ts': TS,
      'src/web/card.ts': TS,
    });
    const r = new AliasResolver(root);
    expect(r.rewrite('src/web/card.ts', '@/api/users')).toBe('../api/users');
    expect(r.rewrite('src/api/users.ts', '@/api/users')).toBe('./users');
  });

  it('leaves relative imports, packages and unknown bare specifiers alone', () => {
    const root = repo({
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }',
      'src/a.ts': TS,
    });
    const r = new AliasResolver(root);
    expect(r.rewrite('src/a.ts', './b')).toBe('./b');
    expect(r.rewrite('src/a.ts', 'react')).toBe('react');
    expect(r.rewrite('src/a.ts', 'zod/v4')).toBe('zod/v4');
  });

  it('resolves baseUrl-relative imports only when the target exists in the repo', () => {
    const root = repo({
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": "src" } }',
      'src/components/Button.tsx': TS,
      'src/pages/home.ts': TS,
    });
    const r = new AliasResolver(root);
    expect(r.rewrite('src/pages/home.ts', 'components/Button')).toBe('../components/Button');
    expect(r.rewrite('src/pages/home.ts', 'lodash')).toBe('lodash');
  });

  it('picks the pattern with the longest prefix and the first substitution that exists', () => {
    const root = repo({
      'tsconfig.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*"],
            "@/ui/*": ["packages/ui/missing/*", "packages/ui/src/*"],
            "#config": ["config/index.ts"]
          }
        }
      }`,
      'src/ui/button.ts': TS,
      'packages/ui/src/button.ts': TS,
      'config/index.ts': TS,
      'src/app.ts': TS,
    });
    const r = new AliasResolver(root);
    expect(r.rewrite('src/app.ts', '@/ui/button')).toBe('../packages/ui/src/button');
    expect(r.rewrite('src/app.ts', '#config')).toBe('../config/index.ts');
  });

  it('follows extends (string or array), with paths relative to the inherited baseUrl', () => {
    const root = repo({
      'tsconfig.base.json':
        '{ "compilerOptions": { "baseUrl": "./", "paths": { "~/*": ["src/*"] } } }',
      'tsconfig.json':
        '{ "extends": ["./tsconfig.base.json"], "compilerOptions": { "strict": true } }',
      'src/lib/x.ts': TS,
      'src/app.ts': TS,
    });
    expect(new AliasResolver(root).rewrite('src/app.ts', '~/lib/x')).toBe('./lib/x');
  });

  it('uses the nearest config in a monorepo', () => {
    const root = repo({
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./shared/*"] } } }',
      'apps/web/tsconfig.json': `{
        // Next.js style
        "compilerOptions": { "paths": { "@/*": ["./src/*"], }, },
      }`,
      'apps/web/src/lib/api.ts': TS,
      'apps/web/src/app/page.tsx': TS,
      'shared/lib/api.ts': TS,
      'tools/script.ts': TS,
    });
    const r = new AliasResolver(root);
    expect(r.rewrite('apps/web/src/app/page.tsx', '@/lib/api')).toBe('../lib/api');
    expect(r.rewrite('tools/script.ts', '@/lib/api')).toBe('../shared/lib/api');
  });

  it('never points outside the repo and survives broken configs', () => {
    const root = repo({
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@ext/*": ["../outside/*"] } } }',
      'pkg/tsconfig.json': '{ this is not json',
      'pkg/a.ts': TS,
      'a.ts': TS,
    });
    const r = new AliasResolver(root);
    expect(r.rewrite('a.ts', '@ext/thing')).toBe('@ext/thing');
    expect(r.rewrite('pkg/a.ts', '@/x')).toBe('@/x');
  });

  it('picks up a config added while the daemon runs, after reset()', () => {
    const root = repo({ 'src/a.ts': TS, 'src/b.ts': TS });
    const r = new AliasResolver(root);
    expect(r.rewrite('src/a.ts', '@/b')).toBe('@/b');
    write(root, 'tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }');
    r.reset();
    expect(r.rewrite('src/a.ts', '@/b')).toBe('./b');
  });
});
