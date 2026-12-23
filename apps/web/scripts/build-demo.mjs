// Builds the public demo (`out-demo/`): the dashboard over the scripted room of
// `mock/`, running in the page. A script because `VAR=1 cmd` does not work in
// the Windows shell.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const next = createRequire(import.meta.url).resolve('next/dist/bin/next');
const { status } = spawnSync(process.execPath, [next, 'build', '--webpack'], {
  stdio: 'inherit',
  env: { ...process.env, PACTO_DEMO: '1' },
});
process.exit(status ?? 1);
