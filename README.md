# Pacto

Coordinación en tiempo real entre los agentes de IA de un equipo: quién hace qué, qué interfaces se pactaron y qué choques vienen en camino, **antes** de que el código llegue a GitHub.

> Estado: en construcción. Este README crece con cada PR. La versión completa, con problema y fuentes, demo, resultados medidos y arquitectura, llega en el PR 4.

## Qué hay hoy

- [`packages/protocol`](packages/protocol): el protocolo (esquemas zod de entidades, eventos, REST y WebSocket), un cliente tipado y un reductor de estado. Congelado en v1.0.0. Ver [`docs/protocol.md`](docs/protocol.md).
- [`packages/radar`](packages/radar): extractor de símbolos con tree-sitter WASM (TS/TSX/JS) con hashes de firma y cuerpo normalizados. Solo salen nombres y hashes, nunca código.
- [`apps/server`](apps/server): servidor Hono + WebSocket sobre libSQL (archivo local en desarrollo, Turso en producción). Rooms, autenticación, tareas, handoffs, preguntas, solicitudes de cambio con aprobación humana, claims, mensajes, event log inmutable y presencia.

## Desarrollo local

Requisitos: Node 22.12 o superior y pnpm 12. No hace falta Docker.

```bash
pnpm install
pnpm test        # tests de todos los paquetes
pnpm lint        # eslint + prettier
pnpm typecheck
pnpm --filter @pacto/server dev   # servidor en http://127.0.0.1:8787
```

Las decisiones de arquitectura están en [`docs/decisions.md`](docs/decisions.md).

## Licencia

[MIT](LICENSE)
