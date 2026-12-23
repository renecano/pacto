import { spawn } from 'node:child_process';
import { UserError } from '../errors.js';
import { requireProject } from './status.js';

export const DASHBOARD_VIEWS = [
  'agents',
  'tasks',
  'contracts',
  'alerts',
  'approvals',
  'messages',
] as const;

/**
 * The member's personal dashboard link. The token goes in the URL fragment:
 * browsers never send the fragment to a server, so it reaches no access log,
 * and the dashboard moves it to localStorage and clears it from the address bar.
 */
export function dashboardUrl(server: string, token: string, view?: string): string {
  const base = server.replace(/\/+$/, '');
  return `${base}/#${view ? `/${view}&` : ''}token=${encodeURIComponent(token)}`;
}

export type Opener = (url: string) => Promise<void>;

/**
 * Opens a URL in the default browser without a shell, so nothing in the URL is
 * interpreted (on Windows, `cmd /c start` would treat `&` as a separator).
 */
export const openInBrowser: Opener = (url) => {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
};

export async function dashboardCommand(
  cwd: string,
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  opts: { print?: boolean; view?: string } = {},
  open: Opener = openInBrowser,
): Promise<void> {
  const project = requireProject(cwd, env);
  if (opts.view && !(DASHBOARD_VIEWS as readonly string[]).includes(opts.view)) {
    throw new UserError(
      `Vista desconocida "${opts.view}". Usa una de: ${DASHBOARD_VIEWS.join(', ')}.`,
    );
  }
  const url = dashboardUrl(project.server, project.member.token, opts.view);
  if (opts.print) {
    out(
      'Tu enlace personal al dashboard (lleva tu token: no lo compartas ni lo pegues en un chat):',
    );
    out(url);
    return;
  }
  try {
    await open(url);
  } catch (err) {
    throw new UserError(
      `No pude abrir el navegador (${err instanceof Error ? err.message : String(err)}). Usa \`pacto dashboard --print\` y abre el enlace a mano.`,
    );
  }
  out(
    `Abriendo el dashboard de "${project.config.roomName}" como ${project.member.memberName} en tu navegador.`,
  );
  out('Tu token viaja en el fragmento (#) del enlace: no llega a ningún servidor ni a sus logs.');
}
