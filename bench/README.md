# Bench: Pacto vs solo git

Escenarios reproducibles de hackatón para medir cuatro cosas: cuánto tarda en detectarse un conflicto, cuántos conflictos llegan al merge sin que nadie los vea, cuántas falsas alarmas hay y cuántos conflictos reales se escapan (falsos negativos).

```sh
pnpm build                               # servidor, dashboard y CLI
pnpm --filter @pacto/bench bench         # 5 repeticiones por caso (unos 15 min)
pnpm --filter @pacto/bench bench -- --reps 1 --only 2a
```

Los resultados se escriben en `bench/results/<fecha>-<plataforma>.json` (datos crudos de cada repetición) y en un `.md` con las tablas. CI corre una repetición en Ubuntu en cada PR (`bench:ci`) y la publica como artefacto.

## Qué es un caso

Una app pequeña de hackatón (`fixture/`: API de usuarios y órdenes, carrito, front, utilidades y un script de Python) y lo que dos o tres agentes hacen sobre ella **al mismo tiempo**. Cada caso describe esas ediciones en el formato exacto del tool `Edit` de Claude Code (`old_string` → `new_string`) y les asigna un orden (`src/cases.ts`).

Los casos se agrupan en tres escenarios:

| Escenario                           | Casos | Qué cubre                                                                                                                                                    |
| ----------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Front y back desalineados en la API | 1a–1d | Un campo renombrado con contrato; la firma de una función cambia mientras otro empieza a usarla, con import relativo, con alias de tsconfig y vía un barrel. |
| Dos agentes en el mismo símbolo     | 2a–2d | La misma línea de una función, de un método, de un tipo y de una función de Python.                                                                          |
| Sin conflicto real (falsas alarmas) | 3a–3d | Archivos distintos con tres agentes, funciones lejanas del mismo archivo, líneas contiguas y la misma función en líneas que git fusiona.                     |

## La verdad se calcula, no se declara

Para cada caso, el runner combina todas las ediciones sobre el código base con la semántica del tool `Edit`: `old_string` debe aparecer exactamente una vez.

- **Conflicto real:** si una edición ya no puede aplicarse porque otra reescribió su texto (alguien tiene que elegir), o si todas aplican pero el resultado no pasa `tsc --noEmit`.
- **Independientes:** si todas aplican y el resultado compila.

Antes de medir, el runner comprueba que el lado de cada agente compila **por sí solo**. Así, un conflicto lo causa la combinación, no un error de un solo lado. El campo `expect` de cada caso solo protege el fixture: si la verdad calculada no coincide, la corrida falla.

**Límite de esta definición.** Un conflicto de comportamiento que compila no cuenta como conflicto. Ejemplo: uno cambia `formatMoney` para recibir pesos y otro agrega una llamada que le pasa centavos. Ni git ni Pacto lo detectan, y este bench tampoco lo mide.

## Los dos brazos

**Solo git.** Cada agente aplica todas sus ediciones en su clon y hace commit. El equipo integra en orden: el primero hace push; los demás hacen `fetch` y `git merge` reales. Git "detecta" solo cuando el merge se detiene por un conflicto textual, y eso ocurre siempre **en** el merge. Cuando el merge es limpio, se compila el resultado para registrar si el build quedó roto: es la forma en que el equipo se entera después.

**Pacto.** Las mismas ediciones, reproducidas con los componentes reales:

- **Componentes:** el servidor compilado sobre libSQL, y el CLI empaquetado con `pnpm pack` e instalado desde el tarball.
- **Room:** creada con `pacto init` y compartida con `git pull` más `pacto init --join`.
- **Equipo:** cada agente tiene su clon, su carpeta de credenciales, su daemon con el **debounce por defecto** (400 ms) y una sesión de Claude Code cuyos hooks corren con el comando exacto que `pacto init` escribió.
- **Cada edición:** pasa por `PreToolUse`; si no hay `deny`, se escribe el archivo y corre `PostToolUse`. Un `deny` detiene el resto del paso de ese agente, como en Claude Code.

Pacto "detecta" si hay un `deny` o cualquier alerta en los 10 s siguientes al paso que completa la situación. El tiempo hasta detectar va desde el inicio de ese paso hasta el `deny` o el `alert.raised` más temprano, con la marca de tiempo del servidor (cliente y servidor comparten el reloj de la máquina). Entre pasos hay una pausa de 1,5 s, para que el trabajo de cada agente se vea primero por separado.

**Cómo se cuenta.** Un caso solo cuenta como acierto de Pacto si **todas** las repeticiones coinciden; si no, cuenta con el peor resultado y se lista como inestable. Si una repetición falla por un error de red (infraestructura, no resultado), se repite una vez y queda registrado en los resultados. Cualquier otro error detiene la corrida.

## Qué no mide

- **Velocidad del equipo:** no mide si un equipo termina antes. Mide cuándo y si se entera.
- **Reacción humana:** no mide la reacción ante una alerta. Un `deny` impide el cambio; una alerta solo avisa, y lo que el equipo haga después depende de las personas.
- **Escala:** no mide equipos grandes ni repos grandes. La carga de muchos clientes concurrentes está en los tests pesados del PR 5.
- **Tiempo de git:** no da un tiempo en segundos para git, porque depende de cada cuánto integra el equipo. La tabla dice "en el merge" en lugar de inventar un número.
