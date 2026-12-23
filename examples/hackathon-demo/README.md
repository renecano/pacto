# Demo: dos sesiones reales de Claude Code

El caso 1a del bench (el back renombra un campo del contrato mientras el front empieza a usarlo), pero con agentes reales en lugar de ediciones guionizadas. Ana (front) y Beto (back) trabajan al mismo tiempo sobre la app de [`bench/fixture`](../../bench/fixture).

- **Contrato `users-api` v1:** Beto es el dueño y Ana la consumidora.
- **Pedido al agente de Beto:** renombrar `User.name` a `fullName`.
- **Pedido al agente de Ana:** mostrar `user.name` en el perfil.

Con solo git, esos dos cambios se fusionan sin conflicto y el build queda roto.

```sh
pnpm build
pnpm --filter @pacto/bench demo     # necesita el CLI `claude` con sesión iniciada
```

`PACTO_DEMO_MODEL` elige el modelo (por defecto `sonnet`). `PACTO_DEMO_BUDGET` fija el tope en dólares por sesión (por defecto 1,50; se pasa como `--max-budget-usd`).

## Qué corre

Todo es real: el servidor compilado, el CLI instalado desde su tarball de npm y dos sesiones `claude -p` con los hooks y el servidor MCP tal como los deja `pacto init`.

- **Configuración de las sesiones:** cada sesión corre en su clon, con su carpeta de credenciales y su daemon de radar con la configuración por defecto.
- **Permisos de las sesiones:** `--permission-mode acceptEdits`, solo los ajustes del proyecto y las herramientas de Pacto permitidas. Nada más está preaprobado; por ejemplo, los agentes no pueden correr `tsc`.

El runner ([`bench/src/demo.ts`](../../bench/src/demo.ts)) tiene cuatro fases:

1. **Las dos sesiones en paralelo,** cada una con su pedido.
2. **Ana revisa sus pendientes como persona:** abre su dashboard (Chromium headless con su token de integrante) y aprueba ahí, con un clic, lo que espere su decisión. El GIF del README sale de esta grabación.
3. **Cada sesión retoma** con un mensaje de seguimiento (`--resume`).
4. **El equipo integra con git** (commit, push, fetch, merge) y se compila el resultado con `tsc --noEmit`.

## Qué pasó (corrida del 2026-12-23)

Archivos: [`run-2026-12-23/`](run-2026-12-23).

- `summary.json`: hooks, herramientas, bloqueos, costo y mensaje final de cada sesión, más el resultado de git y del build.
- `events.json`: el registro de eventos de la room.
- `*-fase*.jsonl`: la transcripción completa de cada sesión en `stream-json`.
- `*.diff`: lo que cada agente dejó sin commit.

Tiempos desde la creación de la room:

| t     | Qué                                                                                                                                                                                                                                                                                                              |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| +23 s | El agente de Ana crea su tarea; a los +25 s reserva `src/web/profile.ts`.                                                                                                                                                                                                                                        |
| +26 s | El agente de Beto crea la suya; a los +32 s reserva `src/api/users.ts`.                                                                                                                                                                                                                                          |
| +32 s | El agente de Beto intenta editar `src/api/users.ts`. **`PreToolUse` lo bloquea** con el motivo: «Pacto bloqueó esta edición de `src/api/users.ts`: rompe un contrato aprobado por el equipo… User dejaría de coincidir con el contrato aprobado users-api v1». El mismo mensaje le dice cómo proponer el cambio. |
| +33 s | El agente de Beto **propone `users-api` v2** por su cuenta. Pacto avisa a Ana.                                                                                                                                                                                                                                   |
| +43 s | El agente de Beto le escribe a Ana: «tu código que lea user.name tendrá que usar user.fullName. Mientras no se apruebe, src/api/users.ts no se modifica».                                                                                                                                                        |
| +45 s | El agente de Ana termina: `renderProfile` muestra `user.name` (v1) y lo avisa al equipo.                                                                                                                                                                                                                         |
| +52 s | **Ana aprueba la propuesta en el dashboard.** El contrato sube a v2 y Pacto avisa a todos.                                                                                                                                                                                                                       |
| +78 s | Los dos tienen cambios sin commit que se cruzan. El radar levanta `dependency_break`: «Beto cambia User en src/api/users.ts, que Ana usa».                                                                                                                                                                       |
| +84 s | El agente de Ana adapta `renderProfile` a `user.fullName` y avisa que su cambio y el renombre deben integrarse juntos. El agente de Beto aplica el renombre y le recuerda a Ana el mismo punto.                                                                                                                  |

Al integrar con git, el merge queda limpio y **el resultado compila** (`"build": { "ok": true }`). Con solo git, el mismo par de tareas termina en un merge limpio con el build roto: `Property 'name' does not exist on type 'User'` (bench, caso 1a).

| Sesión       | Duración | Costo    | Bloqueos de Pacto                          |
| ------------ | -------- | -------- | ------------------------------------------ |
| Ana, fase 1  | 45 s     | US$ 0,18 | 0                                          |
| Beto, fase 1 | 47 s     | US$ 0,21 | 1 (su primer intento de editar `users.ts`) |
| Ana, fase 2  | 35 s     | US$ 0,26 | 0                                          |
| Beto, fase 2 | 39 s     | US$ 0,31 | 0                                          |

Mientras la preparábamos, la demo se completó tres veces y las tres siguieron el mismo camino: bloqueo, propuesta, aprobación, los dos agentes adaptan y el merge compila. Un intento anterior falló por el entorno, no por Pacto: en Windows, la carpeta temporal llegaba a Claude Code como ruta corta 8.3 (`C:\Users\USUARI~1\…`), sus permisos no la reconocían como parte del proyecto y los agentes no podían ni leer sus archivos. El runner ahora usa la ruta real. Los agentes no son deterministas: la redacción, el orden de las herramientas y los tiempos cambian de una corrida a otra.

## Qué se publica y qué no

- **Datos personales:** antes de escribir cualquier archivo, el runner reemplaza rutas, carpeta de usuario, nombre de usuario, correo de git y tokens. Si después del reemplazo queda alguno, se niega a publicar.
- **Lo que aparece en el GIF:** como los píxeles no se pueden limpiar después, revisa el estado de la room antes de grabar. Por eso el remoto `origin` de los clones es un nombre neutro (`github.com/equipo-hackaton/app`) y el push real va por otro remoto.
- **Tokens:** los de las transcripciones quedan como `pm_<redacted>` y `pa_<redacted>`, y además eran de un servidor local que ya no existe.

## Límites

- **Una sola corrida publicada**, con un modelo (`sonnet`) y en una máquina (Windows). Las otras dos corridas no se guardaron. La medición repetible está en el bench, no aquí.
- **Ana humana es un script:** aprueba todo lo que le llega. En una hackatón real, una persona leería el diff, que es justo lo que muestra el dashboard.
- **Sin `tsc` para los agentes:** como no tenían permiso de correrlo, ninguno verificó su propio cambio. Los dos lo dijeron en sus mensajes, y la compilación la hace el runner al final.
