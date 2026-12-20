import { loadConfig } from './config.js';
import { startServer } from './server.js';
import { VERSION } from './version.js';

const config = loadConfig();
const server = await startServer({
  databaseUrl: config.databaseUrl,
  databaseAuthToken: config.databaseAuthToken,
  port: config.port,
  host: config.host,
  staticDir: config.staticDir,
  validateResponses: !config.production,
  version: VERSION,
});
console.log(`[pacto] server ${VERSION} on ${config.host}:${server.port}`);
console.log(`[pacto] database ${config.databaseUrl.replace(/\/\/.*@/, '//***@')}`);
console.log(`[pacto] dashboard ${config.staticDir ?? '(not built; API only)'}`);

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (closing) return;
    closing = true;
    console.log(`[pacto] ${sig}: shutting down`);
    server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
