import { cpSync } from 'node:fs';
import { defineConfig } from 'tsup';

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
  },
});
