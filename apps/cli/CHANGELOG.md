# Cambios de pacto-agents

Formato: una sección por versión (`## <versión> — <fecha>`). El workflow de release toma la sección de la versión como notas del GitHub release. Se niega a publicar una versión sin sección, o una cuya sección todavía dice "sin publicar".

## 0.1.0 — sin publicar

Primera versión.

- **`pacto init`**: crea una room (`--create`) o se une a una (`--join`). Guarda el token fuera del repo y configura Claude Code y Codex en el proyecto (`--tools` elige). Antes de escribir muestra el diff de cada archivo y lo combina con lo que ya hay, también en `.codex/config.toml`, donde el resto del archivo queda intacto. Soporta `--dry-run` y `--yes`.
- **Hooks de Claude Code**:
  - al iniciar la sesión, el estado de la room;
  - en cada mensaje, solo lo nuevo;
  - antes de editar, la revisión contra reservas y contratos, que bloquea si la edición rompe un contrato aprobado;
  - después de editar, el reporte de la ruta;
  - al terminar el turno, un resumen hecho solo con metadatos.

  Todos fallan abiertos.

- **Hooks de Codex** (`pacto hook <evento> --client codex`): los mismos, con el agente registrado como Codex. Antes de un `apply_patch`, el hook interpreta el parche igual que Codex 0.156 y revisa cada archivo que toca. Después, informa todas sus rutas. Las herramientas MCP de Pacto se aprueban solas en Codex, porque es la única forma de que reciban el `session_id`.

- **`pacto mcp`**: servidor MCP con las herramientas de tareas, reservas, contratos, propuestas y mensajes. Las decisiones que son de personas no están entre sus herramientas: aprobar, contestar y decidir.
- **`pacto daemon`**: el radar de cambios sin commit. Extrae los símbolos de TS/JS con tree-sitter y resuelve los alias de `tsconfig`. Envía solo símbolos y metadatos, nunca el contenido de los archivos.
- **`pacto dashboard`**: abre el dashboard ya conectado; el token viaja en el fragmento `#` del enlace.
- **`pacto status`** y **`pacto whoami`**.
