import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UserError } from '../src/errors.js';
import { parse as parseToml } from 'smol-toml';
import { parseTools, runInit, type InitOptions } from '../src/init/index.js';
import { CODEX_FORWARDED_ENV, CODEX_HOOKS, HOOKS, stripPactoHooks } from '../src/init/settings.js';
import { getMemberCredential } from '../src/store.js';
import { CLI_VERSION } from '../src/version.js';
import { gitInit, rmrf, startTestServer, tempDir, write, type TestServer } from './helpers.js';

let s: TestServer;
let repo: string;
let home: string;
let out: string[];

beforeAll(async () => {
  s = await startTestServer();
});
afterAll(async () => {
  await s.stop();
  rmrf(s.dir);
});
beforeEach(() => {
  repo = tempDir('pacto-init-repo-');
  gitInit(repo);
  home = tempDir('pacto-init-home-');
  out = [];
});
afterEach(() => {
  rmrf(repo);
  rmrf(home);
});

function init(opts: InitOptions, answers: string[] | null = null, env: NodeJS.ProcessEnv = {}) {
  const queue = answers ? [...answers] : null;
  return runInit(opts, {
    cwd: repo,
    env: { PACTO_HOME: home, PATH: '', ...env },
    platform: 'linux',
    io: {
      out: (t) => out.push(t),
      ask: queue ? async () => queue.shift() ?? '' : null,
      color: false,
    },
  });
}

const read = (rel: string) => readFileSync(join(repo, rel), 'utf8');
const json = (rel: string) => JSON.parse(read(rel)) as Record<string, unknown>;

async function userError(p: Promise<unknown>): Promise<UserError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof UserError) return e;
    throw e;
  }
  throw new Error('expected a UserError');
}

describe('pacto init', () => {
  it('creates a room, stores the token outside the repo and configures Claude Code, showing diffs', async () => {
    const res = await init({ create: 'Hackatón', name: 'Ana', server: s.url, yes: true });
    expect(res.inviteCode).toMatch(/\S{6,}/);
    const cfg = json('.pacto/config.json');
    expect(cfg).toEqual({ server: s.url, roomId: res.config!.roomId, roomName: 'Hackatón' });
    // The token lives in PACTO_HOME, never in the repo.
    const cred = getMemberCredential(home, s.url, res.config!.roomId)!;
    expect(cred.token).toMatch(/^pm_/);
    for (const f of ['.pacto/config.json', '.mcp.json', '.claude/settings.json']) {
      expect(read(f)).not.toContain(cred.token);
    }
    const npx = `npx -y pacto-agents@${CLI_VERSION}`;
    expect(json('.mcp.json')).toEqual({
      mcpServers: { pacto: { command: 'npx', args: ['-y', `pacto-agents@${CLI_VERSION}`, 'mcp'] } },
    });
    const settings = read('.claude/settings.json');
    for (const h of HOOKS) expect(settings).toContain(`${npx} hook ${h.sub}`);
    const text = out.join('\n');
    expect(text).toContain('+++ b/.mcp.json');
    expect(text).toContain('+++ b/.claude/settings.json');
    expect(text).toContain('+++ b/.pacto/config.json');
    expect(text).toContain(`Código de invitación para tu equipo: ${res.inviteCode}`);
    expect(text).toContain('claude mcp reset-project-choices');
    expect(text).toContain('pacto daemon');
    // Codex too, by default: MCP server as a Codex agent, and the same hooks.
    expect(parseToml(read('.codex/config.toml'))).toEqual({
      mcp_servers: {
        pacto: {
          command: 'npx',
          args: ['-y', `pacto-agents@${CLI_VERSION}`, 'mcp'],
          env: { PACTO_AGENT_TOOL: 'codex' },
          env_vars: [...CODEX_FORWARDED_ENV],
        },
      },
    });
    const codexHooks = read('.codex/hooks.json');
    for (const h of CODEX_HOOKS)
      expect(codexHooks).toContain(`${npx} hook ${h.sub} --client codex`);
    expect(read('.codex/config.toml')).not.toContain(cred.token);
    expect(text).toContain('+++ b/.codex/config.toml');
    expect(text).toContain('+++ b/.codex/hooks.json');
    expect(text).toContain('Codex: confía en este proyecto');
    expect(text).toContain('.codex/config.toml, .codex/hooks.json');
    // No local state inside the repo, so .gitignore is untouched.
    expect(existsSync(join(repo, '.gitignore'))).toBe(false);
  });

  it('merges into existing .mcp.json and .claude/settings.json without clobbering, and is idempotent', async () => {
    const mcp = {
      mcpServers: { github: { command: 'gh-mcp', args: ['--stdio'], env: { X: '1' } } },
    };
    const settings = {
      model: 'opus',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './guard.sh' }] }],
      },
    };
    write(repo, '.mcp.json', `${JSON.stringify(mcp, null, 2)}\r\n`.replace(/\n/g, '\r\n'));
    write(repo, '.claude/settings.json', JSON.stringify(settings, null, 2));
    const res = await init({ create: 'R', name: 'Ana', server: s.url, yes: true });
    const merged = json('.mcp.json') as { mcpServers: Record<string, unknown> };
    expect(merged.mcpServers.github).toEqual(mcp.mcpServers.github);
    expect(merged.mcpServers.pacto).toBeDefined();
    expect(read('.mcp.json')).toContain('\r\n'); // keeps the file's line endings
    expect(stripPactoHooks(json('.claude/settings.json'))).toEqual(settings);

    out = [];
    const again = await init({}, null);
    expect(again.wrote).toEqual([]);
    expect(out.join('\n')).toContain('Todo está al día');
    expect(again.config?.roomId).toBe(res.config!.roomId);
  });

  it('--tools limits what is configured', async () => {
    await init({ create: 'R', name: 'Ana', server: s.url, yes: true, tools: ['claude-code'] });
    expect(existsSync(join(repo, '.mcp.json'))).toBe(true);
    expect(existsSync(join(repo, '.codex'))).toBe(false);
    expect(out.join('\n')).not.toContain('Codex');

    out = [];
    await init({ yes: true, tools: ['codex'] });
    expect(existsSync(join(repo, '.codex', 'hooks.json'))).toBe(true);
    expect(parseTools(undefined)).toEqual(['claude-code', 'codex']);
    expect(parseTools('claude, codex,codex')).toEqual(['claude-code', 'codex']);
    expect(() => parseTools('cursor')).toThrow(UserError);
    expect(() => parseTools('')).toThrow(UserError);
  });

  it('--dry-run shows the diffs and writes nothing, without contacting the server', async () => {
    const res = await init({
      create: 'R',
      name: 'Ana',
      server: 'http://127.0.0.1:9',
      dryRun: true,
    });
    expect(res.wrote).toEqual([]);
    expect(existsSync(join(repo, '.pacto'))).toBe(false);
    expect(existsSync(join(repo, '.mcp.json'))).toBe(false);
    expect(existsSync(join(repo, '.claude'))).toBe(false);
    const text = out.join('\n');
    expect(text).toContain('+++ b/.claude/settings.json');
    expect(text).toContain('room_pendiente');
    expect(text).toContain('--dry-run: no escribí nada');
  });

  it('joins with an invite code; a second machine gets its own credentials', async () => {
    const first = await init({ create: 'Equipo', name: 'Ana', server: s.url, yes: true });
    const repo2 = tempDir('pacto-init-repo2-');
    const home2 = tempDir('pacto-init-home2-');
    try {
      gitInit(repo2);
      const res = await runInit(
        { join: first.inviteCode!, name: 'Beto', server: s.url, yes: true },
        {
          cwd: repo2,
          env: { PACTO_HOME: home2, PATH: '' },
          platform: 'win32',
          io: { out: () => undefined, ask: null, color: false },
        },
      );
      expect(res.config?.roomId).toBe(first.config!.roomId);
      expect(getMemberCredential(home2, s.url, res.config!.roomId)?.memberName).toBe('Beto');
      // On Windows the MCP launcher goes through cmd /c.
      const mcp = JSON.parse(readFileSync(join(repo2, '.mcp.json'), 'utf8'));
      expect(mcp.mcpServers.pacto.command).toBe('cmd');
      expect(mcp.mcpServers.pacto.args.slice(0, 2)).toEqual(['/c', 'npx']);
    } finally {
      rmrf(repo2);
      rmrf(home2);
    }
  });

  it('asks interactively and does nothing if the person declines', async () => {
    const declined = await userError(init({ server: s.url }, ['c', 'Sala', 'Ana', 'n']));
    expect(declined.exitCode).toBe(0);
    expect(existsSync(join(repo, '.mcp.json'))).toBe(false);
    const ok = await init({ server: s.url }, ['c', 'Sala', 'Ana', 's']);
    expect(ok.config?.roomName).toBe('Sala');
  });

  it('honors --command for hooks and the MCP server', async () => {
    await init({
      create: 'R',
      name: 'Ana',
      server: s.url,
      yes: true,
      command: 'node "/opt/pacto/cli.js"',
    });
    expect(read('.claude/settings.json')).toContain('node \\"/opt/pacto/cli.js\\" hook stop');
    expect(json('.mcp.json')).toEqual({
      mcpServers: { pacto: { command: 'node', args: ['/opt/pacto/cli.js', 'mcp'] } },
    });
  });

  it('refuses to overwrite a file that is not valid JSON', async () => {
    write(repo, '.claude/settings.json', '{ "hooks": ');
    const err = await userError(init({ create: 'R', name: 'Ana', server: s.url, yes: true }));
    expect(err.message).toContain('.claude/settings.json no es JSON válido');
    expect(read('.claude/settings.json')).toBe('{ "hooks": ');
  });

  it('explains what to do on a joined repo without local credentials, or with a bad code', async () => {
    write(
      repo,
      '.pacto/config.json',
      JSON.stringify({ server: s.url, roomId: 'room_x', roomName: 'Otra' }),
    );
    expect((await userError(init({}))).message).toContain('pacto init --join');
    const bad = await userError(
      init({ join: 'NOPE-NOPE-NOPE', name: 'Eva', server: s.url, yes: true }),
    );
    expect(bad.message).toContain('código de invitación no existe');
  });

  it('requires the missing data when not interactive', async () => {
    expect((await userError(init({ yes: true, server: s.url }))).message).toContain('--create');
    expect((await userError(init({ create: 'R', yes: true, server: s.url }))).message).toContain(
      '--name',
    );
    expect(
      (await userError(init({ create: 'R', name: 'A', yes: true, server: 'ftp://x' }))).message,
    ).toContain('no es válida');
  });

  it('records the origin remote as the repo id without credentials', async () => {
    const { execFileSync } = await import('node:child_process');
    execFileSync(
      'git',
      ['remote', 'add', 'origin', 'https://user:secret@github.com/acme/app.git'],
      { cwd: repo },
    );
    const res = await init({ create: 'R', name: 'Ana', server: s.url, yes: true });
    const anaToken = getMemberCredential(home, s.url, res.config!.roomId)!.token;
    const me = await s.client(anaToken).call('me');
    expect(me.room.repo).toBe('github.com/acme/app');
  });
});
