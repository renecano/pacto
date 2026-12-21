import { cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig } from 'tsup';

/** Copy the radar's tree-sitter WASM files next to the bundle (dist/grammars). */
export function copyGrammars() {
  // The grammars are dependencies of @pacto/radar: resolve them from there.
  const radarRequire = createRequire(createRequire(import.meta.url).resolve('@pacto/radar'));
  // Same names as GRAMMAR_FILES in packages/radar/src/parser.ts (the build
  // config cannot import TS sources); test/build.test.ts checks they match.
  const sources: Record<string, string> = {
    'web-tree-sitter.wasm': 'web-tree-sitter',
    'tree-sitter-typescript.wasm': 'tree-sitter-typescript',
    'tree-sitter-tsx.wasm': 'tree-sitter-typescript',
    'tree-sitter-javascript.wasm': 'tree-sitter-javascript',
  };
  mkdirSync('dist/grammars', { recursive: true });
  for (const [file, pkg] of Object.entries(sources)) {
    const from = radarRequire.resolve(`${pkg}/${file}`);
    cpSync(from, join('dist/grammars', file));
    console.log(`[build] grammar ${file} <- ${dirname(from)}`);
  }
}

export default defineConfig({
  entry: { main: 'src/main.ts' },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // Workspace packages are bundled; npm dependencies stay external.
  noExternal: [/^@pacto\//],
  onSuccess: async () => {
    cpSync('drizzle', 'dist/drizzle', { recursive: true });
    copyGrammars();
  },
});
