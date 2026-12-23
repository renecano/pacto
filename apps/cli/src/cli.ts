import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Command, Option } from 'commander';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PactoApiError } from '@pacto/protocol';
import { DASHBOARD_VIEWS, dashboardCommand } from './commands/dashboard.js';
import { statusCommand, requireProject, whoamiCommand } from './commands/status.js';
import { startDaemon } from './daemon/index.js';
import { UserError, redactTokens } from './errors.js';
import {
  HOOK_EVENTS,
  defaultHookDeps,
  hookJson,
  hookLogLine,
  isHookClient,
  isHookEvent,
  runHook,
} from './hooks/index.js';
import { parseTools, runInit } from './init/index.js';
import { createMcpServer } from './mcp/server.js';
import { loadProject, projectStartDir } from './project.js';
import { CLI_VERSION, PACKAGE_NAME } from './version.js';

const out = (s: string) => process.stdout.write(`${s}\n`);

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * End a hook run. We do NOT call process.exit(): on Windows, exiting while V8
 * still has background WebAssembly compile jobs (tree-sitter) aborts the
 * process in libuv (`!(handle->flags & UV_HANDLE_CLOSING)`). Letting the
 * event loop drain is clean and fast because every timer we own is unref'd.
 */
function finish(text: string | null, code = 0): void {
  process.exitCode = code;
  if (text !== null) process.stdout.write(text);
}

/**
 * Let the event loop drain (see finish) and only force the exit if something
 * still holds it after a grace period.
 */
function exitSoon(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 3_000).unref();
}

function fail(err: unknown): void {
  if (err instanceof UserError) {
    if (err.message)
      (err.exitCode === 0 ? out : (s: string) => process.stderr.write(`${s}\n`))(err.message);
    return exitSoon(err.exitCode);
  }
  if (err instanceof PactoApiError && err.code === 'network') {
    process.stderr.write(`No pude contactar al servidor de Pacto: ${redactTokens(err.message)}\n`);
    return exitSoon(1);
  }
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${redactTokens(msg)}\n`);
  if (process.env.PACTO_DEBUG && err instanceof Error && err.stack) {
    process.stderr.write(`${redactTokens(err.stack)}\n`);
  }
  exitSoon(1);
}

const program = new Command();
program
  .name('pacto')
  .description(
    'Coordina en tiempo real a los agentes de IA de tu equipo: tareas, reservas, contratos y radar de conflictos antes de llegar a GitHub.',
  )
  .version(`${PACKAGE_NAME} ${CLI_VERSION}`, '-v, --version', 'muestra la versión')
  .helpOption('-h, --help', 'muestra la ayuda')
  .helpCommand('help [comando]', 'muestra la ayuda de un comando')
  .showHelpAfterError();

program
  .command('init')
  .description('une este repo a una room y configura Claude Code y Codex (servidor MCP y hooks)')
  .option('--create <room>', 'crea una room nueva con este nombre')
  .option('--join <código>', 'únete a una room con un código de invitación')
  .option('--name <nombre>', 'tu nombre, como te verá el equipo')
  .option('--server <url>', 'URL del servidor de Pacto')
  .option(
    '--command <cmd>',
    'comando para lanzar Pacto desde los hooks y el MCP (por defecto: pacto o npx)',
  )
  .option(
    '--tools <lista>',
    'herramientas que configurar, separadas por comas: claude-code, codex (por defecto, las dos)',
  )
  .option('-y, --yes', 'no preguntes: aplica los cambios')
  .option('--dry-run', 'solo muestra los cambios; no escribe ni contacta al servidor')
  .action(
    async (opts: {
      create?: string;
      join?: string;
      name?: string;
      server?: string;
      command?: string;
      tools?: string;
      yes?: boolean;
      dryRun?: boolean;
    }) => {
      const interactive = process.stdin.isTTY === true && !opts.yes;
      const rl = interactive
        ? createInterface({ input: process.stdin, output: process.stdout })
        : null;
      try {
        await runInit(
          { ...opts, tools: parseTools(opts.tools) },
          {
            cwd: process.cwd(),
            env: process.env,
            io: {
              out,
              ask: rl ? (q) => rl.question(q) : null,
              color: process.stdout.isTTY === true && !process.env.NO_COLOR,
            },
          },
        );
      } finally {
        rl?.close();
      }
    },
  );

program
  .command('hook')
  .description('ejecuta un hook de Claude Code o de Codex (lee el JSON del hook por stdin)')
  .argument('<evento>', `evento del hook: ${Object.keys(HOOK_EVENTS).join(', ')}`)
  .option('--client <herramienta>', 'quién lanza el hook: claude-code (por defecto) o codex')
  .action(async (event: string, opts: { client?: string }) => {
    // Fail-open: whatever happens, exit 0 so the user's work is never blocked.
    try {
      if (!isHookEvent(event)) return finish(null);
      const client = opts.client && isHookClient(opts.client) ? opts.client : 'claude-code';
      const stdin = await readStdin();
      const result = await runHook(event, stdin, defaultHookDeps(process.env, client));
      if (process.env.PACTO_HOOK_LOG) {
        try {
          appendFileSync(process.env.PACTO_HOOK_LOG, hookLogLine(event, client, stdin, result));
        } catch {
          // a log that cannot be written never blocks the hook
        }
      }
      finish(result ? `${redactTokens(hookJson(result))}\n` : null);
    } catch {
      finish(
        `${hookJson({ systemMessage: 'Pacto: error interno del hook; sigo sin coordinación.' })}\n`,
      );
    }
  });

program
  .command('mcp')
  .description('servidor MCP por stdio (lo lanza tu herramienta de IA, no tú)')
  .option('--project <dir>', 'raíz del repo, si tu herramienta no lanza el servidor desde ahí')
  .action(async (opts: { project?: string }) => {
    const env = process.env;
    const project = loadProject(opts.project ?? projectStartDir(env), env);
    const server = createMcpServer({ project, env, timeoutMs: 10_000 });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    const shutdown = () => {
      void server.close().finally(() => exitSoon(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.stdin.on('close', shutdown);
  });

program
  .command('daemon')
  .description('radar: vigila tus cambios sin commit y avisa de choques con el equipo')
  .addOption(
    new Option('--debounce <ms>', 'espera tras el último cambio antes de analizar').default('400'),
  )
  .action(async (opts: { debounce: string }) => {
    const project = requireProject(process.cwd(), process.env);
    const debounceMs = Math.max(50, Number(opts.debounce) || 400);
    out(`Pacto radar · ${project.repoRoot}`);
    out('Solo salen rutas, nombres de símbolos y hashes: nunca el contenido de tus archivos.');
    const daemon = await startDaemon({
      project,
      log: out,
      debounceMs,
      onFatal: () => {
        void daemon.stop().finally(() => exitSoon(1));
      },
    });
    let stopping = false;
    const stop = (sig: string) => {
      if (stopping) return;
      stopping = true;
      out(`${sig}: cerrando el radar…`);
      daemon.stop().then(
        () => exitSoon(0),
        () => exitSoon(1),
      );
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
    await daemon.ready;
  });

program
  .command('status')
  .description('resumen de la room: equipo, tareas, reservas, contratos, alertas y pendientes')
  .action(() => statusCommand(process.cwd(), process.env, out));

program
  .command('dashboard')
  .description('abre tu dashboard en el navegador, ya conectado como tú')
  .addOption(new Option('--view <vista>', 'vista inicial').choices([...DASHBOARD_VIEWS]))
  .option('--print', 'muestra tu enlace personal en vez de abrirlo (lleva tu token)')
  .action((opts: { view?: string; print?: boolean }) =>
    dashboardCommand(process.cwd(), process.env, out, opts),
  );

program
  .command('whoami')
  .description('quién eres en la room de este repo')
  .action(() => whoamiCommand(process.cwd(), process.env, out));

program.parseAsync(process.argv).catch(fail);
