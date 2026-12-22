// Smoke test of the production bundle: boots dist/main.js on a throwaway
// database and checks that the tree-sitter grammars shipped in dist/grammars
// really parse a typescript contract, and that the radar answers.
//
//   pnpm --filter @pacto/server build && pnpm --filter @pacto/server smoke
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = join(root, 'dist', 'main.js');
for (const f of [
  'main.js',
  'grammars/tree-sitter-typescript.wasm',
  'grammars/web-tree-sitter.wasm',
]) {
  if (!existsSync(join(root, 'dist', f)))
    throw new Error(`dist/${f} is missing: run the build first`);
}

const dir = mkdtempSync(join(tmpdir(), 'pacto-smoke-'));
const child = spawn(process.execPath, [main], {
  cwd: dir,
  env: {
    ...process.env,
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_URL: pathToFileURL(join(dir, 'smoke.db')).href,
    PACTO_STATIC_DIR: 'none',
    // Grammars must come from dist/grammars, not from an env override.
    PACTO_GRAMMAR_DIR: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 20_000);
  const onData = (d) => {
    output += d.toString();
    const m = /server \S+ on [\d.]+:(\d+)/.exec(output);
    if (m) {
      clearTimeout(timer);
      resolve(Number(m[1]));
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.once('exit', (code) => reject(new Error(`server exited with ${code}:\n${output}`)));
});

const base = `http://127.0.0.1:${port}`;
async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
function check(cond, msg, extra) {
  if (!cond) throw new Error(`${msg}${extra ? `: ${JSON.stringify(extra)}` : ''}`);
  console.log(`ok - ${msg}`);
}

try {
  const room = await call('POST', '/api/rooms', { name: 'Smoke', ownerName: 'Ana' });
  check(room.status === 201, 'room created', room.json);
  const token = room.json.memberToken;

  const contract = await call(
    'POST',
    '/api/contracts',
    {
      name: 'users-api',
      kind: 'typescript',
      content:
        'export interface User { id: string; name: string }\n' +
        'export async function getUser(id: string): Promise<User>;\n',
    },
    token,
  );
  check(
    contract.status === 201,
    'typescript contract parsed by the bundled grammars',
    contract.json,
  );
  const decls = contract.json.contract.declarations.map((d) => d.name).sort();
  check(decls.join(',') === 'User,getUser', 'declarations extracted', decls);
  // What the radar extractor (the daemon's code) yields for this interface;
  // test/contracts.test.ts pins the same value against @pacto/radar directly.
  const user = contract.json.contract.declarations.find((d) => d.name === 'User');
  check(
    user.signatureHash === '144a5da1cae2eae48a91e7f4',
    'signature hash matches the daemon',
    user,
  );

  const broken = await call(
    'POST',
    '/api/contracts',
    { name: 'broken', kind: 'typescript', content: 'export interface User { id: string' },
    token,
  );
  check(broken.status === 400, 'contract with syntax errors rejected', broken.json);

  const report = await call(
    'POST',
    '/api/radar/report',
    { clientId: 'smoke-client-1', files: [], generatedAt: Date.now() },
    token,
  );
  check(report.status === 200, 'radar report accepted', report.json);
  console.log('smoke test passed');
} finally {
  child.kill();
  await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may hold the database briefly; the OS cleans tmp.
  }
}
