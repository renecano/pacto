import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MockRoom } from './engine';
import { runScenario, seedScenario } from './scenario';
import { startMockServer } from './server';

/**
 * `pnpm --filter @pacto/web mock`: a protocol-faithful Pacto server with an
 * in-memory room and a scripted hackathon, for developing the dashboard
 * without the real server.
 */

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.PACTO_MOCK_PORT ?? '8790' },
    host: { type: 'string', default: process.env.PACTO_MOCK_HOST ?? '127.0.0.1' },
    step: { type: 'string', default: process.env.PACTO_MOCK_STEP_MS ?? '4000' },
    dashboard: {
      type: 'string',
      default: process.env.PACTO_DASHBOARD_URL ?? 'http://localhost:3000',
    },
    'no-script': { type: 'boolean', default: false },
  },
});

const port = Number(values.port);
const stepMs = Number(values.step);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error(`invalid --port ${values.port}`);
if (!Number.isFinite(stepMs) || stepMs < 50)
  throw new Error(`invalid --step ${values.step} (ms, >= 50)`);

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'out');
const staticDir = existsSync(join(outDir, 'index.html')) ? outDir : null;

const room = new MockRoom();
const cast = seedScenario(room);
const server = await startMockServer({ room, port, host: values.host, staticDir });
const scenario = values['no-script']
  ? null
  : runScenario(room, cast, {
      stepMs,
      onStep: (i, label) => console.log(`[mock] paso ${i + 1}: ${label}`),
      onError: (err, label) => console.error(`[mock] falló "${label}":`, err),
    });

const link = (base: string, token: string, withServer: boolean) =>
  `${base.replace(/\/+$/, '')}/#token=${token}${withServer ? `&server=${encodeURIComponent(server.url)}` : ''}`;

console.log(`
Mock de Pacto escuchando en ${server.url}  (protocolo validado en cada respuesta y evento)
Room "${room.state.room.name}" · código de invitación ${room.inviteCode}

Dashboard con \`pnpm --filter @pacto/web dev\`:
  Ana (front, humana):   ${link(values.dashboard, cast.tokens.ana, true)}
  Beto (back, humano):   ${link(values.dashboard, cast.tokens.beto, true)}
  Agente Front (lectura): ${link(values.dashboard, cast.tokens.front, true)}
${
  staticDir
    ? `
Dashboard servido por el mock (build de apps/web/out):
  Ana:  ${link(server.url, cast.tokens.ana, false)}
`
    : ''
}
${scenario ? `Guion: ${scenario.steps.length} pasos, uno cada ${stepMs} ms; después, actividad de fondo.` : 'Guion desactivado (--no-script).'}
Ctrl+C para salir.
`);

const shutdown = async () => {
  scenario?.stop();
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
