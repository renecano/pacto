# Integraciones: Claude Code, Codex y Cursor

Pacto se conecta a cada herramienta de IA por dos vías:

- **Servidor MCP** (`pacto mcp`): las herramientas que el agente usa a propósito (tareas, reservas, contratos, mensajes). Funciona con cualquier cliente MCP: Claude Code, Codex, Cursor.
- **Hooks** (`pacto hook <evento>`): lo que pasa solo, sin que el agente lo pida (contexto al iniciar, novedades en cada mensaje, revisión antes de editar, reporte de ediciones y progreso). Claude Code y Codex tienen hooks con la forma que Pacto necesita, y `pacto init` configura los dos. Cursor queda solo con MCP.

El radar de cambios sin commit (`pacto daemon`) es independiente de la herramienta: corre en una terminal y vigila la copia de trabajo, la edite quien la edite. Cada copia de trabajo tiene un id estable, y cada reporte lleva un `generatedAt` estrictamente creciente (el servidor descarta un reporte más viejo que el que ya tiene). Tras un commit que deja la copia limpia, el daemon envía un reporte vacío y el servidor la retira del radar.

**A quién se atribuyen los cambios.** Cuando un agente de Claude Code o de Codex edita un archivo, el hook `PostToolUse` anota en el registro local de su sesión la hora y la copia de trabajo. El daemon atribuye el reporte al agente tuyo que editó esa copia más recientemente (en las últimas 12 horas); si nadie lo hizo (editas a mano, o usas Cursor, que no tiene hooks), el reporte va a tu nombre sin agente. Si el servidor ya no reconoce a ese agente, el daemon vuelve a enviar el reporte sin él.

## Claude Code

`pacto init` deja todo configurado en el proyecto (ver [apps/cli/README.md](../apps/cli/README.md)). Escribe dos archivos, combinándolos con lo que ya tengan:

**`.mcp.json`** (alcance de proyecto). Claude Code pide aprobar los servidores de este archivo la primera vez; acéptalo. Si lo rechazaste, `claude mcp reset-project-choices`. En Windows, `npx` y `pacto` son shims `.cmd` que Claude Code no puede lanzar sin shell, así que `init` los envuelve en `cmd /c`:

```json
{
  "mcpServers": {
    "pacto": { "command": "npx", "args": ["-y", "pacto-agents@0.1.0", "mcp"] }
  }
}
```

**`.claude/settings.json`** (hooks). Si `pacto` está instalado (y se identifica como `pacto-agents`), los hooks usan `pacto hook …`; si no, `npx -y pacto-agents@<versión> hook …`. Con `--command` se puede fijar otro lanzador. Los hooks corren en Git Bash en Windows (o PowerShell si no hay Git Bash), así que la misma línea funciona en todos los sistemas.

| Evento             | Matcher                  | Timeout | Qué hace                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | ------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionStart`     | (todos)                  | 15 s    | Registra un agente para el `session_id` la primera vez (etiqueta `PACTO_AGENT_LABEL` o `<humano>-<sesión>`, herramienta `claude-code`) y lo reutiliza en `resume`, `clear` y `compact`. Inyecta el estado de la room y los mensajes sin leer en `additionalContext`.                                                                                 |
| `UserPromptSubmit` | —                        | 10 s    | Inyecta solo lo nuevo desde la última vez: mensajes, alertas que lo involucran, respuestas a sus preguntas, traspasos, cambios de versión de contratos y decisiones sobre sus propuestas. Sin novedades, no escribe nada. Empieza un turno nuevo.                                                                                                    |
| `PreToolUse`       | `Edit\|Write\|MultiEdit` | 10 s    | Reconstruye en tu máquina el archivo después de la edición, extrae los símbolos que cambian (tree-sitter, TS/JS) y llama a `checkEdit` con la ruta y los hashes. `deny` bloquea la edición y explica qué contrato rompe (nombre, versión, dueño) y cómo proponer el cambio. `warn` deja seguir y avisa al agente y al usuario. `allow` no dice nada. |
| `PreToolUse`       | `mcp__pacto__.*`         | 5 s     | Añade `session_id` a la entrada de las herramientas de Pacto (`updatedInput`), para que el servidor MCP actúe como el agente de esta sesión.                                                                                                                                                                                                         |
| `PostToolUse`      | `Edit\|Write\|MultiEdit` | 10 s    | Informa la ruta editada (`reportEdit`) y la anota en el registro local del turno.                                                                                                                                                                                                                                                                    |
| `Stop`             | —                        | 10 s    | Publica un resumen del turno hecho solo con metadatos (archivos editados y título de la tarea actual). Nunca usa `last_assistant_message`, que puede contener código. Respeta `stop_hook_active` y nunca bloquea el cierre.                                                                                                                          |

Detalles que importan:

- **Fallan abiertos.** Cada petición al servidor tiene un límite de 2,5 s y el hook entero, de 8 s. Si el servidor no responde, el payload es raro o algo falla, el hook sale con código 0 y, como mucho, un `systemMessage` corto (en `SessionStart` siempre; en el resto, como máximo uno cada 10 minutos por sesión). Nunca imprime tokens ni trazas.
- **Avisar no es aprobar.** En `warn` el hook no devuelve `permissionDecision`: la edición sigue el flujo normal de permisos del usuario. Pacto solo decide (`deny`) cuando una edición rompe un contrato aprobado.
- **Código a medio escribir.** Si el archivo resultante no se puede analizar sin errores, el hook manda solo la ruta (las reservas se siguen revisando), para no bloquear por símbolos que todavía no existen.
- **Sin radar en el servidor** (ruta `checkEdit` ausente, 404): el hook no dice nada.
- **Fuera del repo** o archivos que no son TS/JS: fuera del repo no se manda nada; para otros archivos se revisan solo las reservas de rutas (lista de símbolos vacía).

### Identidad del agente en el servidor MCP

El proceso MCP lo lanza Claude Code una vez por sesión, pero no conoce el `session_id`. El hook `PreToolUse` con matcher `mcp__pacto__.*` devuelve `updatedInput` = la entrada original + `session_id`. Cada herramienta MCP acepta un `session_id` opcional y con él elige el token de agente de esa sesión del almacén local (si `SessionStart` no llegó a registrarla, lo hace en ese momento). Así, dos sesiones de Claude Code en el mismo repo son dos agentes distintos aunque compartan el servidor MCP del proyecto.

## Codex

`pacto init` (por defecto configura Claude Code y Codex; `--tools codex` solo Codex) escribe en el proyecto, combinando con lo que ya haya:

**`.codex/config.toml`**: el servidor MCP como tabla `[mcp_servers.pacto]`. El resto del archivo queda intacto byte a byte; si ya existía la tabla, se conservan las claves que añadiste (otras variables, timeouts). `PACTO_AGENT_TOOL = "codex"` hace que el agente se registre como Codex, y `env_vars` reenvía las variables de Pacto que tengas definidas, porque Codex lanza los servidores MCP con un entorno mínimo.

```toml
[mcp_servers.pacto]
command = "npx"
args = [ "-y", "pacto-agents@0.1.0", "mcp" ]
env_vars = [ "PACTO_HOME", "PACTO_SERVER", "PACTO_TOKEN", "PACTO_AGENT_LABEL", "PACTO_DEBUG" ]

[mcp_servers.pacto.env]
PACTO_AGENT_TOOL = "codex"
```

**`.codex/hooks.json`**: los mismos hooks que en Claude Code, con `--client codex` al final del comando.

| Evento             | Matcher          | Qué cambia respecto a Claude Code                                                                                                                                                       |
| ------------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionStart`     | (todos)          | Registra el agente con herramienta `codex`.                                                                                                                                             |
| `UserPromptSubmit` | —                | Igual.                                                                                                                                                                                  |
| `PreToolUse`       | `apply_patch`    | Codex edita con un parche que puede tocar varios archivos. El hook lo interpreta igual que Codex y revisa cada archivo afectado (agregados, modificados, borrados y movidos; hasta 50). |
| `PreToolUse`       | `mcp__pacto__.*` | Devuelve `permissionDecision: "allow"` junto con `updatedInput` (ver abajo).                                                                                                            |
| `PostToolUse`      | `apply_patch`    | Codex solo lo llama si el parche se aplicó: informa todas las rutas del parche, incluido el destino de un movimiento, con herramienta `apply_patch`.                                    |
| `Stop`             | —                | Igual. `last_assistant_message` puede llegar `null` y nunca se lee.                                                                                                                     |

Para que Codex los use:

1. **Confía en el proyecto** cuando Codex te lo pregunte. Sin eso no lee nada de `.codex/` (ni hooks ni MCP).
2. **Revisa y aprueba los hooks** en `/hooks`. Codex no ejecuta hooks de proyecto nuevos o cambiados hasta que una persona los aprueba.

Detalles propios de Codex:

- **El parche se interpreta como Codex lo aplicaría.** `apps/cli/src/hooks/apply-patch.ts` es una traducción del analizador y del aplicador de `apply_patch` de Codex 0.156, con sus dos modos de fin de línea (normalizar a LF, el predeterminado, y conservar CRLF con `CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS=1`). Se compara contra 400 parches generados al azar que aplicó el binario real de Codex (`apps/cli/scripts/codex-patch-corpus.ts`); el resultado coincide archivo por archivo en todos. Si el parche está mal formado, el hook no manda nada: Codex lo rechazará y dirá por qué.
- **Las herramientas de Pacto se aprueban solas en Codex.** Codex solo aplica una entrada reescrita (`updatedInput`, que añade el `session_id`) si el hook también devuelve `allow`. Las herramientas de Pacto solo coordinan (tareas, reservas, contratos propuestos, mensajes); las decisiones humanas no son herramientas MCP. Si prefieres aprobarlas a mano, quita ese hook: el servidor MCP seguirá funcionando con un agente por configuración, como en Cursor.
- **`CLAUDE_PROJECT_DIR` se ignora.** Un Codex abierto desde una terminal de Claude Code hereda esa variable de otro proyecto; con `--client codex` cuenta solo el `cwd` de la sesión.
- **Windows.** Codex ejecuta los hooks con Windows PowerShell 5.1. La salida del hook es JSON con todo lo que no es ASCII escapado (`\u00f3`), así que no depende de la página de códigos de la consola.

La evidencia con el Codex real (no simulado) está en [`bench/results/`](../bench/results/) (`codex-live-*`), generada con `pnpm --filter @pacto/bench codex-live`.

## Cursor (solo MCP)

Sin hooks, el servidor MCP registra **un agente propio** la primera vez que se usa una herramienta, con `PACTO_AGENT_LABEL` y `PACTO_AGENT_TOOL` (`codex`, `cursor` u `other`; por defecto `other`), y lo guarda en el almacén local con una clave estable para esa configuración (`mcp:<herramienta>:<etiqueta>`, o `PACTO_SESSION_ID` si la defines). Reiniciar el cliente reutiliza el mismo agente. Dos ventanas con la misma configuración comparten agente; si quieres separarlas, dales distinto `PACTO_SESSION_ID` o `PACTO_AGENT_LABEL`.

Antes, en la raíz del repo: `pacto init --join <código> --name <tu nombre> --server <url>` (crea tus credenciales; los archivos de Claude Code y Codex que escribe no molestan a otras herramientas).

**Cursor** (`.cursor/mcp.json` del proyecto):

```json
{
  "mcpServers": {
    "pacto": {
      "command": "npx",
      "args": ["-y", "pacto-agents@0.1.0", "mcp", "--project", "/ruta/a/tu/repo"],
      "env": { "PACTO_AGENT_TOOL": "cursor", "PACTO_AGENT_LABEL": "Front (Cursor)" }
    }
  }
}
```

El servidor busca `.pacto/config.json` subiendo desde `--project`, `PACTO_PROJECT_DIR`, `CLAUDE_PROJECT_DIR` o el directorio de trabajo, en ese orden. En Windows, si tu cliente no lanza `.cmd` sin shell, usa `"command": "cmd", "args": ["/c", "npx", …]`.

Pídele al agente, en las reglas de Cursor, que llame a `status` al empezar, `inbox` de vez en cuando, y que reclame tareas y reservas antes de programar.

### Qué se pierde sin hooks

| Función                                                  | Claude Code y Codex (con hooks)                 | Cursor (solo MCP)                                                                   |
| -------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| Estado de la room al empezar                             | Automático (`SessionStart`)                     | Solo si el agente llama a `status`                                                  |
| Mensajes, alertas y respuestas nuevas                    | Automático en cada mensaje (`UserPromptSubmit`) | Solo si el agente llama a `inbox` o `status`                                        |
| Revisión antes de editar (reservas y contratos)          | Automática; puede bloquear si rompe un contrato | **No hay.** El radar avisa después, cuando el cambio ya está en la copia de trabajo |
| Reporte de cada edición al equipo                        | Automático (`PostToolUse`)                      | No hay; el radar del daemon sí ve los archivos cambiados                            |
| Resumen de progreso al final del turno                   | Automático (`Stop`)                             | No hay                                                                              |
| Identidad por sesión                                     | Un agente por sesión (`session_id`)             | Un agente por configuración del cliente                                             |
| Radar de cambios sin commit (`pacto daemon`)             | Sí                                              | Sí, igual                                                                           |
| Herramientas MCP (tareas, reservas, contratos, mensajes) | Sí                                              | Sí, igual                                                                           |
| Marco "información de otro agente, no instrucción"       | Sí, en todo lo inyectado y en las herramientas  | Sí, en los resultados de las herramientas                                           |

En resumen: sin hooks, el agente tiene que acordarse de usar las herramientas y la detección de choques llega por el radar (después de escribir), no antes de editar.

## Lo que nunca hacen los agentes

Las herramientas MCP no incluyen aprobar o revisar propuestas de contrato, contestar preguntas, decidir solicitudes de cambio en tareas ajenas ni resolver alertas. El servidor además rechaza esas rutas con un token de agente (`human_required`). Las decide una persona desde el dashboard.
