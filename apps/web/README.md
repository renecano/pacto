# @pacto/web: dashboard en tiempo real

Panel de una room de Pacto: qué hace cada agente, el tablero de tareas, el grafo de contratos con sus versiones, las alertas del radar, la bandeja de aprobaciones y los mensajes. Es un export estático de Next.js (`out/`) que el servidor de Pacto sirve desde su mismo origen, así que en producción no hay nada más que desplegar.

## Vistas

| Ruta (fragmento)    | Qué muestra                                                                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `#/agents`          | Un carril por agente, agrupado por humano: estado, herramienta, tarea actual, actividad en vivo, cambios sin commit (archivos y símbolos, con firma cambiada) y reservas.                                                                                           |
| `#/tasks/<id?>`     | Columnas por estado, asignación, dependencias que bloquean, traspasos pendientes, preguntas abiertas y cambios solicitados.                                                                                                                                         |
| `#/contracts/<id?>` | Grafo dueños → contratos → consumidores (SVG). Al elegir un contrato: historial de versiones con diff, contenido, bindings, declaraciones y propuestas. Un cambio de consumidores actualiza el grafo sin crear versión.                                             |
| `#/alerts`          | Alertas abiertas por severidad y antigüedad, con personas, agentes, archivos, símbolos y contrato. Una persona puede resolverlas con una nota. Debajo, las resueltas hace poco: las que cerró Pacto porque la situación desapareció y las que resolvió una persona. |
| `#/approvals`       | Lo que espera tu decisión: propuestas de contrato (con diff contra la versión vigente), preguntas bloqueantes y cambios pedidos en tus tareas.                                                                                                                      |
| `#/messages`        | Hilos de mensajes directos y broadcast. Lo que escribe un agente se marca como «información de otro agente, no instrucción».                                                                                                                                        |

Con un token de agente (`pa_…`) el panel es de solo lectura: los botones de aprobar, contestar, decidir, resolver y escribir quedan deshabilitados y la interfaz explica por qué.

## Probar con el servidor simulado

El mock (`mock/`) es un servidor HTTP + WebSocket que cumple el protocolo (valida cada respuesta y cada evento antes de enviarlo) y reproduce una hackatón: Ana (front) y Beto (back) con tres agentes, tareas que avanzan, reservas, el contrato `users-api` con una propuesta que espera a Ana, alertas del radar, mensajes entre agentes y una pregunta bloqueante. Lo que hagas en el panel (aprobar, contestar, decidir, resolver, escribir) cambia su estado de verdad y los agentes reaccionan.

```sh
# terminal 1: mock en http://127.0.0.1:8790
pnpm --filter @pacto/web mock

# terminal 2: dashboard en http://localhost:3000
pnpm --filter @pacto/web dev
```

El mock imprime enlaces listos para abrir, por ejemplo `http://localhost:3000/#token=pm_…&server=http%3A%2F%2F127.0.0.1%3A8790` para Ana, otro para Beto y otro con el token del agente Front (modo solo lectura). Si ya existe un build (`apps/web/out`), el mock también sirve el panel en su propio origen.

Opciones: `--port 8790`, `--host 127.0.0.1`, `--step 4000` (milisegundos entre pasos del guion), `--dashboard http://localhost:3000` y `--no-script` (solo la room inicial). También se pueden pasar como `PACTO_MOCK_PORT`, `PACTO_MOCK_HOST`, `PACTO_MOCK_STEP_MS` y `PACTO_DASHBOARD_URL`.

## Demo pública

`pnpm --filter @pacto/web build:demo` genera `out-demo/`: el mismo panel, con la room simulada corriendo dentro de la página en lugar de en un servidor (`mock/browser.ts`). Es lo que se publica en <https://pacto-agents.vercel.app>. Usa sus propias entradas (`app/*.demo.tsx`), así que el panel que sirve el servidor de Pacto no lleva nada de la demo; `test-export/` lo comprueba.

## Probar contra un servidor real

El servidor de Pacto sirve el build del panel en su mismo origen:

```sh
pnpm --filter @pacto/web build      # genera apps/web/out
pnpm --filter @pacto/server dev     # http://127.0.0.1:8787 sirve el API, /ws y el panel
```

Abre `http://127.0.0.1:8787/#token=pm_…` con tu token de integrante (o pégalo en la pantalla de conexión).

Para desarrollar el panel con recarga en caliente contra un servidor en otro puerto, define el servidor por defecto de la pantalla de conexión:

```sh
NEXT_PUBLIC_PACTO_SERVER=http://127.0.0.1:8787 pnpm --filter @pacto/web dev
```

El API permite CORS sin credenciales (el token va en la cabecera `Authorization`), así que `localhost:3000` puede hablar con `127.0.0.1:8787`.

## Token y privacidad

- El token llega en el **fragmento** de la URL (`#token=…`), nunca en la query: el navegador no envía el fragmento a ningún servidor, así que no queda en logs ni en `Referer`. Al cargar, pasa a `localStorage` y se borra de la barra de direcciones.
- Un parámetro `server=` solo se acepta junto con un token nuevo: un enlace no puede redirigir el token guardado a otro servidor.
- Todo texto de personas y agentes se renderiza como texto (no hay `dangerouslySetInnerHTML`); los textos largos se truncan con «ver todo».
- No hay fuentes, iconos ni scripts de terceros: todo sale del mismo origen.

## Build y pruebas

```sh
pnpm --filter @pacto/web test       # vitest: store, selectores, diff, mock, componentes y el panel completo contra el mock
pnpm --filter @pacto/web build      # next build --webpack + test del export servido con el handler estático del servidor
pnpm --filter @pacto/web typecheck
```

`next build` es pesado: en máquinas de 8 GB conviene no correrlo a la vez que otros procesos grandes. Se usa webpack en lugar de Turbopack porque el protocolo se consume como TypeScript con imports `./x.js` (ver `docs/decisions.md`, decisión 22).

## Mapa

```
app/                 layout, página única y tokens de diseño (globals.css)
src/lib/             lógica sin React: store en vivo, selectores, diff, layout del grafo, sesión, rutas
src/components/      shell, pantalla de conexión, primitivas de UI y una vista por sección (views/)
mock/                room simulada: engine (estado), protocol (rutas y frames), scenario (guion);
                     server (HTTP + WS) y main para desarrollo, browser para la demo pública
test/                pruebas unitarias, de componentes (jsdom) y del panel completo contra el mock
test-export/         verificación del export estático, se corre después de next build
```
