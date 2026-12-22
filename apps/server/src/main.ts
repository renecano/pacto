import { loadConfig } from './config.js';
import { contractsRadarModule } from './modules/contracts-radar.js';
import { loadExtractor } from './radar/extractor.js';
import { startServer } from './server.js';
import { VERSION } from './version.js';

const config = loadConfig();
// Fail at boot, not on the first contract, if the tree-sitter grammars are missing.
await loadExtractor();
const server = await startServer({
  databaseUrl: config.databaseUrl,
  databaseAuthToken: config.databaseAuthToken,
  port: config.port,
  host: config.host,
  staticDir: config.staticDir,
  validateResponses: !config.production,
  version: VERSION,
  modules: [contractsRadarModule],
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
