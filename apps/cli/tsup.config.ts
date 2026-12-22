import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { defineConfig } from 'tsup';

const require = createRequire(import.meta.url);

/** The radar's WASM runtime and grammars, copied next to the bundle. */
const WASM = [
  ['web-tree-sitter', 'web-tree-sitter.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-typescript.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-tsx.wasm'],
  ['tree-sitter-javascript', 'tree-sitter-javascript.wasm'],
] as const;

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // Workspace packages are bundled; npm dependencies stay external.
  noExternal: [/^@pacto\//],
  banner: { js: '#!/usr/bin/env node' },
  onSuccess: async () => {
    mkdirSync('dist/grammars', { recursive: true });
    for (const [pkg, file] of WASM) {
      copyFileSync(require.resolve(`${pkg}/${file}`), join('dist', 'grammars', file));
    }
  },
});
