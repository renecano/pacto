import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { UserError } from '../errors.js';
import { CLI_VERSION, PACKAGE_NAME } from '../version.js';

/**
 * Claude Code and Codex configuration written by `pacto init`, merged into
 * whatever the project already has. Pure functions: they never touch the disk.
 */

export type JsonObject = Record<string, unknown>;

export interface HookSpec {
  event: 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop';
  /** Undefined for events where matchers do not apply (or to match everything). */
  matcher?: string;
  sub: 'session-start' | 'user-prompt-submit' | 'pre-tool-use' | 'post-tool-use' | 'stop';
  /** Seconds. The hook itself gives up much earlier (fail-open). */
  timeout: number;
}

export const EDIT_MATCHER = 'Edit|Write|MultiEdit';
export const MCP_MATCHER = 'mcp__pacto__.*';

export const HOOKS: readonly HookSpec[] = [
  { event: 'SessionStart', sub: 'session-start', timeout: 15 },
  { event: 'UserPromptSubmit', sub: 'user-prompt-submit', timeout: 10 },
  { event: 'PreToolUse', matcher: EDIT_MATCHER, sub: 'pre-tool-use', timeout: 10 },
  { event: 'PreToolUse', matcher: MCP_MATCHER, sub: 'pre-tool-use', timeout: 5 },
  { event: 'PostToolUse', matcher: EDIT_MATCHER, sub: 'post-tool-use', timeout: 10 },
  { event: 'Stop', sub: 'stop', timeout: 10 },
];

/** Codex's hooks: the same subcommands, with Codex's edit tool. */
export const CODEX_PATCH_MATCHER = 'apply_patch';
export const CODEX_HOOKS: readonly HookSpec[] = [
  { event: 'SessionStart', sub: 'session-start', timeout: 15 },
  { event: 'UserPromptSubmit', sub: 'user-prompt-submit', timeout: 10 },
  { event: 'PreToolUse', matcher: CODEX_PATCH_MATCHER, sub: 'pre-tool-use', timeout: 10 },
  { event: 'PreToolUse', matcher: MCP_MATCHER, sub: 'pre-tool-use', timeout: 5 },
  { event: 'PostToolUse', matcher: CODEX_PATCH_MATCHER, sub: 'post-tool-use', timeout: 10 },
  { event: 'Stop', sub: 'stop', timeout: 10 },
];
/** Appended to Codex's hook commands: the hook registers a Codex agent and reads apply_patch. */
export const CODEX_CLIENT_FLAG = '--client codex';

/** Is this hook command one that Pacto installed (any version, any launcher, any client)? */
export function isPactoHookCommand(command: unknown, sub?: string): boolean {
  if (typeof command !== 'string') return false;
  if (!/pacto/i.test(command)) return false;
  const m =
    /\bhook\s+(session-start|user-prompt-submit|pre-tool-use|post-tool-use|stop)(\s+--client\s+[\w-]+)?\s*$/.exec(
      command.trim(),
    );
  return m !== null && (sub === undefined || m[1] === sub);
}

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Merge Pacto's hooks into `.claude/settings.json` content. Keeps every other
 * key, hook and matcher group; replaces previous Pacto hook commands in place
 * (so re-running init is idempotent and upgrades the command).
 */
export function mergeClaudeSettings(existing: unknown, baseCommand: string): JsonObject {
  return mergeHooks(existing, baseCommand, HOOKS, '');
}

/**
 * Merge Pacto's hooks into `.codex/hooks.json` content. Codex reads the same
 * `{ hooks: { Event: [{ matcher, hooks: [{ type, command, timeout }] }] } }`
 * shape, with the same merge rules.
 */
export function mergeCodexHooks(existing: unknown, baseCommand: string): JsonObject {
  return mergeHooks(existing, baseCommand, CODEX_HOOKS, ` ${CODEX_CLIENT_FLAG}`);
}

function mergeHooks(
  existing: unknown,
  baseCommand: string,
  specs: readonly HookSpec[],
  suffix: string,
): JsonObject {
  const settings: JsonObject = isObject(existing) ? structuredClone(existing) : {};
  const hooks: JsonObject = isObject(settings.hooks) ? settings.hooks : {};
  settings.hooks = hooks;

  for (const spec of specs) {
    const command = `${baseCommand} hook ${spec.sub}${suffix}`;
    const groups: unknown[] = Array.isArray(hooks[spec.event])
      ? (hooks[spec.event] as unknown[])
      : [];
    hooks[spec.event] = groups;
    const sameMatcher = (g: unknown) =>
      isObject(g) && (g.matcher ?? undefined) === spec.matcher && Array.isArray(g.hooks);
    let placed = false;
    for (const g of groups) {
      if (!sameMatcher(g)) continue;
      const handlers = (g as JsonObject).hooks as unknown[];
      const kept: unknown[] = [];
      for (const h of handlers) {
        if (isObject(h) && isPactoHookCommand(h.command, spec.sub)) {
          if (!placed) {
            kept.push({ ...h, type: 'command', command, timeout: spec.timeout });
            placed = true;
          }
        } else kept.push(h);
      }
      (g as JsonObject).hooks = kept;
    }
    const shared = placed ? undefined : groups.find(sameMatcher);
    if (shared) {
      // Join the existing group for the same matcher instead of duplicating it.
      ((shared as JsonObject).hooks as unknown[]).push({
        type: 'command',
        command,
        timeout: spec.timeout,
      });
    } else if (!placed) {
      const group: JsonObject = {};
      if (spec.matcher !== undefined) group.matcher = spec.matcher;
      group.hooks = [{ type: 'command', command, timeout: spec.timeout }];
      groups.push(group);
    }
  }
  return settings;
}

/** Remove Pacto's hooks (used to undo, and by tests to prove nothing else changed). */
export function stripPactoHooks(existing: JsonObject): JsonObject {
  const settings = structuredClone(existing);
  if (!isObject(settings.hooks)) return settings;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    const next = groups
      .map((g) =>
        isObject(g) && Array.isArray(g.hooks)
          ? { ...g, hooks: g.hooks.filter((h) => !(isObject(h) && isPactoHookCommand(h.command))) }
          : g,
      )
      .filter((g) => !(isObject(g) && Array.isArray(g.hooks) && g.hooks.length === 0));
    if (next.length) (settings.hooks as JsonObject)[event] = next;
    else delete (settings.hooks as JsonObject)[event];
  }
  if (Object.keys(settings.hooks as JsonObject).length === 0) delete settings.hooks;
  return settings;
}

export interface McpServerEntry {
  command: string;
  args: string[];
}

/** Merge Pacto's MCP server into `.mcp.json` content, keeping other servers. */
export function mergeMcpJson(existing: unknown, entry: McpServerEntry): JsonObject {
  const doc: JsonObject = isObject(existing) ? structuredClone(existing) : {};
  const servers: JsonObject = isObject(doc.mcpServers) ? doc.mcpServers : {};
  const previous = isObject(servers.pacto) ? servers.pacto : {};
  // Keep fields the user added (env, etc.); own command and args.
  servers.pacto = { ...previous, command: entry.command, args: entry.args };
  doc.mcpServers = servers;
  return doc;
}

const PACTO_TABLE_HEADER =
  /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:pacto|"pacto"|'pacto')[ \t]*(?:\.[^\]\r\n]*)?\][ \t]*(?:#.*)?$/;
const ANY_TABLE_HEADER = /^[ \t]*\[/;

/** Structural equality that ignores key order and object prototypes (TOML parsers vary). */
function sameValue(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

function parseTomlOrExplain(text: string, what: string): Record<string, unknown> {
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch {
    throw new UserError(
      `${what} no es TOML válido; corrígelo a mano antes de ejecutar pacto init (no lo sobrescribo).`,
    );
  }
}

/**
 * Variables Codex forwards from its own environment to the pacto MCP server.
 * Codex starts MCP servers with a short allowlist (PATH, HOME...), so without
 * this the server would not see a PACTO_HOME or PACTO_SERVER the person set.
 */
export const CODEX_FORWARDED_ENV = [
  'PACTO_HOME',
  'PACTO_SERVER',
  'PACTO_TOKEN',
  'PACTO_AGENT_LABEL',
  'PACTO_DEBUG',
] as const;

/**
 * Merge Pacto's MCP server into `.codex/config.toml` text. Everything else in
 * the file stays byte for byte; the `[mcp_servers.pacto]` table (and its
 * subtables) is replaced, keeping keys the user added there (other env vars,
 * timeouts). Re-running with the same entry returns the text unchanged.
 */
export function mergeCodexConfig(existing: string | null, entry: McpServerEntry): string {
  const text = existing ?? '';
  const doc = parseTomlOrExplain(text, '.codex/config.toml');
  const servers = isObject(doc.mcp_servers) ? doc.mcp_servers : {};
  const previous = isObject(servers.pacto) ? servers.pacto : {};
  const previousEnv = isObject(previous.env) ? previous.env : {};
  const previousVars = Array.isArray(previous.env_vars)
    ? previous.env_vars.filter((v): v is string => typeof v === 'string')
    : [];
  const pacto: JsonObject = {
    ...previous,
    command: entry.command,
    args: entry.args,
    env: { ...previousEnv, PACTO_AGENT_TOOL: 'codex' },
    env_vars: [...previousVars, ...CODEX_FORWARDED_ENV.filter((v) => !previousVars.includes(v))],
  };
  if (sameValue(previous, pacto)) return text;

  const eolStyle = text.includes('\r\n') ? '\r\n' : '\n';
  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    if (PACTO_TABLE_HEADER.test(line)) skipping = true;
    else if (ANY_TABLE_HEADER.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  const rest = kept.join('\n').replace(/\s+$/, '');
  if (isObject((parseToml(rest) as JsonObject).mcp_servers)) {
    const left = (parseToml(rest) as { mcp_servers: JsonObject }).mcp_servers;
    if ('pacto' in left) {
      throw new UserError(
        '.codex/config.toml define el servidor pacto de una forma que no sé reemplazar (tabla en línea o claves con puntos). Déjalo como tabla [mcp_servers.pacto] o bórralo, y vuelve a ejecutar pacto init.',
      );
    }
  }
  const block = stringifyToml({ mcp_servers: { pacto } }).trim();
  const merged = `${rest ? `${rest}\n\n` : ''}${block}\n`;
  const check = parseToml(merged) as { mcp_servers?: JsonObject };
  if (!sameValue(check.mcp_servers?.pacto, pacto)) {
    throw new UserError('No pude combinar .codex/config.toml de forma segura; edítalo a mano.');
  }
  return eolStyle === '\r\n' ? merged.replace(/\n/g, '\r\n') : merged;
}

/** Minimal quote-aware split of a command line into argv. */
export function splitCommand(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of command.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

/**
 * The MCP server launcher. Claude Code spawns it without a shell, so on
 * Windows `npx`/`pacto` (which are `.cmd` shims) go through `cmd /c`.
 */
export function mcpEntryFor(
  baseCommand: string,
  platform: NodeJS.Platform = process.platform,
): McpServerEntry {
  const argv = [...splitCommand(baseCommand), 'mcp'];
  if (platform === 'win32' && !/\.exe$/i.test(argv[0] ?? '') && argv[0] !== 'node') {
    return { command: 'cmd', args: ['/c', ...argv] };
  }
  return { command: argv[0]!, args: argv.slice(1) };
}

/** Is `name` an executable on PATH? */
export function onPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): boolean {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const exts =
    platform === 'win32'
      ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())]
      : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      try {
        accessSync(join(d, name + ext), platform === 'win32' ? constants.F_OK : constants.X_OK);
        return true;
      } catch {
        // keep looking
      }
    }
  }
  return false;
}

/**
 * How hooks and the MCP server launch Pacto: an explicit override, the
 * installed `pacto` binary, or `npx` pinned to this version.
 */
export function resolveBaseCommand(
  override: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (override && override.trim()) return override.trim();
  if (onPath('pacto', env) && isOurPacto(env)) return 'pacto';
  return `npx -y ${PACKAGE_NAME}@${CLI_VERSION}`;
}

/**
 * The npm name `pacto` belongs to an unrelated project (decision #9), so a
 * `pacto` on PATH is only used if it identifies itself as pacto-agents.
 */
export function isOurPacto(env: NodeJS.ProcessEnv = process.env): boolean {
  const r = spawnSync('pacto', ['--version'], {
    env,
    shell: process.platform === 'win32',
    timeout: 5_000,
    encoding: 'utf8',
    windowsHide: true,
  });
  return r.status === 0 && typeof r.stdout === 'string' && r.stdout.includes(PACKAGE_NAME);
}
