# foreman

Orquestador agnóstico de agentes de IA por CLI: lanza **agentes** (personas en `.md`) y **rutinas programadas** (timers de systemd) que analizan o corrigen algo y publican un informe con hallazgos en un **gestor de tareas** enchufable.

Lo usarán dos sitios distintos, así que **nada del código puede asumir ninguno de ellos**:
- **Trabajo**: solo Claude Code (`claude`) y el gestor de tareas de la empresa.
- **Devetty** (proyecto personal): `codex`, `agy` y `opencode`, con el gestor «Tack» y comprobación de cupo propia. Lo adoptará después por configuración y plugins (ver «Adopción en Devetty»).

Se distribuye por npm para que cualquiera lo instale: paquete **`@pablotheblink/foreman`** (el nombre `foreman` está cogido en npm), binario **`foreman`**.

## Estado

Pasos 1–3 y 5 del «Orden de trabajo» hechos; el 4 (tracker del trabajo, iERP) está aplazado y documentado fuera de este repo. La versión original en Python ya está portada y retirada del repo: el comportamiento de referencia es el de `src/` y sus tests en `test/`. Los cambios publicados están en `CHANGELOG.md`.

## Reglas

- Node ≥ 22.13 (por `node:sqlite`), módulos ES (`"type": "module"`) y **sin dependencias** (ni de ejecución ni de desarrollo): solo la librería estándar de Node.
- Tests con `node:test` y `node:assert`. Los procesos (`spawn`) y los relojes se inyectan para poder simularlos: ningún test llama a un CLI real ni a una red.
- Prohibido en el código: Devetty, Tack, microapps, Gemini o cualquier nombre de empresa, producto o persona. Lo específico va en la configuración o en plugins de quien lo use. Única excepción: el scope del paquete en `package.json`.
- Nada de alias, capas de compatibilidad ni flags legacy del original: un único modelo limpio.
- Ejecuta las suites con tope de tiempo y memoria: `bash -c 'ulimit -v 2000000; timeout 120 node --test'`. En macOS `ulimit -v` no se puede fijar (la suite corre igual, sin tope) y no hay `timeout`: usa `bash -c 'perl -e "alarm 120; exec @ARGV" node --test'`. Si en Linux V8 no arranca con ese tope, usa `timeout 120 node --max-old-space-size=1536 --test`.
- Código y mensajes de la CLI en inglés. Este documento está en español.
- Si stdout se cierra mientras foreman escribe (EPIPE, p. ej. `foreman … | head -1`), cualquier comando sale en silencio con código 0 (`bin/foreman.js`): no se imprime «Error: write EPIPE».

## Interfaz

Paquete npm con `"bin": {"foreman": "bin/foreman.js"}`; código en `src/`, tests en `test/`.

```
foreman [--config PATH] agent <persona> "<task>" [--size small|medium|large] [--mode read|write]
               [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
foreman [--config PATH] routines list
foreman [--config PATH] routines run <name> [--dry-run]
foreman [--config PATH] routines install | uninstall
foreman [--config PATH] task list [--project P] [--status open|in_progress|done|all] [--assignee A] [--json]
foreman [--config PATH] task show <id> [--json]
foreman [--config PATH] task add <project> "<title>" [--notes N] [--priority high|medium|low] [--assignee A] [--json]
foreman [--config PATH] task update <id> [--title T] [--notes N] [--status S] [--priority P] [--assignee A] [--json]
foreman [--config PATH] task done <id> [--json]
foreman [--config PATH] task comment <id> "<text>" [--author A] [--json]
foreman [--config PATH] memory add "<text>" [--scope S] [--author A] [--json]
foreman [--config PATH] memory list [--scope S] [--limit N] [--json]
foreman [--config PATH] memory search "<query>" [--scope S] [--limit N] [--json]
foreman [--config PATH] memory rm <id> [--json]
foreman [--config PATH] serve [--port 4317] [--host 127.0.0.1] [--public-url URL]
foreman [--config PATH] notify [--kind blocked|question|note] [--run ID] [--json] "<message>"
foreman [--config PATH] inbox [--run ID] [--json]
foreman [--config PATH] events [--follow] [--since ID] [--run ID] [--all] [--limit N] [--json]
foreman [--config PATH] say <run id> "<message>" [--json]
foreman [--config PATH] presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]
```

(`agent` también acepta `--notify <sesión>`, o `FOREMAN_NOTIFY`; ver «Canal agente ↔ lanzador».)

La configuración se busca en `--config`, después en `$FOREMAN_CONFIG` y por último en `./foreman.json`. La **raíz** del workspace usuario es la clave opcional `root` (relativa a la carpeta del fichero de configuración, o absoluta; debe existir y ser una carpeta, si no es un `ConfigError` con el valor y la ruta resuelta) o, sin ella, la carpeta del fichero de configuración. Todas las rutas relativas se resuelven contra la raíz (`resolveRoot` en `src/config.js`, que deja el resultado en `config.root`), y es también el `cwd` de colectores y plugins, el `WorkingDirectory` de las unidades de systemd y launchd y la base de `agent --dir`. Los logs, el almacén `.foreman/` y los informes del tracker `file` quedan dentro de esa raíz: el workspace usuario debe ignorarlos en su `.gitignore`.

## Configuración (`foreman.json`)

```json
{
  "root": ".",
  "personas_dir": "agents",
  "logs_dir": "logs/foreman",
  "preamble": "Texto opcional que se antepone a todo prompt (reglas del workspace).",
  "write_instructions": "Texto opcional que se añade a las rutinas en modo write.",
  "unit_prefix": "foreman-",
  "memory_max_bytes": 8192,
  "tiers": {
    "small":  [{"tool": "claude", "model": "haiku"}],
    "medium": [{"tool": "claude", "model": "sonnet"}],
    "large":  [{"tool": "claude", "model": "opus", "paid": true}]
  },
  "tracker": {"type": "file", "dir": "reports"},
  "quota": null,
  "routines": [
    {
      "name": "deps-audit",
      "enabled": true,
      "schedule": "Mon *-*-* 09:00:00",
      "mode": "read",
      "size": "small",
      "prompt": "agents/routines/deps-audit.md",
      "collect": "npm outdated --json",
      "collect_timeout_minutes": 10,
      "timeout_minutes": 20,
      "project": "PROJ",
      "assignee": "someone"
    }
  ]
}
```

- `root`: opcional; ver arriba. `foreman serve` recarga `foreman.json` al cambiar, pero si cambia la raíz conserva la configuración anterior y avisa de que hay que reiniciarlo (el almacén ya está abierto en la raíz antigua).
- `tiers`: exactamente `small`, `medium` y `large`; cada uno, lista de candidatos `{tool, model, effort?, paid?}` de más barato a más caro. `paid` es opcional y vale `false` por defecto. `tool` tiene que ser un runner existente.
- `tracker.type`: `local` (por defecto: tareas en el almacén SQLite), `file` (ficheros) o `command` (plugin ejecutable, ver «Plugins»).
- `quota`: `null`, o bien un plugin ejecutable `{"command": [...]}`.
- Una rutina indica `size` (elige de `tiers`) **o** `tool` + `model` (+ `effort`), nunca ambos. `mode` vale `read` (por defecto) o `write`. Opcionales: `allowed_tools` y `disallowed_tools` (listas) y `options` (objeto libre que foreman ignora, para que lo lean los colectores). Cualquier otra clave es un error.
- El `prompt` de una rutina debe ser un fichero existente dentro de la raíz.
- `project` y `assignee` son cadenas opacas no vacías: solo las interpreta el tracker.
- Valida la configuración al cargarla, con errores claros y rechazando claves desconocidas (ver `loadConfig`, `loadTiers` y `loadRoutines` en `src/config.js`).

## Plugins (contratos)

Los plugins son **ejecutables en cualquier lenguaje**. foreman los lanza sin shell, con `cwd` = raíz, les escribe **un** JSON por stdin, cierra stdin y lee **un** JSON de stdout. Si el proceso sale con código distinto de 0, supera su `timeout_seconds` (por defecto 60) o no devuelve JSON válido, es un error (con el final de stderr en el mensaje). El grupo de procesos se mata al vencer el timeout, igual que el colector.

**Tracker** (`{"type": "command", "command": ["python3", "tools/my_tracker.py"], "options": {...}, "timeout_seconds": 60}`). Una ejecución por operación:

```
stdin:  {"op": "<operación>", "options": {...}, "args": {...}}
stdout: {"result": ...}   o   {"error": "mensaje"}
```

| `op` | `args` | `result` |
|---|---|---|
| `open_tasks` | `{project}` | lista de tareas **abiertas**: `[{"id", "title", "assignee"}]` |
| `create_task` | `{project, title, notes, priority, assignee}` | id de la tarea (cadena) |
| `publish_report` | `{project, source, title, status, summary, body, findings}` | `null` |
| `list_tasks` (opcional) | `{project?, status?, assignee?, ids?}`; sin `status`, las que no están hechas; `"all"`, todas | lista de tareas `{id, title, project, notes, status, priority, assignee, comments?}` |
| `update_task` (opcional) | `{id, changes: {title?, notes?, status?, priority?, assignee?}}` | la tarea actualizada |
| `comment_task` (opcional) | `{id, author, body}` | el comentario o `null` |

`priority` vale `"high"` o `"medium"` en las tareas que crean las rutinas; `foreman task add` también admite `"low"`. `status` vale `open`, `in_progress` o `done`. `task show` usa `list_tasks` con `{ids: [id], status: "all"}` y `task done` usa `update_task` con `{status: "done"}`. Las tres operaciones opcionales solo las usa `foreman task`: si el plugin responde `{"error": "unsupported"}`, se avisa y se sale con 2. El tracker `file` no admite `foreman task`. Cualquier otro fallo del tracker se convierte en `TrackerError`, que define el paquete.

El tracker `file` integrado implementa el mismo contrato en proceso: guarda las tareas en `<dir>/tasks.json` (ids uuid cortos, `status: "open"` mientras estén abiertas; se cierran editando el fichero) y cada informe en `<dir>/<source>/<YYYYmmdd-HHMM>[-n].md` y `.json`. Sirve para probar y para quien no tenga API.

**Quota (opcional)** (`{"command": [...], "timeout_seconds": 30}`):

```
stdin:  {"candidate": {"tool", "model", "effort"?, "paid"}}
stdout: {"skip": null}   o   {"skip": "motivo"}
```

Si devuelve un motivo, se salta ese candidato. Si el plugin falla, también se salta, con motivo `quota check failed: …`. Con `--model` (candidato forzado) el cupo solo se avisa. Sin plugin, nunca se salta ninguno.

## Runners

Un runner por CLI: construye el comando según el modo `read` o `write`, y el lanzador recoge `answer.md` y `agent.log` con `launch()` de `src/runners/index.js`.

- **stdin cerrado siempre** (`stdio: ['ignore', …]`) en todos los CLIs: si no, Codex se queda colgado.
- Si hay timeout, se lanza con `detached: true` y se mata el grupo entero con `process.kill(-pid, 'SIGKILL')`.

| Tool | read | write |
|---|---|---|
| `claude` | `claude -p <prompt> --model M --output-format text --permission-mode plan` | igual, con `--permission-mode acceptEdits`. En ambos modos, si la rutina o la persona definen `allowed_tools`, se añade `--allowedTools a,b`, y con `disallowed_tools`, `--disallowedTools c,d` |
| `codex`, `agy`, `opencode` | ver `src/runners/<tool>.js` (comandos copiados tal cual del original) | ídem |

- En `claude`, `effort` no aplica: si llega, se ignora y se avisa en `agent.log`. La respuesta es stdout, que va a `answer.md` (y se copia también a `agent.log`).
- Con `--attachment` se añade siempre al prompt `Read the attached context file: <ruta>`; `opencode` además lo recibe con `-f`. `allowed_tools` y `disallowed_tools` solo los aplica `claude` (los demás runners los ignoran y lo avisan en `agent.log`); `effort` lo ignoran `claude` y `opencode` (avisando en `agent.log`).
- Se conserva el **fallback**, en `agent` y en las rutinas: si un candidato falla al arrancar (`isStartupFailure`: en menos de 60 s, salida distinta de 0 o 429, quota, model_not_found… en su parte de `agent.log`), se prueba el siguiente del nivel. Una excepción al lanzar (binario ausente, timeout) cuenta como salida 1 con su duración real, así que un timeout tras una ejecución larga no se reintenta. Con `--model` no hay reintentos.
- Los candidatos con `paid: true` se excluyen salvo `--allow-paid`. Las rutinas nunca usan candidatos de pago.

## Comportamiento de rutinas

1. Candado por rutina en `<logs_dir>/routines/<rutina>.lock`, creado con `open(…, 'wx')` y el PID dentro. Si existe y ese PID ya no vive (`process.kill(pid, 0)` da `ESRCH`), se borra y se reintenta una vez. Si está ocupado, se publica un informe `skipped`. Se borra al terminar, también en error.
2. Selección de candidatos (nivel o tool fijo + plugin de cupo). Si no queda ninguno, informe `skipped`.
3. `collect` opcional, ejecutado con shell en la raíz, `stdin` cerrado, `detached: true` y timeout que mata el grupo con `process.kill(-pid, 'SIGKILL')`. La salida va a `collect.txt`; si supera unos 60 KB, se pasa como fichero adjunto o por ruta.
4. Prompt = preamble + fichero de la rutina + tareas abiertas del proyecto (`open_tasks`) + datos recogidos + instrucción de modo (`write_instructions` en write).
5. La respuesta debe terminar en un bloque JSON `{status, summary, findings:[{severity, title, evidence, proposal}], notify?, memory?}`. El agente solo puede devolver `status` `ok` o `issues`; `error` y `skipped` los pone foreman. `memory: [{scope, text}]` solo admite `routine:<rutina>` y `project:<proyecto>`; se guarda en la memoria salvo en `--dry-run`, donde solo se imprime. Se valida con `parseReport` (`src/routines.js`).
6. Los hallazgos `high` y `medium` se convierten en tareas, deduplicadas contra las abiertas por (título, asignado). Cada finding guarda el id de su tarea, existente o nueva.
7. **Exactamente un informe por ejecución**, también en error y skipped: el error lleva el final de `agent.log`, `answer.md` y `collect.txt`. Los datos recogidos van en un `<details>` de hasta unos 50 KB. `notify` se queda como línea en el cuerpo y no envía nada.
8. Logs en `<logs_dir>/routines/<rutina>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md`, `collect.txt` y `status.json`.
9. `--dry-run` ejecuta el colector y el agente, pero el agente va **siempre en modo `read`** (con la instrucción de solo lectura, aunque la rutina sea `write`); lee tareas para simular la deduplicación, imprime el informe y las tareas previstas, y no escribe nada en el tracker.
10. `install` elige el programador del sistema (`src/schedule.js`): en macOS, un agente de launchd por rutina activa (`~/Library/LaunchAgents/<prefijo><rutina>.plist`, `src/launchd.js`), traduciendo `schedule` de `OnCalendar` a `StartCalendarInterval` (atajos, días de la semana, fechas sin año, horas y minutos con listas, rangos y pasos; lo demás se rechaza antes de escribir nada) y cargándolo con `launchctl bootstrap gui/<uid>`; en Linux, `install` crea un `.service` y un `.timer` de usuario por rutina activa, con `OnCalendar` = `schedule`, y retira los de rutinas desactivadas o borradas. `uninstall` los quita todos. El nombre de las unidades lleva el prefijo `unit_prefix` (por defecto `foreman-`). `ExecStart` = `<node> <ruta absoluta de bin/foreman.js> --config <config> routines run <rutina>`, con `PATH` y `HOME` del entorno, como en el original. `<node>` lo da `stableNodeCommand` (`src/node-command.js`), no `process.execPath`, que es una ruta versionada que deja de existir al actualizar Node (mise, nvm, Homebrew): busca en el `PATH` guardado en la unidad el primer `node` ejecutable cuya ruta no tenga versión (`26.10.0`, `v22.1.0`, `node@22`) y que sea el mismo fichero que el Node en marcha (p. ej. `/opt/homebrew/bin/node`, por symlink) o esté en un directorio `shims` (mise, asdf, que eligen la versión ellos mismos); si no hay ninguno, `/usr/bin/env node`, que resuelve `node` con el `PATH` guardado al ejecutar. En launchd, lo mismo en `ProgramArguments`.

## Agentes

`foreman agent` lanza en el `mode` de la persona (`write` por defecto), que `--mode` sobrescribe; `--dry-run` imprime el modo y el comando que lanzaría. Logs en `<logs_dir>/agents/<persona>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md` y `choice.json` (nivel, candidato elegido, si fue forzado, descartados con motivo, inicio, fin y código de salida; en `--dry-run`, `dry_run: true` y no se lanza nada).

## Canal agente ↔ lanzador

Común a todos los runners (`src/events.js`). Son comandos de terminal más dos variables de entorno, no una función de ningún CLI.

- **Store:** migración 5, tabla `run_events` (`id` autoincremental, `run_id` con `ON DELETE CASCADE`, `at`, `direction` `out` agente→lanzador | `in` lanzador→agente, `kind` `started|finished|blocked|question|note|reply`, `message`, `read_at` solo para `in`). Métodos de `Store`: `addEvent`, `listEvents({since, runId, direction, limit})`, `lastEventId`, `takeInbox(runId)` (devuelve los `in` sin leer y los marca leídos en una transacción).
- **Identidad:** `launch()` y `launchWithFallback()` aceptan `env` y lo mezclan con `process.env` en el `spawn` del hijo; `agent` y las rutinas pasan `runEnv(runId, config)` = `FOREMAN_RUN_ID` y `FOREMAN_CONFIG` (ruta absoluta). `notify` e `inbox` encuentran la config solo por `FOREMAN_CONFIG` (`findConfig`) y el run por `FOREMAN_RUN_ID` o `--run`; sin ninguno fallan con código 1 y un mensaje claro, **antes** de buscar la config.
- **Eventos automáticos:** `started` (`persona@repo: tarea en una línea`, o `rutina: modo, proyecto`) al lanzar y `finished` (estado, código, duración, ruta de `answer.md`) al acabar, también con fallo del runner, excepción de lanzamiento, sin candidatos o `skipped` por candado (en estos dos últimos, solo `finished`). No hay eventos en el `--dry-run` de un agente. Nunca hacen fallar el run (`recordStarted` y `recordFinished` tragan sus errores).
- **Comandos:** `notify --kind blocked|question|note` (por defecto `note`; `started`, `finished` y `reply` no los manda el agente); `inbox` imprime `[#id hh:mm:ss] mensaje` por cada mensaje sin leer, nada si no hay, y `--json` un array; `say <run> <mensaje>` falla si el run no existe o no está `running`; `events` lista solo los `out` (`--all` también los `in`), línea `#<id> <hh:mm:ss> run <id> <persona>@<repo> <kind>: <mensaje>` con el mensaje en una línea, `--json` un objeto por línea con `run_name` y `repo`; sin `--follow` imprime los últimos `--limit` (100) tras `--since`; con `--follow` sondea cada ~1 s (`FOLLOW_POLL_MS`), empieza desde el último evento si no hay `--since`, y termina con código 0 en SIGINT/SIGTERM y en EPIPE (`bin/foreman.js`).
- **Prompt:** `communicationSection(preamble, {notify, claude})` añade siempre `# Comunicación` o `# Communication` (idioma por `detectLanguage` del preamble; inglés por defecto) justo antes de `# Task` en agentes y tras la memoria en rutinas. Con `--notify` y primer candidato `claude`, añade el párrafo de `SendMessage` y `ListAgents`.
- **Permisos:** `runners/claude.js` añade siempre `Bash(foreman notify:*)` y `Bash(foreman inbox:*)` a `--allowedTools` (sin duplicar; con `notify`, también `SendMessage,ListAgents`). Si `disallowed_tools` los contiene, `ConfigError` (`assertCommunicationAllowed`, antes de lanzar y también en `--dry-run`; en una rutina sale como informe de error); un `Bash` a secas solo deja una nota en `agent.log`. Los demás runners exportan `communicationNote(mode)`: `codex` (el store queda fuera del directorio de trabajo de su sandbox, y en lectura no se puede escribir), `agy` y `opencode` en modo lectura dejan una nota en `agent.log`. `foreman` debe estar en el `PATH` del agente.
- **Web:** `GET /api/events?since=&run=&direction=&limit=` (con `run_name` y `repo`), `POST /api/runs/<id>/messages` `{message}` (404 si no existe, 409 si no está `running`, hasta 10 000 caracteres; mismo token, `Host`, `Origin` y `Content-Type` que el resto) y `events` en `GET /api/runs/<id>`. El panel de un run los muestra y sondea cada 3 s mientras está en pantalla; todo con `textContent`.
- **Receta para la sesión principal:** lanzar `foreman --config <config> events --follow` con la herramienta Monitor (cada línea nueva = un aviso) y contestar con `foreman --config <config> say <run id> "<mensaje>"`; el agente lo lee en su siguiente `foreman inbox`.

## Presencia del «CEO» (la sesión principal en la oficina 3D)

Cada sesión principal de Claude Code que dirige agentes aparece en la oficina como un «CEO», solo mientras existe de verdad. Se apoya en el canal anterior (`--notify`, `run_events`, `FOREMAN_RUN_ID`) y vive en `src/presence.js`.

- **Store:** migración 6 (append-only) con la tabla `presence` (`session` clave, `state` `busy|idle`, `cwd`, `updated_at`, `started_at`; la migración 7 añade `label`) y la columna `runs.notify` (la sesión que se pasó a `agent --notify`; `startRun` acepta `notify` y solo lo escribe si la base tiene la migración 6). Métodos de `Store`: `setPresence(session, {state, cwd, label, expired})` (conserva `started_at` mientras la fila siga viva; si `expired(fila)` dice que caducó, empieza de nuevo; un `cwd` vacío no pisa el anterior), `removePresence`, `listPresence`; `listEvents` acepta `notify` (eventos de los runs de esa sesión).
- **Comando:** `foreman presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]`, pensado para hooks de Claude Code (`UserPromptSubmit` → busy, `Stop` → idle, `SessionEnd` → gone). Rapidísimo y silencioso: no escribe nada en stdout ni stderr y **sale siempre con 0**, también con argumentos inválidos, config ausente o base rota; los errores van a `<logs_dir>/presence.log` (o a `presence.log` en el directorio temporal si no se pudo cargar la config). Con `FOREMAN_RUN_ID` en el entorno no hace nada (los agentes de foreman también son sesiones de Claude, pero no son CEO). Identidad (`src/session.js`): `--session`, si no `uds:$CLAUDE_CODE_MESSAGING_SOCKET` (la dirección que acepta `SendMessage`, que cada sesión de Claude Code hereda en hooks y Bash), si no el JSON del hook por stdin (tope de 1 s; solo se lee en este caso) con `claude-<8 primeros caracteres de session_id>`. `label` (nombre mostrado, nunca la ruta del socket): `--label`, si no, para identidades derivadas (`uds:` o `claude-…`), `<carpeta de cwd>·<sufijo corto de la identidad>` (`presenceLabel`, p. ej. `Workspace·61164`); una sesión con nombre dado por `--session` se muestra con ese nombre. Sin `--cwd` ni cwd del hook, usa el directorio actual. `agent` usa la misma identidad como `--notify` por defecto (`resolveNotify`: `--notify`, `FOREMAN_NOTIFY`, `uds:<socket>`; la del socket nunca dentro de un agente, con `FOREMAN_RUN_ID`) y `--dry-run` imprime `Notify: <sesión> (from <origen>)`. `launch()` quita `CLAUDE_CODE_MESSAGING_SOCKET` y `CLAUDE_CODE_MESSAGING_TOKEN` del entorno de todo hijo (`withoutSessionCredentials`).
- **Caducidad:** `isPresent` / `livePresence`: una presencia sin actualizar en 15 min (`idle`, `IDLE_TTL_MS`) o 60 min (`busy`, `BUSY_TTL_MS`) se considera ida; `gone` borra la fila.
- **API:** `GET /api/presence` (mismo token que el resto) → `[{session, label, state, cwd, started_at, updated_at, agent_count, agents, events}]` solo con las presencias vivas, de la más antigua a la más reciente; `agents` son los runs `running` (no dry-run) con esa sesión en `notify` (como `GET /api/runs`), `events` los últimos 20 eventos `out` de todos los runs que la tienen como `notify`.
- **Oficina 3D (`office.js`; lógica pura en `logic.js`):** despacho dentro de la sala, en la esquina del fondo a la derecha (`SUITE_W` × `SUITE_D`), cerrado por mamparas de cristal bajas al oeste y al frente (la pared del fondo y la derecha son las de la sala) y con alfombra propia granate de borde dorado; mesa grande y hasta `MAX_CEOS` (3) puestos. Las zonas empiezan delante (`ZONES_START_Z`), `ROOM_MIN_W` es 44 y `wallLayout(w, {reserveRight: SUITE_W})` aparta de la esquina los muebles de la pared del fondo. `windowZs` ya no se salta ninguna ventana. `selectCeos` elige las presencias a dibujar (más antiguas primero, empates por nombre, el resto se cuenta aparte) y da a cada una su `label` (`ceoLabelOf`); cada CEO ocupa un hueco estable (`assignSeats`) y `ceoPlacement` da su sitio: `busy`, sentado ante la mesa mirando a la oficina y tecleando; `idle`, de pie junto al cristal, quieto. `ceoLook` le da americana oscura, corbata y camisa blanca. Etiqueta `CEO · <label>` y `directing N agents` (`directingText`). Sin presencia, el despacho está vacío. «Whole office» (`wholeBox`) es solo el suelo y las paredes de la sala. `frameBox` mantiene fija la dirección de la cámara y busca la menor distancia con las 8 esquinas dentro del área libre (sin HUD ni panel), centrando en ella la proyección de la caja (margen de 0,2 m en «Whole office»).
- **Interacción:** al pasar el ratón por un CEO, o por su línea del HUD, un anillo marca a sus agentes (`ceoAgentSet`) y al propio CEO; al pulsarlo se abre el panel `#ceo/<sesión>` con sus agentes y sus últimos eventos. El HUD muestra una línea por CEO vivo encima de «Working now» (`ceoHudLine`). La página sondea `/api/presence` junto al resto; si falla, la oficina sigue sin CEO.
- **Hooks de ejemplo** (los instala la sesión principal con el visto bueno de Pablo, nunca foreman) en `.claude/settings.json` del workspace:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "foreman --config <ruta>/foreman.json presence busy" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "foreman --config <ruta>/foreman.json presence idle" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "foreman --config <ruta>/foreman.json presence gone" }] }]
  }
}
```

## Personas

Ficheros Markdown con front matter: `name`, `size`, `skills` (rutas de ficheros relativas a la raíz que se añaden al prompt), `dir` y, opcionalmente, `mode` (`read|write`, por defecto `write`), `allowed_tools` y `disallowed_tools`, seguido del cuerpo con las instrucciones. `buildPrompt` usa `preamble` de la configuración en lugar del texto fijo `ROLE` del original: prompt = preamble + cuerpo + skills + `# Task`.

## Orden de trabajo

1. Núcleo: configuración, personas, runner `claude`, tracker `file`, comando `agent` y tests.
2. Rutinas: `run`, `list`, `install`, `uninstall` y tests.
3. Runners `codex`, `agy` y `opencode`, plugins ejecutables (tracker `command` y cupo) y fallback, con sus tests.
4. Tracker del trabajo: como plugin `command` en el workspace del trabajo. Si es un gestor común con API pública (Jira, Linear, GitHub Issues…), puede entrar como tracker integrado, configurable por URL y token desde variables de entorno.
5. README breve con un ejemplo de punta a punta usando el tracker `file`, y `package.json` listo para `npm publish` (sin publicar).

## Fase 2: foreman autónomo (después del paso 5; no empezar sin que se pida)

Objetivo: que quien instale foreman lo tenga todo sin conectar nada (tareas, historial, memoria y una interfaz web), y que quien quiera siga conectando su propio gestor como ahora.

- **Almacén propio** en SQLite con `node:sqlite` (sigue sin dependencias; sube `engines` a Node ≥ 22.13): `<raíz>/.foreman/foreman.db`. Tablas: tareas (estado `open|in_progress|done`, prioridad, asignado, proyecto, notas), comentarios de tarea, ejecuciones (rutina o persona, candidato, estado, inicio, fin, duración, ruta de logs), informes con sus hallazgos, y memoria.
- **Dos papeles separados:** el **historial** (ejecuciones, informes y memoria) se guarda **siempre** en el almacén local, haya o no tracker externo. Las **tareas** van a `tracker`, que pasa a ser `local` por defecto; `command` y `file` siguen igual. Con tracker externo, los informes se publican en él y además quedan en local.
- **CLI de tareas para personas y agentes:** `foreman task list|show|add|update|done|comment` (con `--json`). Con tracker `local` opera en SQLite; con `command`, añade al contrato las operaciones `list_tasks`, `update_task` y `comment_task` (opcionales: si el plugin responde `{"error": "unsupported"}`, se avisa).
- **Memoria:** notas con ámbito (`persona:<nombre>`, `project:<id>`, `routine:<nombre>` o global) y búsqueda FTS5. Se escriben con `foreman memory add|list|search|rm` o con un campo opcional `memory: [{scope, text}]` en el JSON del informe de una rutina. Al construir un prompt se inyectan las notas de su ámbito (con tope de tamaño configurable).
- **Interfaz web:** `foreman serve [--port 4317] [--host 127.0.0.1]`, con `node:http` y HTML, CSS y JS estáticos servidos desde el paquete, sin build. Muestra un tablero de tareas, las rutinas con su última ejecución y un botón «ejecutar ahora», los informes con sus hallazgos y la memoria editable. Lee y escribe el mismo SQLite mediante una API JSON local. Por defecto escucha solo en localhost.
- **Hecho en el paso 9** (`src/server.js` y `src/web/`): token **siempre**, de `FOREMAN_TOKEN` o aleatorio al arrancar; se imprime la URL con él y al abrirla se guarda en una cookie `HttpOnly; SameSite=Strict` y se redirige a `/` sin el token. La API (`/api/...`) lo exige en cada petición (cookie o `Authorization: Bearer`). La cabecera `Host` debe ser una de las direcciones esperadas (contra DNS rebinding): en loopback, la de escucha y `localhost:<puerto>` (más `127.0.0.1` y `[::1]` si escucha en `localhost`); con `--public-url <origen>`, solo la de esa URL, que es además la que se imprime (obligatoria con `--host 0.0.0.0` o `::`, error de uso si falta; con https la cookie lleva `Secure`); con otro host, solo `host:puerto`. Un `Origin` que no corresponda se rechaza; las escrituras exigen `Content-Type: application/json` y un objeto JSON (cuerpo de hasta 1 MB). Cabeceras CSP `'self'`, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`. Con `--host` fuera de loopback se avisa de que queda expuesto a la red. «Ejecutar ahora» lanza `foreman --config <config> routines run <rutina>` como proceso hijo separado (`detached`, sin esperar) y responde 409 si el candado de la rutina está ocupado. La web no tiene build: HTML, CSS y JS de módulo, con los datos insertados siempre como texto. La portada es una oficina 3D (`src/web/office.js`, Three.js 0.160.0 desde jsDelivr, única excepción a CSP `'self'` en `script-src`); todos los paneles (tareas, rutinas, ejecuciones, informes, memoria) están en `src/web/app.js` y, sin WebGL, se muestran como página simple. Migración 4: `runs.work_dir` (directorio de trabajo del agente), que la API expone como `repo`.
- **Esquema y migraciones (hecho en el paso 6):** `src/store.js`. Tablas `meta`, `tasks`, `runs`, `reports` y `findings`; WAL, `foreign_keys` y `busy_timeout`. `meta.schema_version` guarda la última migración aplicada; las migraciones son una lista que solo crece (nunca se edita una publicada), cada una se aplica en su transacción junto con la subida de versión, y una base más nueva que el código se rechaza. Los comentarios y la memoria llegan como migraciones nuevas en los pasos 7 y 8. Con tracker `local`, `publishReport` no hace nada: el informe ya lo guarda el historial. En dry-run se registra la ejecución, no el informe.
- **Hecho en el paso 7:** migración 2 con `task_comments` y `runs.pid`. Al abrir el almacén, las filas `running` cuyo PID ya no existe pasan a `error` con resumen `process gone` (las anteriores a la migración, sin PID, no se tocan). `bin/foreman.js` silencia solo el `ExperimentalWarning` de SQLite (Node 22/24) y carga la CLI después, con `import()` dinámico.
- **Hecho en el paso 8:** migración 3 con la tabla `memory` (`scope`, `text`, `author`, fechas). El índice FTS5 (`memory_fts` y sus triggers) **no** va en la migración: Node 22.13 trae SQLite sin FTS5 (Node 22.23 y 24 sí lo traen). `ensureMemoryIndex()` lo crea y lo reconstruye al abrir el almacén si SQLite tiene FTS5, y si no, quita los triggers para que las escrituras sigan funcionando; entonces `memory search` usa `LIKE` con todas las palabras. Los prompts reciben `# Memory` con las notas más recientes de sus ámbitos (agente: `global` + `persona:<n>`; rutina: `global` + `routine:<n>` + `project:<id>`), justo antes de `# Task` en el agente y tras las tareas abiertas en la rutina, hasta `memory_max_bytes` (8192 por defecto; 0 la desactiva). Sin notas, no hay sección. Los errores de uso imprimen solo el mensaje y `Run foreman --help for usage.`
- **Orden:** 6) almacén, tracker `local` por defecto e historial de ejecuciones (hecho); 7) CLI de tareas (hecho); 8) memoria (hecho); 9) `serve` (hecho). Cada paso, con sus tests y publicable por sí solo.

## Adopción en Devetty (después; no se hace aquí)

En el workspace de Devetty, con foreman instalado por npm (o este repo en `proyectos/foreman/`):
- `tools/tack_tracker.py`: plugin tracker ejecutable sobre `tools/tack.py` (lee la operación por stdin y responde JSON), equivalente a `report_to_tack()`, `add_task` y `add_report`.
- `tools/quota_usage.py`: plugin de cupo ejecutable sobre `tools/usage.py`, equivalente a `quota_status()`.
- `config/foreman.json`: fusión de `config/routines.json` y `config/agent_tiers.json`, con el preamble del CEO.
- Retirar `tools/agent.py` y `tools/routines.py`, actualizar `tools/blog_weekly.py` (hoy invoca `tools/agent.py` por CLI; pasará a `foreman agent`) y los docs, y reinstalar los timers.
