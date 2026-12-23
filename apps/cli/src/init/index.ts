import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { PactoApiError, PactoClient } from '@pacto/protocol';
import { git, gitTopLevel } from '../daemon/git.js';
import { UserError } from '../errors.js';
import { configPath, readRepoConfig, type RepoConfig } from '../project.js';
import { getMemberCredential, normalizeServer, pactoHome, saveMemberCredential } from '../store.js';
import {
  mcpEntryFor,
  mergeClaudeSettings,
  mergeCodexConfig,
  mergeCodexHooks,
  mergeMcpJson,
  resolveBaseCommand,
  type JsonObject,
} from './settings.js';

/** The AI tools `pacto init` can configure in a repo. */
export const INIT_TOOLS = ['claude-code', 'codex'] as const;
export type InitTool = (typeof INIT_TOOLS)[number];

/** `--tools claude-code,codex` → the list, or a clear error. */
export function parseTools(value: string | undefined): InitTool[] {
  if (value === undefined) return [...INIT_TOOLS];
  const tools = value
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .map((t) => (t === 'claude' ? 'claude-code' : t));
  const unknown = tools.filter((t) => !(INIT_TOOLS as readonly string[]).includes(t));
  if (unknown.length > 0 || tools.length === 0) {
    throw new UserError(
      `--tools acepta ${INIT_TOOLS.join(', ')} (separadas por comas); recibí: ${value}`,
    );
  }
  return [...new Set(tools)] as InitTool[];
}

export interface InitOptions {
  create?: string;
  join?: string;
  name?: string;
  server?: string;
  yes?: boolean;
  dryRun?: boolean;
  command?: string;
  /** Tools to configure; by default all of INIT_TOOLS. */
  tools?: InitTool[];
}

export interface InitIO {
  out: (text: string) => void;
  /** Null when stdin is not interactive. */
  ask: ((question: string) => Promise<string>) | null;
  color: boolean;
}

export interface InitDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  io: InitIO;
  platform?: NodeJS.Platform;
}

export interface PlannedFile {
  path: string;
  before: string | null;
  after: string;
}

export const DEFAULT_SERVER = 'http://localhost:8787';
const ROOM_PLACEHOLDER = 'room_pendiente';

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function parseJson(path: string, text: string | null): unknown {
  if (text === null || text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UserError(
      `${path} no es JSON válido; corrígelo a mano antes de ejecutar pacto init (no lo sobrescribo).`,
    );
  }
}

function eol(text: string | null): string {
  return text && text.includes('\r\n') ? '\r\n' : '\n';
}

function render(obj: JsonObject, like: string | null): string {
  const s = `${JSON.stringify(obj, null, 2)}\n`;
  return eol(like) === '\r\n' ? s.replace(/\n/g, '\r\n') : s;
}

/** Unified diff of a planned file, colorized for terminals. */
export function unifiedDiff(
  rel: string,
  before: string | null,
  after: string,
  color: boolean,
): string {
  const patch = createTwoFilesPatch(
    before === null ? '/dev/null' : `a/${rel}`,
    `b/${rel}`,
    (before ?? '').replace(/\r\n/g, '\n'),
    after.replace(/\r\n/g, '\n'),
    undefined,
    undefined,
    { context: 3 },
  );
  const lines = patch.split('\n').filter((l) => !l.startsWith('====='));
  if (!color) return lines.join('\n');
  return lines
    .map((l) =>
      l.startsWith('+') && !l.startsWith('+++')
        ? `\x1b[32m${l}\x1b[0m`
        : l.startsWith('-') && !l.startsWith('---')
          ? `\x1b[31m${l}\x1b[0m`
          : l.startsWith('@@')
            ? `\x1b[36m${l}\x1b[0m`
            : l,
    )
    .join('\n');
}

/** Repo identifier from the `origin` remote, without credentials, e.g. `github.com/acme/app`. */
export async function repoIdentifier(root: string): Promise<string | null> {
  try {
    const url = (await git(root, ['remote', 'get-url', 'origin'])).toString('utf8').trim();
    const ssh = /^[^@\s]+@([^:\s]+):(.+?)(\.git)?$/.exec(url);
    if (ssh) return `${ssh[1]}/${ssh[2]}`.slice(0, 300);
    const u = new URL(url);
    return `${u.host}${u.pathname.replace(/\.git$/, '')}`.slice(0, 300);
  } catch {
    return null;
  }
}

/**
 * Plan the files init manages: `.pacto/config.json`, plus each tool's MCP
 * server and hooks (Claude Code: `.mcp.json`, `.claude/settings.json`; Codex:
 * `.codex/config.toml`, `.codex/hooks.json`). Pure apart from reading the
 * current files.
 */
export function planFiles(
  root: string,
  config: RepoConfig,
  baseCommand: string,
  platform: NodeJS.Platform,
  tools: readonly InitTool[] = INIT_TOOLS,
): PlannedFile[] {
  const cfgPath = configPath(root);
  const cfgBefore = readText(cfgPath);
  const mcpEntry = mcpEntryFor(baseCommand, platform);
  const files: PlannedFile[] = [
    {
      path: cfgPath,
      before: cfgBefore,
      after: render(
        { server: config.server, roomId: config.roomId, roomName: config.roomName },
        cfgBefore,
      ),
    },
  ];
  if (tools.includes('claude-code')) {
    const mcpPath = join(root, '.mcp.json');
    const settingsPath = join(root, '.claude', 'settings.json');
    const mcpBefore = readText(mcpPath);
    const settingsBefore = readText(settingsPath);
    files.push(
      {
        path: mcpPath,
        before: mcpBefore,
        after: render(mergeMcpJson(parseJson('.mcp.json', mcpBefore), mcpEntry), mcpBefore),
      },
      {
        path: settingsPath,
        before: settingsBefore,
        after: render(
          mergeClaudeSettings(parseJson('.claude/settings.json', settingsBefore), baseCommand),
          settingsBefore,
        ),
      },
    );
  }
  if (tools.includes('codex')) {
    const configTomlPath = join(root, '.codex', 'config.toml');
    const hooksPath = join(root, '.codex', 'hooks.json');
    const configBefore = readText(configTomlPath);
    const hooksBefore = readText(hooksPath);
    files.push(
      {
        path: configTomlPath,
        before: configBefore,
        after: mergeCodexConfig(configBefore, mcpEntry),
      },
      {
        path: hooksPath,
        before: hooksBefore,
        after: render(
          mergeCodexHooks(parseJson('.codex/hooks.json', hooksBefore), baseCommand),
          hooksBefore,
        ),
      },
    );
  }
  return files;
}

async function askRequired(io: InitIO, question: string, fallback?: string): Promise<string> {
  if (!io.ask)
    throw new UserError(
      `Falta un dato: ${question} (usa las opciones del comando o ejecútalo en una terminal interactiva).`,
    );
  for (let i = 0; i < 3; i++) {
    const answer = (await io.ask(`${question}${fallback ? ` [${fallback}]` : ''}: `)).trim();
    if (answer) return answer;
    if (fallback) return fallback;
  }
  throw new UserError(`Sin respuesta para: ${question}`);
}

async function confirm(io: InitIO, question: string): Promise<boolean> {
  if (!io.ask) return false;
  const a = (await io.ask(`${question} [s/N]: `)).trim().toLowerCase();
  return a === 's' || a === 'si' || a === 'sí' || a === 'y' || a === 'yes';
}

function explainApiError(err: unknown, server: string): never {
  if (err instanceof PactoApiError) {
    if (err.code === 'network')
      throw new UserError(
        `No pude conectar con el servidor de Pacto en ${server}. ¿Es la URL correcta y está encendido?`,
      );
    if (err.code === 'not_found')
      throw new UserError(
        'El código de invitación no existe. Pídele uno nuevo a quien creó la room.',
      );
    if (err.code === 'rate_limited')
      throw new UserError('Demasiados intentos seguidos. Espera un minuto y reintenta.');
    if (err.code === 'bad_request') throw new UserError(`Datos inválidos: ${err.message}`);
    throw new UserError(`El servidor respondió ${err.status} (${err.code}): ${err.message}`);
  }
  throw err;
}

export interface InitResult {
  root: string;
  config: RepoConfig | null;
  wrote: string[];
  inviteCode: string | null;
}

/**
 * `pacto init`: join this repo to a room and configure Claude Code for it.
 * Shows a diff of every file before writing and asks for confirmation
 * (unless `--yes`); `--dry-run` only shows the diffs and contacts nobody.
 */
export async function runInit(opts: InitOptions, deps: InitDeps): Promise<InitResult> {
  const { io, env } = deps;
  const platform = deps.platform ?? process.platform;
  const root = (await gitTopLevel(deps.cwd)) ?? deps.cwd;
  const home = pactoHome(env);
  const existing = readRepoConfig(root);
  if (opts.create && opts.join) throw new UserError('Usa --create o --join, no ambos.');

  let mode: 'create' | 'join' | 'reuse';
  if (opts.create) mode = 'create';
  else if (opts.join) mode = 'join';
  else if (existing) mode = 'reuse';
  else if (io.ask && !opts.yes) {
    const a = (
      await askRequired(io, '¿Crear una room nueva (c) o unirte con un código de invitación (u)?')
    ).toLowerCase();
    mode = a.startsWith('u') || a.startsWith('j') ? 'join' : 'create';
  } else {
    throw new UserError('Indica --create <nombre de la room> o --join <código de invitación>.');
  }

  if (existing && mode !== 'reuse' && !opts.yes && !opts.dryRun) {
    const ok = await confirm(
      io,
      `Este repo ya está unido a la room "${existing.roomName}". ¿Cambiarlo?`,
    );
    if (!ok) throw new UserError('Cancelado: no cambié nada.', 0);
  }

  const server = normalizeServer(
    opts.server ||
      env.PACTO_SERVER ||
      existing?.server ||
      (io.ask && !opts.yes
        ? await askRequired(io, 'URL del servidor de Pacto', DEFAULT_SERVER)
        : ''),
  );
  if (!server)
    throw new UserError('Indica el servidor con --server <url> (o la variable PACTO_SERVER).');
  try {
    const u = new URL(server);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
  } catch {
    throw new UserError(`La URL del servidor no es válida: ${server}`);
  }

  let roomName = existing?.roomName ?? '';
  let name = opts.name ?? '';
  if (mode === 'create') roomName = opts.create ?? (await askRequired(io, 'Nombre de la room'));
  const code =
    mode === 'join' ? (opts.join ?? (await askRequired(io, 'Código de invitación'))) : '';
  if (mode !== 'reuse' && !name) {
    name = opts.yes ? '' : await askRequired(io, 'Tu nombre (como te verá el equipo)');
    if (!name) throw new UserError('Indica tu nombre con --name <nombre>.');
  }
  if (
    mode === 'reuse' &&
    existing &&
    !getMemberCredential(home, server, existing.roomId) &&
    !env.PACTO_TOKEN
  ) {
    throw new UserError(
      `Este repo está unido a la room "${existing.roomName}", pero en esta máquina no tienes credenciales. Ejecuta \`pacto init --join <código de invitación> --name <tu nombre>\`.`,
    );
  }

  const baseCommand = resolveBaseCommand(opts.command, env);
  const provisional: RepoConfig = {
    server,
    roomId: mode === 'reuse' && existing ? existing.roomId : ROOM_PLACEHOLDER,
    roomName: mode === 'join' ? (existing?.roomName ?? '(la room del código)') : roomName,
  };
  const tools = opts.tools ?? [...INIT_TOOLS];
  const preview = planFiles(root, provisional, baseCommand, platform, tools);
  const changed = preview.filter((f) => f.before !== f.after);
  io.out(`Repo: ${root}`);
  io.out(`Servidor: ${server}`);
  io.out(`Comando de los hooks y del servidor MCP: ${baseCommand}`);
  if (changed.length === 0 && mode === 'reuse') {
    io.out('Todo está al día: no hay cambios que escribir.');
    return { root, config: existing, wrote: [], inviteCode: null };
  }
  for (const f of preview) {
    const rel = relative(root, f.path).split('\\').join('/');
    if (f.before === f.after) {
      io.out(`\n${rel}: sin cambios.`);
      continue;
    }
    io.out(`\n${unifiedDiff(rel, f.before, f.after, io.color)}`);
  }
  if (provisional.roomId === ROOM_PLACEHOLDER) {
    io.out(
      `\n(El id real de la room reemplaza "${ROOM_PLACEHOLDER}" al ${mode === 'create' ? 'crearla' : 'unirte'}.)`,
    );
  }
  if (opts.dryRun) {
    io.out('\n--dry-run: no escribí nada ni contacté al servidor.');
    return { root, config: null, wrote: [], inviteCode: null };
  }
  if (!opts.yes) {
    const ok = await confirm(io, '\n¿Aplico estos cambios?');
    if (!ok) throw new UserError('Cancelado: no cambié nada.', 0);
  }

  // Network step: only after the person agreed.
  const anon = new PactoClient({ baseUrl: server, timeoutMs: 15_000 });
  let config: RepoConfig;
  let inviteCode: string | null = null;
  try {
    if (mode === 'create') {
      const res = await anon.call('createRoom', {
        body: { name: roomName, ownerName: name, repo: await repoIdentifier(root) },
      });
      config = { server, roomId: res.room.id, roomName: res.room.name };
      inviteCode = res.inviteCode;
      saveMemberCredential(home, {
        server,
        roomId: res.room.id,
        roomName: res.room.name,
        memberId: res.member.id,
        memberName: res.member.name,
        token: res.memberToken,
        savedAt: Date.now(),
      });
    } else if (mode === 'join') {
      const res = await anon.call('joinRoom', { body: { inviteCode: code.trim(), name } });
      config = { server, roomId: res.room.id, roomName: res.room.name };
      saveMemberCredential(home, {
        server,
        roomId: res.room.id,
        roomName: res.room.name,
        memberId: res.member.id,
        memberName: res.member.name,
        token: res.memberToken,
        savedAt: Date.now(),
      });
    } else {
      config = existing!;
    }
  } catch (err) {
    explainApiError(err, server);
  }

  const final = planFiles(root, config, baseCommand, platform, tools);
  const wrote: string[] = [];
  for (const f of final) {
    if (f.before === f.after) continue;
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.after);
    wrote.push(f.path);
  }

  io.out('');
  io.out(`Listo: este repo está unido a la room "${config.roomName}" (${config.roomId}).`);
  if (inviteCode) {
    io.out(`Código de invitación para tu equipo: ${inviteCode}`);
    io.out(
      `  Cada integrante, en su copia del repo: pacto init --join ${inviteCode} --name <su nombre> --server ${server}`,
    );
  }
  io.out(
    'Tus credenciales quedaron fuera del repo, en tu carpeta de usuario. Nunca subas tokens a git.',
  );
  const shared = ['.pacto/config.json'];
  if (tools.includes('claude-code')) shared.push('.mcp.json', '.claude/settings.json');
  if (tools.includes('codex')) shared.push('.codex/config.toml', '.codex/hooks.json');
  io.out('Siguientes pasos:');
  io.out(`  1. Haz commit de ${shared.join(', ')} para que el equipo comparta la configuración.`);
  let step = 2;
  if (tools.includes('claude-code')) {
    io.out(
      `  ${step++}. Claude Code: al abrirlo en este repo te pedirá aprobar el servidor MCP "pacto" de .mcp.json. Acéptalo.`,
    );
    io.out(
      '     Si lo rechazaste antes, ejecuta `claude mcp reset-project-choices` y vuelve a abrirlo.',
    );
  }
  if (tools.includes('codex')) {
    io.out(
      `  ${step++}. Codex: confía en este proyecto cuando te lo pregunte (sin eso no lee .codex/) y aprueba los hooks de Pacto en /hooks.`,
    );
  }
  io.out(`  ${step++}. Deja corriendo el radar en otra terminal: pacto daemon`);
  io.out(`  ${step}. Abre tu dashboard (${server}) ya conectado como tú: pacto dashboard`);
  return { root, config, wrote, inviteCode };
}
