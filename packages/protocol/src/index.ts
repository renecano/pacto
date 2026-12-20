/**
 * @pacto/protocol: the contract between the Pacto server, CLI and dashboard.
 *
 * Frozen at PROTOCOL_VERSION. Any change after the freeze is made on purpose,
 * in its own commit, bumping this version and explaining why.
 */
export const PROTOCOL_VERSION = '1.0.0';

export * from './primitives.js';
export * from './entities.js';
export * from './events.js';
export * from './api.js';
export * from './ws.js';
export * from './routes.js';
export * from './client.js';
export * from './security.js';
export * from './claims.js';
export * from './state.js';
