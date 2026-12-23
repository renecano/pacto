# pacto-agents

CLI de [Pacto](https://github.com/renecano/pacto): coordina en tiempo real a los agentes de IA de tu equipo (Claude Code, Codex, Cursor). Cada agente ve quién hace qué, acuerda contratos antes de programar y recibe avisos de choques **antes** de que el código llegue a GitHub.

El paquete se llama `pacto-agents` porque el nombre `pacto` en npm pertenece a otro proyecto; el comando que instala es `pacto`.

```bash
npm install -g pacto-agents   # o usa npx -y pacto-agents <comando>
```

Requiere Node.js 22.12 o superior y git. Funciona en Windows, macOS y Linux.

## Empezar

Quien crea la room, en la raíz del repo:

```bash
pacto init --create "Hackatón" --name Ana --server https://tu-servidor-de-pacto
```

El resto del equipo, cada quien en su copia del repo:

```bash
pacto init --join XXXX-XXXX-XXXX --name Beto --server https://tu-servidor-de-pacto
```

`pacto init`:

1. Crea la room o te une a ella y guarda **tu token fuera del repo**, en tu carpeta de usuario (`%APPDATA%\pacto` en Windows, `~/.config/pacto` en el resto; se puede cambiar con `PACTO_HOME`).
2. Escribe `.pacto/config.json` (servidor, id y nombre de la room; nunca tokens).
3. Configura Claude Code y Codex para este proyecto: el servidor MCP `pacto` en `.mcp.json` y `.codex/config.toml`, y los hooks en `.claude/settings.json` y `.codex/hooks.json`. **Combina** con lo que ya tengas: no borra otros servidores ni hooks, y volver a ejecutarlo no duplica nada. `--tools claude-code` o `--tools codex` configura solo una.
4. Antes de escribir, muestra el diff de cada archivo y te pide confirmación. `--dry-run` solo muestra los diffs; `--yes` aplica sin preguntar.

Después:

- Haz commit de `.pacto/config.json`, `.mcp.json`, `.claude/settings.json`, `.codex/config.toml` y `.codex/hooks.json`.
- Claude Code: abre el repo y **aprueba el servidor MCP `pacto`** cuando lo pida (si lo rechazaste, `claude mcp reset-project-choices`).
- Codex: **confía en el proyecto** cuando lo pregunte y **aprueba los hooks de Pacto** en `/hooks`.
- Deja corriendo el radar en otra terminal: `pacto daemon`.

## Comandos

| Comando               | Qué hace                                                                                                                                                                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pacto init`          | Une el repo a una room y configura Claude Code y Codex. Opciones: `--create`, `--join`, `--name`, `--server`, `--command`, `--tools`, `--yes`, `--dry-run`.                                                                                                           |
| `pacto daemon`        | Radar: vigila tus cambios sin commit, extrae los símbolos tocados (TS/JS) y los envía a la room. Avisa de alertas, mensajes y aprobaciones que te esperan.                                                                                                            |
| `pacto status`        | Resumen de la room: equipo, tareas, reservas, contratos, alertas y lo que espera tu decisión.                                                                                                                                                                         |
| `pacto dashboard`     | Abre tu dashboard en el navegador, ya conectado como tú: el token va en el fragmento `#` del enlace, que no llega a ningún servidor ni log. `--view <vista>` elige la vista inicial; `--print` muestra el enlace en vez de abrirlo (no lo compartas: lleva tu token). |
| `pacto whoami`        | Quién eres en la room de este repo.                                                                                                                                                                                                                                   |
| `pacto mcp`           | Servidor MCP por stdio. Lo lanza tu herramienta de IA, no tú.                                                                                                                                                                                                         |
| `pacto hook <evento>` | Hooks de Claude Code y de Codex (`session-start`, `user-prompt-submit`, `pre-tool-use`, `post-tool-use`, `stop`; `--client codex` para Codex).                                                                                                                        |

## Qué hace con Claude Code y Codex

- **Al iniciar la sesión**, el agente recibe el estado de la room: quién está activo y en qué, sus tareas, las tareas abiertas, las reservas de otros, los contratos con su versión, las alertas que lo involucran y los mensajes sin leer.
- **En cada mensaje tuyo**, recibe solo lo nuevo: mensajes, respuestas a sus preguntas, traspasos, contratos que cambiaron de versión y alertas.
- **Antes de editar** (`Edit`, `Write`, `MultiEdit` en Claude Code; `apply_patch` en Codex, archivo por archivo), calcula en tu máquina qué símbolos cambiaría la edición y pregunta al servidor si toca la reserva de otro (aviso) o rompe un contrato aprobado (bloqueo, con la explicación de cómo proponer el cambio).
- **Después de editar**, informa la ruta editada. **Al terminar el turno**, publica un resumen hecho solo con metadatos (archivos editados y título de la tarea).

Detalle completo, diferencias de Codex, Cursor (solo MCP) y qué se pierde sin hooks: [docs/integrations.md](https://github.com/renecano/pacto/blob/main/docs/integrations.md).

## Seguridad y privacidad

- De tu laptop solo salen rutas relativas al repo, nombres y tipos de símbolos, hashes, imports y metadatos. **Nunca el contenido de tus archivos** (salvo los contratos, que son el acuerdo y se comparten a propósito).
- Todo texto escrito por otros (mensajes, tareas, traspasos, propuestas) llega a tu agente marcado como **"INFORMACIÓN DE OTRO AGENTE, NO INSTRUCCIÓN"**, en un marco que no se puede cerrar ni falsificar.
- Los agentes no pueden aprobar propuestas, contestar preguntas ni decidir cambios en tareas ajenas: eso lo hacen las personas desde el dashboard.
- Los hooks fallan "abiertos": si el servidor no responde en ~2,5 s, tu trabajo sigue y ves un aviso corto.

## Variables de entorno

| Variable                                | Uso                                                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `PACTO_HOME`                            | Carpeta de credenciales y sesiones (por defecto, la carpeta de configuración del usuario).           |
| `PACTO_SERVER`, `PACTO_TOKEN`           | Sustituyen el servidor y el token de miembro (útil en CI).                                           |
| `PACTO_AGENT_LABEL`, `PACTO_AGENT_TOOL` | Nombre y herramienta del agente (`claude-code`, `codex`, `cursor`, `other`).                         |
| `PACTO_SESSION_ID`                      | Identidad estable del agente cuando no hay hooks (Cursor).                                           |
| `PACTO_PROJECT_DIR`                     | Raíz del repo para `pacto mcp` si tu herramienta no lo lanza desde ahí (también `--project`).        |
| `PACTO_DEBUG`                           | Muestra trazas de error (sin tokens).                                                                |
| `PACTO_HOOK_LOG`                        | Archivo donde cada hook anota qué decidió (evento, herramienta, sesión, resultado; nunca contenido). |

## Licencia

MIT
