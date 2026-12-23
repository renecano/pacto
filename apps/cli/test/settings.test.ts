import { describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { UserError } from '../src/errors.js';
import {
  CODEX_FORWARDED_ENV,
  CODEX_HOOKS,
  HOOKS,
  isPactoHookCommand,
  mcpEntryFor,
  mergeClaudeSettings,
  mergeCodexConfig,
  mergeCodexHooks,
  mergeMcpJson,
  splitCommand,
  stripPactoHooks,
} from '../src/init/settings.js';

const existing = {
  permissions: { allow: ['Bash(pnpm test)'] },
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: './scripts/guard.sh', timeout: 5 }] },
      { matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: 'prettier-check' }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: 'notify-send done' }] }],
    Notification: [{ hooks: [{ type: 'command', command: 'say hi' }] }],
  },
};

describe('mergeClaudeSettings', () => {
  it('adds every Pacto hook with a timeout and keeps all foreign settings and hooks', () => {
    const merged = mergeClaudeSettings(existing, 'pacto');
    expect(merged.permissions).toEqual(existing.permissions);
    // Removing Pacto's hooks gives back exactly what was there.
    expect(stripPactoHooks(merged)).toEqual(existing);
    const hooks = merged.hooks as Record<
      string,
      { matcher?: string; hooks: { command: string; timeout: number }[] }[]
    >;
    for (const spec of HOOKS) {
      const group = hooks[spec.event]!.find((g) => g.matcher === spec.matcher);
      const h = group!.hooks.find((x) => x.command === `pacto hook ${spec.sub}`);
      expect(h, `${spec.event} ${spec.matcher}`).toBeDefined();
      expect(h!.timeout).toBe(spec.timeout);
    }
    // Shares the existing Edit|Write|MultiEdit group instead of duplicating it.
    expect(hooks.PreToolUse!.filter((g) => g.matcher === 'Edit|Write|MultiEdit')).toHaveLength(1);
    expect(hooks.PreToolUse!.find((g) => g.matcher === 'mcp__pacto__.*')).toBeDefined();
  });

  it('is idempotent and upgrades the command in place', () => {
    const once = mergeClaudeSettings(existing, 'npx -y pacto-agents@0.1.0');
    expect(mergeClaudeSettings(once, 'npx -y pacto-agents@0.1.0')).toEqual(once);
    const upgraded = mergeClaudeSettings(once, 'pacto');
    const text = JSON.stringify(upgraded);
    expect(text).not.toContain('pacto-agents@0.1.0');
    expect(text.match(/hook stop/g)).toHaveLength(1);
    expect(stripPactoHooks(upgraded)).toEqual(existing);
  });

  it('starts from an empty or invalid-shaped document', () => {
    for (const start of [undefined, {}, { hooks: 'nope' }, []]) {
      const merged = mergeClaudeSettings(start, 'pacto');
      expect(Object.keys(merged.hooks as object).sort()).toEqual(
        ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit'].sort(),
      );
    }
  });
});

describe('mergeMcpJson', () => {
  it('adds the pacto server and keeps other servers and user env', () => {
    const doc = {
      mcpServers: {
        github: { command: 'gh-mcp', args: [] },
        pacto: { command: 'old', args: ['x'], env: { PACTO_AGENT_LABEL: 'Front' } },
      },
    };
    const merged = mergeMcpJson(doc, { command: 'pacto', args: ['mcp'] });
    expect(merged).toEqual({
      mcpServers: {
        github: { command: 'gh-mcp', args: [] },
        pacto: { command: 'pacto', args: ['mcp'], env: { PACTO_AGENT_LABEL: 'Front' } },
      },
    });
    expect(mergeMcpJson(merged, { command: 'pacto', args: ['mcp'] })).toEqual(merged);
  });
});

describe('launch commands', () => {
  it('wraps npx/.cmd shims with cmd /c on Windows only', () => {
    expect(mcpEntryFor('npx -y pacto-agents@0.1.0', 'win32')).toEqual({
      command: 'cmd',
      args: ['/c', 'npx', '-y', 'pacto-agents@0.1.0', 'mcp'],
    });
    expect(mcpEntryFor('npx -y pacto-agents@0.1.0', 'linux')).toEqual({
      command: 'npx',
      args: ['-y', 'pacto-agents@0.1.0', 'mcp'],
    });
    expect(mcpEntryFor('node "C:/tools/pacto/cli.js"', 'win32')).toEqual({
      command: 'node',
      args: ['C:/tools/pacto/cli.js', 'mcp'],
    });
  });

  it('splits quoted commands', () => {
    expect(splitCommand(`node "/a b/cli.js" --x 'y z' ""`)).toEqual([
      'node',
      '/a b/cli.js',
      '--x',
      'y z',
      '',
    ]);
  });

  it('recognizes only Pacto hook commands', () => {
    expect(isPactoHookCommand('pacto hook stop')).toBe(true);
    expect(isPactoHookCommand('npx -y pacto-agents@1.2.3 hook pre-tool-use', 'pre-tool-use')).toBe(
      true,
    );
    expect(isPactoHookCommand('npx -y pacto-agents@1.2.3 hook pre-tool-use', 'stop')).toBe(false);
    expect(isPactoHookCommand('./my-hook stop')).toBe(false);
    expect(isPactoHookCommand('other hook stop')).toBe(false);
    expect(isPactoHookCommand(42)).toBe(false);
  });
});

describe('mergeCodexHooks', () => {
  const codexExisting = {
    hooks: {
      PreToolUse: [
        {
          matcher: '^Bash$',
          hooks: [{ type: 'command', command: 'python3 policy.py', timeout: 30 }],
        },
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'notify done' }] }],
    },
  };

  it('adds the same hooks with --client codex, on apply_patch and Pacto MCP tools', () => {
    const merged = mergeCodexHooks(codexExisting, 'pacto');
    expect(stripPactoHooks(merged)).toEqual(codexExisting);
    const hooks = merged.hooks as Record<
      string,
      { matcher?: string; hooks: { command: string; timeout: number }[] }[]
    >;
    for (const spec of CODEX_HOOKS) {
      const group = hooks[spec.event]!.find((g) => g.matcher === spec.matcher)!;
      const h = group.hooks.find((x) => isPactoHookCommand(x.command, spec.sub))!;
      expect(h.command).toBe(`pacto hook ${spec.sub} --client codex`);
      expect(h.timeout).toBe(spec.timeout);
    }
    expect(CODEX_HOOKS.map((h) => h.matcher)).toEqual([
      undefined,
      undefined,
      'apply_patch',
      'mcp__pacto__.*',
      'apply_patch',
      undefined,
    ]);
    // Idempotent, and an upgrade replaces the command in place.
    expect(mergeCodexHooks(merged, 'pacto')).toEqual(merged);
    const upgraded = mergeCodexHooks(merged, 'npx -y pacto-agents@9.9.9');
    expect(JSON.stringify(upgraded)).not.toContain('"pacto hook');
    expect(stripPactoHooks(upgraded)).toEqual(codexExisting);
  });

  it('recognizes Codex hook commands as Pacto commands', () => {
    expect(isPactoHookCommand('pacto hook stop --client codex', 'stop')).toBe(true);
    expect(isPactoHookCommand('npx -y pacto-agents@0.1.0 hook pre-tool-use --client codex')).toBe(
      true,
    );
    expect(isPactoHookCommand('pacto hook stop --client codex && rm -rf /')).toBe(false);
  });
});

describe('mergeCodexConfig', () => {
  const entry = { command: 'npx', args: ['-y', 'pacto-agents@0.1.0', 'mcp'] };

  it('writes the pacto server, as a Codex agent, into a new file', () => {
    const text = mergeCodexConfig(null, entry);
    expect(parseToml(text)).toEqual({
      mcp_servers: {
        pacto: {
          command: 'npx',
          args: ['-y', 'pacto-agents@0.1.0', 'mcp'],
          env: { PACTO_AGENT_TOOL: 'codex' },
          env_vars: [...CODEX_FORWARDED_ENV],
        },
      },
    });
  });

  it('keeps everything else byte for byte, and the keys the user added to pacto', () => {
    const before = [
      '# Proyecto',
      'model = "gpt-5.5-codex"',
      '',
      '[mcp_servers.github]',
      'command = "gh-mcp"',
      '',
      '[mcp_servers.pacto]',
      'command = "pacto"',
      'args = ["mcp"]',
      'startup_timeout_sec = 20',
      'env_vars = ["HTTPS_PROXY", "PACTO_HOME"]',
      '',
      '[mcp_servers.pacto.env]',
      'PACTO_AGENT_LABEL = "Back (Codex)"',
      '',
      '[profiles.fast]',
      'model = "gpt-5.5-mini"',
      '',
    ].join('\n');
    const text = mergeCodexConfig(before, entry);
    expect(text.startsWith('# Proyecto\nmodel = "gpt-5.5-codex"\n\n[mcp_servers.github]')).toBe(
      true,
    );
    expect(text).toContain('[profiles.fast]\nmodel = "gpt-5.5-mini"');
    const doc = parseToml(text) as {
      mcp_servers: Record<string, Record<string, unknown>>;
      profiles: unknown;
    };
    expect(doc.mcp_servers.github).toEqual({ command: 'gh-mcp' });
    expect(doc.profiles).toEqual({ fast: { model: 'gpt-5.5-mini' } });
    expect(doc.mcp_servers.pacto).toEqual({
      command: 'npx',
      args: ['-y', 'pacto-agents@0.1.0', 'mcp'],
      startup_timeout_sec: 20,
      env: { PACTO_AGENT_LABEL: 'Back (Codex)', PACTO_AGENT_TOOL: 'codex' },
      // The user's list first, Pacto's missing ones appended, no duplicates.
      env_vars: [
        'HTTPS_PROXY',
        'PACTO_HOME',
        'PACTO_SERVER',
        'PACTO_TOKEN',
        'PACTO_AGENT_LABEL',
        'PACTO_DEBUG',
      ],
    });
    // Running again changes nothing.
    expect(mergeCodexConfig(text, entry)).toBe(text);
  });

  it('keeps CRLF line endings', () => {
    const text = mergeCodexConfig('model = "x"\r\n', entry);
    expect(text).toContain('\r\n[mcp_servers.pacto]\r\n');
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('refuses invalid TOML, and a pacto server it cannot replace safely', () => {
    expect(() => mergeCodexConfig('model = = 1', entry)).toThrow(UserError);
    expect(() => mergeCodexConfig('mcp_servers = { pacto = { command = "x" } }\n', entry)).toThrow(
      /no sé reemplazar/,
    );
  });
});
