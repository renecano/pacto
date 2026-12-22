# Pacto

Real-time coordination between a team's AI agents: who is doing what, which interfaces were agreed on and which collisions are coming, **before** the code reaches GitHub.

> Status: under construction. This README grows with every PR. The full version, with the problem and its sources, a demo, measured results and architecture, arrives in PR 4.

## What exists today

- [`packages/protocol`](packages/protocol): the protocol (zod schemas for entities, events, REST and WebSocket), a typed client and a state reducer. Frozen at v1.0.0. See [`docs/protocol.md`](docs/protocol.md).
- [`packages/radar`](packages/radar): symbol extractor using tree-sitter WASM (TS/TSX/JS) with hashes of the normalized signature and body. Only names and hashes leave the machine, never code.
- [`apps/server`](apps/server): Hono + WebSocket server on libSQL (local file in development, Turso in production). Rooms, authentication, tasks, handoffs, questions, change requests with human approval, claims, messages, immutable event log and presence.

## Local development

Requirements: Node 22.12 or higher and pnpm 12. Docker is not needed.

```bash
pnpm install
pnpm test        # tests for all packages
pnpm lint        # eslint + prettier
pnpm typecheck
pnpm --filter @pacto/server dev   # server at http://127.0.0.1:8787
```

The architecture decisions are in [`docs/decisions.md`](docs/decisions.md).

## License

[MIT](LICENSE)
