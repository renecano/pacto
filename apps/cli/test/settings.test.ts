import { describe, expect, it } from 'vitest';
import {
  HOOKS,
  isPactoHookCommand,
  mcpEntryFor,
  mergeClaudeSettings,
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
