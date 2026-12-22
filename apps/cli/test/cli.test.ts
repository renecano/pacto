/**
 * The `pacto` binary as Claude Code runs it: a separate process that reads
 * the hook JSON from stdin, prints JSON on stdout and always exits 0.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeRadarModule, newRadarRecorder } from './fakes.js';
import {
  fixture,
  rmrf,
  setupTeam,
  startTestServer,
  write,
  type Team,
  type TestServer,
} from './helpers.js';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

function pacto(
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], {
      env: { ...process.env, ...env },
      cwd: join(import.meta.dirname, '..'),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

let s: TestServer;
let team: Team;
const rec = newRadarRecorder();

beforeAll(async () => {
  s = await startTestServer({ modules: [fakeRadarModule(rec)] });
  team = await setupTeam(s);
  write(
    team.repo,
    'src/api/users.ts',
    'export function getUser(id: string): Promise<User> {\n  return db.users.find(id);\n}\n',
  );
});
afterAll(async () => {
  await s.stop();
  rmrf(s.dir);
  rmrf(team.repo);
  rmrf(team.home);
});

describe('pacto binary', () => {
  it('prints its version with the package name (used to tell it apart from the unrelated npm "pacto")', async () => {
    const r = await pacto(['--version'], '', {});
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toMatch(/^pacto-agents \d+\.\d+\.\d+/);
  });

  it('runs a hook end to end: stdin JSON in, hook JSON out, exit 0', async () => {
    rec.verdict = () => ({
      decision: 'warn',
      reasons: [
        {
          kind: 'collision',
          severity: 'warning',
          message: 'Beto is editing getUser',
          claimId: null,
          contractId: null,
          symbols: ['getUser'],
        },
      ],
    });
    const session = 'cli-session-1';
    const r = await pacto(
      ['hook', 'pre-tool-use'],
      fixture('pre-tool-use.edit.json', { repo: team.repo, session }),
      team.env,
    );
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain('Beto is editing getUser');
    expect(r.stdout).not.toMatch(/p[am]_[A-Za-z0-9_-]{8,}/);
  });

  it('fails open as a process: server down still exits 0 with a warning, and garbage input too', async () => {
    const env = { ...team.env, PACTO_SERVER: 'http://127.0.0.1:9', PACTO_TOKEN: team.tokens.ana };
    const down = await pacto(
      ['hook', 'session-start'],
      fixture('session-start.startup.json', { repo: team.repo, session: 'cli-2' }),
      env,
    );
    expect(down.code).toBe(0);
    expect(JSON.parse(down.stdout).systemMessage).toContain('no responde');
    expect(down.stdout + down.stderr).not.toContain(team.tokens.ana);
    const garbage = await pacto(['hook', 'stop'], '\u0000not json', team.env);
    expect(garbage.code).toBe(0);
    const unknown = await pacto(['hook', 'no-such-event'], '{}', team.env);
    expect(unknown.code).toBe(0);
    expect(unknown.stdout).toBe('');
  });
});
