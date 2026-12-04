# crewboss

Orquestador agnóstico de agentes de IA por CLI: lanza **agentes** (personas en `.md`) y **rutinas programadas** (timers de systemd) que analizan o corrigen algo y publican un informe con hallazgos en un **gestor de tareas** enchufable.

Lo usarán dos sitios distintos, así que **nada del código puede asumir ninguno de ellos**:
- **Trabajo**: solo Claude Code (`claude`) y el gestor de tareas de la empresa.
- **Devetty** (proyecto personal): `codex`, `agy` y `opencode`, con el gestor «Tack» y comprobación de cupo propia. Lo adoptará después por configuración y plugins (ver «Adopción en Devetty»).

Se distribuye por npm para que cualquiera lo instale: paquete **`crewboss`**, binario **`crewboss`**.

## Estado

Pasos 1–3 y 5 del «Orden de trabajo» hechos; el 4 (tracker del trabajo, iERP) está aplazado y documentado fuera de este repo. La versión original en Python ya está portada y retirada del repo: el comportamiento de referencia es el de `src/` y sus tests en `test/`. Los cambios publicados están en `CHANGELOG.md`.

## Reglas

- Node ≥ 22.13 (por `node:sqlite`), módulos ES (`"type": "module"`) y **sin dependencias** (ni de ejecución ni de desarrollo): solo la librería estándar de Node.
- Tests con `node:test` y `node:assert`. Los procesos (`spawn`) y los relojes se inyectan para poder simularlos: ningún test llama a un CLI real ni a una red.
- En duties y dots, el parser tolera entradas defectuosas en `findings`, `actions` y `memory` sin perder los mensajes validados; registra los descartes en el log de la ronda. `parseReport` para rutinas conserva la validación estricta. Los errores visibles en el chat deben usar un aviso breve y sin texto técnico de la excepción.
- Prohibido en el código: Devetty, Tack, microapps, Gemini o cualquier nombre de empresa, producto o persona. Lo específico va en la configuración o en plugins de quien lo use.
- Nada de alias, capas de compatibilidad ni flags legacy del original: un único modelo limpio.
- Ejecuta las suites con tope de tiempo y memoria: `bash -c 'ulimit -v 2000000; timeout 120 node --test'`. En macOS `ulimit -v` no se puede fijar (la suite corre igual, sin tope) y no hay `timeout`: usa `bash -c 'perl -e "alarm 120; exec @ARGV" node --test'`. Si en Linux V8 no arranca con ese tope, usa `timeout 120 node --max-old-space-size=1536 --test`.
- Código y mensajes de la CLI en inglés. Este documento está en español.
- Si stdout se cierra mientras crewboss escribe (EPIPE, p. ej. `crewboss … | head -1`), cualquier comando sale en silencio con código 0 (`bin/crewboss.js`): no se imprime «Error: write EPIPE».

## Interfaz

Paquete npm con `"bin": {"crewboss": "bin/crewboss.js"}`; código en `src/`, tests en `test/`.

```
crewboss init [--dir DIR] [--force] [--json]
crewboss [--config PATH] agent <persona> "<task>" [--size small|medium|large] [--mode read|write]
               [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE] [--run-id ID]
crewboss [--config PATH] personas list [--json]
crewboss [--config PATH] routines list
crewboss [--config PATH] routines run <name> [--dry-run]
crewboss [--config PATH] routines install | uninstall
crewboss [--config PATH] dot add <name> [--persona P] [--size small|medium|large] [--mode read|write] [--brief-at HH:MM] [--rules TEXT] [--json]
crewboss [--config PATH] dot list [--json]
crewboss [--config PATH] dot show <name|id> [--json]
crewboss [--config PATH] dot update <name|id> [--name N] [--persona P|--no-persona] [--size S|--no-size] [--mode read|write] [--brief-at HH:MM|--no-brief] [--rules TEXT|--no-rules] [--json]
crewboss [--config PATH] dot rm <name|id> [--with-duties] [--json]
crewboss [--config PATH] dot say <name|id> "<texto>" [--json]
crewboss [--config PATH] duty add "<objetivo>" [--title T] [--persona P] [--size small|medium|large] [--mode read|write] [--project P] [--assignee A] [--dot D] [--timeout-minutes N] [--json]
crewboss [--config PATH] duty update <id> [--title T] [--goal G] [--persona P|--no-persona] [--size S|--no-size] [--mode read|write] [--project P|--no-project] [--assignee A|--no-assignee] [--dot D|--no-dot] [--timeout-minutes N|--no-timeout-minutes] [--json]
crewboss [--config PATH] duty list [--status active|paused|done|all] [--dot D] [--json]
crewboss [--config PATH] duty show|pause|resume|rm <id> [--json]
crewboss [--config PATH] duty run <id> [--dry-run] [--json]
crewboss [--config PATH] duty wake <id> [--reason "<texto>"] [--json]
crewboss [--config PATH] duty say <id> "<texto>" [--json] | duty say --ref <ref> "<texto>" [--json]
crewboss [--config PATH] duty messages <id> [--limit N] [--json]
crewboss [--config PATH] tick
crewboss [--config PATH] task list [--project P] [--status open|in_progress|done|all] [--assignee A] [--done-since DATE] [--json]
crewboss [--config PATH] task projects [--json]
crewboss [--config PATH] task tidy [--stale-days N] [--dry-run] [--json]
crewboss [--config PATH] task show <id> [--json]
crewboss [--config PATH] task add <project> "<title>" [--notes N] [--priority high|medium|low] [--assignee A] [--json]
crewboss [--config PATH] task update <id> [--title T] [--notes N] [--status S] [--priority P] [--assignee A] [--json]
crewboss [--config PATH] task done <id> [--json]
crewboss [--config PATH] task comment <id> "<text>" [--author A] [--json]
crewboss [--config PATH] memory add "<text>" [--scope S] [--author A] [--json]
crewboss [--config PATH] memory list [--scope S] [--limit N] [--json]
crewboss [--config PATH] memory search "<query>" [--scope S] [--limit N] [--json]
crewboss [--config PATH] memory rm <id> [--json]
crewboss [--config PATH] serve [--port 4317] [--host 127.0.0.1] [--public-url URL] [--ui DIR]
crewboss [--config PATH] mcp
crewboss [--config PATH] mod search [query] [--json] [--limit N]
crewboss [--config PATH] notify [--kind blocked|question|note] [--run ID] [--json] "<message>"
crewboss [--config PATH] inbox [--run ID] [--json]
crewboss [--config PATH] events [--follow] [--since ID] [--run ID] [--all] [--limit N] [--json]
crewboss [--config PATH] say <run id> "<message>" [--no-remember] [--json]
crewboss [--config PATH] presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]
```

(`agent` también acepta `--notify <sesión>`, o `CREWBOSS_NOTIFY`; ver «Canal agente ↔ lanzador».)

`mcp` sirve JSON-RPC 2.0 por stdin/stdout (un JSON por línea, solo protocolo en stdout). Expone `agent_start`, `run_show`, `runs_list`, `events`, `say`, `projects_list`, `task_list`, `task_show`, `task_add`, `task_update`, `task_done`, `task_comment`, `memory_add`, `memory_list`, `memory_search`, `memory_remove`, `routines_list`, `routine_run`, `dot_add`, `dot_list`, `dot_show`, `dot_update`, `dot_remove`, `dot_say`, `duty_add`, `duty_update`, `duty_list`, `duty_show`, `duty_messages`, `duty_say`, `duty_pause`, `duty_resume`, `duty_remove`, `duty_run` y `personas_list`. Recarga la configuración cuando cambia el fichero, conservando la anterior si es inválida o cambia `root`. `agent_start` reserva una fila `runs` con PID nulo antes de lanzar un proceso separado y devuelve su ID inmediatamente. El hijo recibe `agent --run-id ID`, que reclama atómicamente esa fila y falla si el ID no corresponde a una ejecución de agente pendiente con esa persona; este flag es interno y no crea un segundo run. `routine_run` lanza otro proceso separado y devuelve su PID.

En systemd, la unidad `tick` usa `KillMode=process` para que las ejecuciones desacopladas de duties y dots sobrevivan al cierre del proceso oneshot. En launchd, esos procesos se lanzan en su propio grupo de procesos desacoplado.

La configuración se busca en `--config`, después en `$CREWBOSS_CONFIG` y por último en `./crewboss.json`. La **raíz** del workspace usuario es la clave opcional `root` (relativa a la carpeta del fichero de configuración, o absoluta; debe existir y ser una carpeta, si no es un `ConfigError` con el valor y la ruta resuelta) o, sin ella, la carpeta del fichero de configuración. Todas las rutas relativas se resuelven contra la raíz (`resolveRoot` en `src/config.js`, que deja el resultado en `config.root`), y es también el `cwd` de colectores y plugins, el `WorkingDirectory` de las unidades de systemd y launchd y la base de `agent --dir`. Los logs, el almacén `.crewboss/` y los informes del tracker `file` quedan dentro de esa raíz: el workspace usuario debe ignorarlos en su `.gitignore`.

## Configuración (`crewboss.json`)

```json
{
  "root": ".",
  "personas_dir": "agents",
  "logs_dir": "logs/crewboss",
  "ui": "office",
  "preamble": "Texto opcional que se antepone a todo prompt (reglas del workspace).",
  "write_instructions": "Texto opcional que se añade a las rutinas en modo write.",
  "unit_prefix": "crewboss-",
  "memory_max_bytes": 8192,
  "memory": {"remember_answers": true},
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

- `ui`: opcional; ruta no vacía a una carpeta estática con `index.html`, relativa a `root` o absoluta. `loadConfig` solo resuelve la ruta; `serve` comprueba al arrancar y al recargar que exista, sea carpeta y contenga `index.html`. Si no, da un `ConfigError` con el valor y la ruta resuelta. `serve --ui DIR` la sobrescribe, con DIR relativa al directorio actual.
- `ui: "mod:<nombre>"` selecciona la carpeta UI de un mod configurado; falla si el mod no declara `ui`. La carpeta del mod debe contener `index.html` al cargar el manifiesto.
- `root`: opcional; ver arriba. `crewboss serve` recarga `crewboss.json` al cambiar, pero si cambia la raíz conserva la configuración anterior y avisa de que hay que reiniciarlo (el almacén ya está abierto en la raíz antigua).
- `tiers`: exactamente `small`, `medium` y `large`; cada uno, lista de candidatos `{tool, model, effort?, paid?}` de más barato a más caro. `paid` es opcional y vale `false` por defecto. `tool` tiene que ser un runner existente.
- `tracker.type`: `local` (por defecto: tareas en el almacén SQLite), `file` (ficheros) o `command` (plugin ejecutable, ver «Plugins»).
- `tasks.stale_after_days`: opcional, entero de 1 a 365; activa `task tidy` sin flag y su unidad diaria a las 07:00 locales al instalar rutinas. No lanza un agente.
- `quota`: `null`, o bien un plugin ejecutable `{"command": [...]}`.
- `channel`: `null`, o un plugin ejecutable `{"command": [...], "options": {...}, "timeout_seconds": 30}`; ver «Plugins».
- Una rutina indica `size` (elige de `tiers`) **o** `tool` + `model` (+ `effort`), nunca ambos. `mode` vale `read` (por defecto) o `write`. Opcionales: `allowed_tools` y `disallowed_tools` (listas) y `options` (objeto libre que crewboss ignora, para que lo lean los colectores). Cualquier otra clave es un error.
- El `prompt` de una rutina debe ser un fichero existente dentro de la raíz.
- `project` y `assignee` son cadenas opacas no vacías: solo las interpreta el tracker.
- Valida la configuración al cargarla, con errores claros y rechazando claves desconocidas (ver `loadConfig`, `loadTiers` y `loadRoutines` en `src/config.js`).

## Mods instalados

Un mod es una carpeta instalada en `<root>/.crewboss/mods/<nombre>/`, con `crewboss-mod.json`. El manifiesto admite únicamente `name` obligatorio (debe cumplir `NAME_RE` y coincidir con `<nombre>`), `description` opcional de tipo string, `personas` opcional (carpeta de `.md`), `routines` opcional (misma forma y validación que las rutinas del workspace), `services` opcional (lista de `{name, description?, command}`; `command` es un argv no vacío) y `ui` opcional (carpeta con `index.html`). Los servicios rechazan claves y nombres duplicados. Los argumentos de comando que empiezan por `./` se resuelven desde la carpeta del mod y, como prompts y skills, deben permanecer dentro de ella incluso mediante symlinks. Los demás argumentos se pasan sin cambios. El `dir` de la persona sigue relativo a la raíz del workspace.

En `crewboss.json`, `mods` es un objeto `{ "<nombre>": { "source": "...", "commit": "...", "routines": ["<rutina>"], "services": ["<servicio>"] } }`. `source` y `commit` son strings opcionales no vacíos; las instalaciones por Git guardan el source original y el SHA completo. Solo las rutinas y servicios listados se activan; los nombres desconocidos son error. Una rutina o servicio activado se llama `<mod>-<nombre>`; los nombres duplicados con rutinas del workspace son error. Su colector corre con `cwd` = raíz del workspace y `CREWBOSS_MOD_DIR` = carpeta del mod. Si falta la carpeta o el manifiesto, `loadConfig` da `ConfigError` con la ruta y `crewboss mod install`. La opción `skipMods` de `loadConfig` valida la forma de `mods` pero omite leer sus carpetas para el instalador.

`crewboss mod add <source> [--ref REF] [--yes] [--json]`, `mod list [--json]`, `mod update <nombre> [--ref REF] [--yes] [--json]`, `mod remove <nombre> [--yes]` y `mod install [--json]` gestionan los checkouts. Git se lanza por `spawn` sin shell y se inyecta en tests; ningún test llama a Git real ni a la red. Las operaciones llevan un lock compartido. Add y update piden confirmación tras mostrar comandos y cambios; sin TTY se necesita `--yes`. La escritura de `mods` es atómica y normaliza el JSON a dos espacios y salto final, manteniendo el orden de claves. `crewboss.json` no admite comentarios, ya que es JSON estricto.

`mod search [query] [--json] [--limit N]` consulta la API de GitHub por el topic `crewboss-mod` (20 resultados por defecto, máximo 50), con `fetch` inyectable, timeout de 15 s y `GITHUB_TOKEN` opcional. Señala los repositorios ya instalados. Git cierra stdin, desactiva prompts y mata el grupo de procesos tras 300 s para clone/fetch o 60 s para operaciones locales. Los fallos de autenticación al clonar URLs GitHub/HTTPS sugieren credenciales o una URL SSH.

La búsqueda de personas usa primero `personas_dir`, luego los mods. `<mod>/<persona>` elige siempre la persona del mod; una coincidencia no cualificada en dos mods es error con ambos nombres cualificados. Las listas de personas y rutinas en MCP y la API de rutinas exponen `mod` (`null` para elementos del workspace). `routines list` muestra el mod. `.crewboss/` permanece ignorado por Git; la entrada `mods` de `crewboss.json` se versiona. Los prompts del mod entran en el agente y sus colectores ejecutan comandos: solo se activan mods de confianza.

## Plugins (contratos)

Los plugins son **ejecutables en cualquier lenguaje**. crewboss los lanza sin shell, con `cwd` = raíz, les escribe **un** JSON por stdin, cierra stdin y lee **un** JSON de stdout. Si el proceso sale con código distinto de 0, supera su `timeout_seconds` (por defecto 60) o no devuelve JSON válido, es un error (con el final de stderr en el mensaje). El grupo de procesos se mata al vencer el timeout, igual que el colector.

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
| `list_projects` (opcional) | `{}` | `[ {"id": "...", "name": "..."} ]`; si falta o no está implementado, crewboss deriva los IDs de proyecto de `list_tasks` |
| `list_tasks` (opcional) | `{project?, status?, assignee?, ids?}`; sin `status`, las que no están hechas; `"all"`, todas | lista de tareas `{id, title, project, notes, status, priority, assignee, updated_at?, done_at?, comments?}`; fechas ISO 8601 con offset |
| `update_task` (opcional) | `{id, changes: {title?, notes?, status?, priority?, assignee?}}` | la tarea actualizada, con `updated_at?` y `done_at?` opcionales |
| `comment_task` (opcional) | `{id, author, body}` | el comentario o `null` |

`priority` vale `"high"` o `"medium"` en las tareas que crean las rutinas; `crewboss task add` también admite `"low"`. `status` vale `open`, `in_progress` o `done`. `task show` usa `list_tasks` con `{ids: [id], status: "all"}` y `task done` usa `update_task` con `{status: "done"}`. Si el plugin responde `{"error": "unsupported"}`, se avisa y se sale con 2. El tracker `file` admite también los comandos de tareas. Cualquier otro fallo del tracker se convierte en `TrackerError`, que define el paquete.

El tracker `file` integrado implementa el mismo contrato en proceso: guarda las tareas en `<dir>/tasks.json` (ids uuid cortos, `status: "open"` mientras estén abiertas; se pueden actualizar con `crewboss task`) y cada informe en `<dir>/<source>/<YYYYmmdd-HHMM>[-n].md` y `.json`. Sirve para probar y para quien no tenga API.
`task list --done-since`, `GET /api/tasks?done_since=` y MCP `task_list.done_since` incluyen tareas abiertas y en progreso, más las terminadas desde el instante indicado; una fecha sola usa medianoche local. Las tareas terminadas sin `done_at` quedan fuera. `task tidy` devuelve tareas en progreso sin actividad a `open` mediante `update_task` y añade un comentario mediante `comment_task`; omite y señala las que carecen de `updated_at`.

**Quota (opcional)** (`{"command": [...], "timeout_seconds": 30}`):

```
stdin:  {"candidate": {"tool", "model", "effort"?, "paid"}}
stdout: {"skip": null}   o   {"skip": "motivo"}
```

Si devuelve un motivo, se salta ese candidato. Si el plugin falla, también se salta, con motivo `quota check failed: …`. Con `--model` (candidato forzado) el cupo solo se avisa. Sin plugin, nunca se salta ninguno.

**Channel (opcional)** (`{"command": [...], "options": {...}, "timeout_seconds": 30}`). Una ejecución por mensaje saliente:

| `op` | `args` | `result` |
|---|---|---|
| `send` | `{duty: {id, title}, dot: {id, name} \| null, kind: "message|question|error", text, message_id: N}` | `{ref: "identificador externo"}` o `{ref: null}` |

El JSON de entrada es `{"op":"send","options":{...},"args":{...}}`; el de salida es `{"result":{"ref":...}}` o `{"error":"motivo"}`. `options` se entrega sin interpretar. Tras cada ejecución se envían los mensajes salientes pendientes; `tick` reintenta los de todas las duties, incluso si ninguna vence. El éxito guarda `delivered_at` y `ref`; un fallo deja el mensaje pendiente y escribe un aviso. Sin `channel`, los mensajes permanecen en el almacén, visibles por CLI, MCP y API. El plugin externo puede usar `ref` para contestar con `duty say --ref` y enviar texto libre sin respuesta a un `ref` concreto mediante `crewboss dot say <dot>`.

## Runners

Un runner por CLI: construye el comando según el modo `read` o `write`, y el lanzador recoge `answer.md` y `agent.log` con `launch()` de `src/runners/index.js`.

- **stdin cerrado siempre** (`stdio: ['ignore', …]`) en todos los CLIs: si no, Codex se queda colgado.
- Si hay timeout, se lanza con `detached: true` y se mata el grupo entero con `process.kill(-pid, 'SIGKILL')`.

| Tool | read | write |
|---|---|---|
| `claude` | `claude -p <prompt> --model M --output-format text --permission-mode plan` | igual, con `--permission-mode acceptEdits`. En ambos modos, si la rutina o la persona definen `allowed_tools`, se añade `--allowedTools a,b`, y con `disallowed_tools`, `--disallowedTools c,d` |
| `codex`, `opencode` | ver `src/runners/<tool>.js` | ídem |
| `agy` | `-p <prompt> --model M --sandbox --settings <JSON> --output-format text` (`permissions.allow: ["command(*)"]`; el sandbox de agy impone el acceso de solo lectura) | `--model M --output-format text --dangerously-skip-permissions -p=<prompt>` |

- En `claude`, `effort` no aplica: si llega, se ignora y se avisa en `agent.log`. La respuesta es stdout, que va a `answer.md` (y se copia también a `agent.log`).
- Con `--attachment` se añade siempre al prompt `Read the attached context file: <ruta>`; `opencode` además lo recibe con `-f`. `allowed_tools` y `disallowed_tools` solo los aplica `claude` (los demás runners los ignoran y lo avisan en `agent.log`); `effort` lo ignoran `claude` y `opencode` (avisando en `agent.log`).
- Se conserva el **fallback**, en `agent`, rutinas y duties: si un candidato termina con `answer.md` vacío (también si solo contiene espacios) o su parte de `agent.log` dice `no output produced`, se prueba el siguiente del nivel sin límite de tiempo. También se reintenta si, en menos de 60 s, hay una salida distinta de 0 o errores como 429, quota o model_not_found en su parte del log. Se vacía `answer.md` antes de cada intento para no reutilizar la respuesta anterior. Se informa como `Failed at startup: herramienta:model (motivo) -> trying herramienta:model`. Una excepción al lanzar (binario ausente, timeout) cuenta como salida 1 con su duración real, así que un timeout tras una ejecución larga no se reintenta. Con `--model` no hay reintentos.
- Los candidatos con `paid: true` se excluyen salvo `--allow-paid`. Las rutinas nunca usan candidatos de pago.

## Comportamiento de rutinas

1. Candado por rutina en `<logs_dir>/routines/<rutina>.lock`, creado con `open(…, 'wx')` y el PID dentro. Si existe y ese PID ya no vive (`process.kill(pid, 0)` da `ESRCH`), se borra y se reintenta una vez. Si está ocupado, se publica un informe `skipped`. Se borra al terminar, también en error.
2. Selección de candidatos (nivel o tool fijo + plugin de cupo). Si no queda ninguno, informe `skipped`.
3. `collect` opcional, ejecutado con shell en la raíz, `stdin` cerrado, `detached: true` y timeout que mata el grupo con `process.kill(-pid, 'SIGKILL')`. La salida va a `collect.txt`; si supera unos 60 KB, se pasa como fichero adjunto o por ruta.
4. Prompt = preamble + fichero de la rutina + tareas abiertas del proyecto (`open_tasks`) + datos recogidos + instrucción de modo (`write_instructions` en write).
5. La respuesta debe terminar en un bloque JSON `{status, summary, findings:[{severity, title, evidence, proposal, project?}], notify?, memory?}`. El agente solo puede devolver `status` `ok` o `issues`; `error` y `skipped` los pone crewboss. `memory: [{scope, text}]` solo admite `routine:<rutina>` y `project:<proyecto>`; se guarda en la memoria salvo en `--dry-run`, donde solo se imprime. Se valida con `parseReport` (`src/routines.js`).
6. Los hallazgos `high` y `medium` se convierten en tareas, deduplicadas contra las abiertas por (título, asignado). Un hallazgo puede llevar `project` (cadena no vacía sin espacios al borde; si no vale se ignora): su tarea se deduplica y se crea en ese proyecto, y las abiertas se consultan una vez por proyecto distinto; sin él, el de la rutina. El informe se publica siempre en el proyecto de la rutina. Cada finding guarda el id de su tarea, existente o nueva.
7. **Exactamente un informe por ejecución**, también en error y skipped: el error lleva el final de `agent.log`, `answer.md` y `collect.txt`. Los datos recogidos van en un `<details>` de hasta unos 50 KB. `notify` se queda como línea en el cuerpo y no envía nada.
8. Logs en `<logs_dir>/routines/<rutina>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md`, `collect.txt` y `status.json`.
9. `--dry-run` ejecuta el colector y el agente, pero el agente va **siempre en modo `read`** (con la instrucción de solo lectura, aunque la rutina sea `write`); lee tareas para simular la deduplicación, imprime el informe y las tareas previstas, y no escribe nada en el tracker.
10. `install` elige el programador del sistema (`src/schedule.js`): en macOS, un agente de launchd por rutina activa (`~/Library/LaunchAgents/<prefijo><rutina>.plist`, `src/launchd.js`), traduciendo `schedule` de `OnCalendar` a `StartCalendarInterval` (atajos, días de la semana, fechas sin año, horas y minutos con listas, rangos y pasos; lo demás se rechaza antes de escribir nada) y cargándolo con `launchctl bootstrap gui/<uid>`; en Linux, `install` crea un `.service` y un `.timer` de usuario por rutina activa, con `OnCalendar` = `schedule`, y retira los de rutinas desactivadas o borradas. `uninstall` los quita todos. El nombre de las unidades lleva el prefijo `unit_prefix` (por defecto `crewboss-`). `ExecStart` = `<node> <ruta absoluta de bin/crewboss.js> --config <config> routines run <rutina>`, con `PATH` y `HOME` del entorno, como en el original. `<node>` lo da `stableNodeCommand` (`src/node-command.js`), no `process.execPath`, que es una ruta versionada que deja de existir al actualizar Node (mise, nvm, Homebrew): busca en el `PATH` guardado en la unidad el primer `node` ejecutable cuya ruta no tenga versión (`26.10.0`, `v22.1.0`, `node@22`) y que sea el mismo fichero que el Node en marcha (p. ej. `/opt/homebrew/bin/node`, por symlink) o esté en un directorio `shims` (mise, asdf, que eligen la versión ellos mismos); si no hay ninguno, `/usr/bin/env node`, que resuelve `node` con el `PATH` guardado al ejecutar. En launchd, lo mismo en `ProgramArguments`.

`routines install` también instala cada servicio activado con nombre `<unit_prefix>service-<mod>-<servicio>`. En Linux crea solo un `.service` de usuario con `Type=simple`, `Restart=always`, `RestartSec=10`, `WantedBy=default.target`; lo habilita y reinicia al reinstalar. La descripción visible es `crewboss service <mod>-<servicio>`, sin repetir `service-`. En macOS crea un LaunchAgent con `KeepAlive` y `RunAtLoad` verdaderos; su etiqueta conserva el nombre completo con prefijo. Ambos usan la raíz como directorio de trabajo y reciben `PATH`, `HOME`, `CREWBOSS_CONFIG` y `CREWBOSS_MOD_DIR`. Al renderizar el comando del servicio, `node` se sustituye por `stableNodeCommand` igual que en las rutinas. Cualquier otro ejecutable sin barra se busca en el `PATH` guardado y se fija como ruta absoluta al instalar; si no hay uno ejecutable, la instalación falla con el nombre del servicio y del comando antes de escribir unidades o plists. Las rutas absolutas y las rutas `./` ya resueltas desde el directorio del mod se conservan. Los servicios desactivados o retirados se detienen y eliminan; `uninstall` los quita todos.

## Dots

Un **dot** es un asistente personal al que el usuario habla en lenguaje natural y que posee responsabilidades continuas (duties) trabajando entre conversaciones. Se apoya directamente sobre `duties` sin duplicarlas.

- **Almacén (migración 13):** añade la tabla `dots` (`id` hex corto, `name` único, `persona`, `size`, `mode` `read|write` por defecto `write`, `rules` texto por defecto vacío, `brief_at` `'HH:MM'` local opcional, `last_brief_on` fecha local opcional, `created_at`, `updated_at`) y las columnas `duties.dot_id` (clave foránea opcional con `ON DELETE SET NULL`) y `duties.role` (`responsibility|home`, por defecto `responsibility`). Al crear un dot se crea en la misma transacción su **home duty** (`role = 'home'`, objetivo `"be <name>'s home conversation"`, activa y con `next_check_at = NULL`), de modo que mensajes, canal, enrutado por `ref` y `awaiting_reply` reutilizan `duty_messages` sin cambios. Las listas de duties por defecto excluyen las home duties y `duty rm` rechaza borrar una home duty directamente.
- **Turno del dot y marco:** al ejecutar una home duty se usa el marco de asistente en lugar del marco de duty: identidad (`<name>`), reglas del dot por encima de la guía general de aprobación, estado de sus responsabilidades (estado, próximo chequeo, último resumen y pregunta pendiente), conversación reciente (ventana de 30 mensajes / ~8 KB), memoria de los ámbitos `global`, `dot:<id>` (ámbito válido en `src/memory.js`) y `persona:<nombre>`, hora local e instrucciones de uso de la CLI de `crewboss` disponible en `PATH` (`duty add|list|show|update|pause|resume|rm|say`, `agent`, `task`, `memory`), más indicaciones para preferencias (`PREFERENCE:`) y permisos (`APPROVED:`/`DENIED:`). Cada mensaje tiene como máximo 200 caracteres y 1–2 frases, sin listas y con una cifra como máximo salvo que el usuario pida números; los detalles solo se dan si los pide. Se envía un único mensaje por turno, salvo que el usuario pida varias cosas; los turnos proactivos envían como máximo uno. Si hay más detalle, se ofrece en una frase y solo se entrega cuando lo pidan. Las preferencias `PREFERENCE:` del usuario sobre contenido y frecuencia se aplican dentro de este límite. El detalle se guarda en `summary`, `actions` y `findings`, no en `messages`. Los mensajes salientes de más de 300 caracteres se conservan completos y anotan `long message: N chars` en `agent.log`. En el JSON final de una home duty, `next_check_in_minutes` es opcional (ausente o `null` programa un heartbeat a los 180 minutos; presente se acota entre 15 min y 7 días). En una ronda de heartbeat sin mensajes sin leer, motivos de despertar ni resumen diario, el dot revisa responsabilidades y objetivos, inicia o ajusta una responsabilidad, lanza un agente o propone una idea útil, y comunica en un mensaje breve qué está haciendo; calla solo si no hay nada útil. Las notas de memoria devueltas se guardan en `dot:<id>`.
- **Respuestas inmediatas y aislamiento en `tick`:** `dot say` y `duty say` dirigidos a una home duty lanzan inmediatamente un proceso separado `crewboss duty run <home id>` (propiedad del núcleo, no del canal). Si la home duty está bloqueada por un turno en curso, el mensaje queda sin leer y al terminar el turno pasa a vencido inmediatamente; `tick` recoge las home duties vencidas (por mensaje, chequeo ocioso o resumen diario) y las lanza en procesos separados **antes** de ejecutar las responsabilidades secuencialmente, de modo que un turno del dot nunca espera detrás de una responsabilidad larga.
- **Responsabilidades y reglas:** las duties con `dot_id` heredan las `rules` del dot (inyectadas encima de la guía genérica de aprobación), su `persona` cuando la duty no define una propia, la memoria `dot:<id>` y su identidad en el canal saliente (`args.dot = {id, name}` junto a `args.duty = {id, title}`). Los avisos `messages` de una responsabilidad se guardan como `update` privado, visible en su actividad y no entregado por el canal. La migración 15 añade este tipo al almacén. Cada update despierta la home duty con `wakeDuty` y el motivo `update from <título>`; el prompt del dot incluye los updates sin leer, ordenados del más antiguo al más reciente, y los marca leídos al terminar una ronda real, nunca en dry-run. El dot comunica al usuario cada resultado concreto (publicación, entrega, métrica que cambió, dinero, bloqueo o decisión necesaria) en una frase breve; agrupa varias novedades en un único mensaje y calla solo en rondas sin resultados. El resumen diario también lee estos updates. Las preguntas y errores de responsabilidades sí se entregan por el canal con la identidad del dot. Las respuestas a un `ref` de responsabilidad siguen yendo a esa responsabilidad.
- **Resumen diario (`brief_at`):** si `brief_at` está definido, `tick` lanza la home duty una vez por día local a partir de esa hora (`last_brief_on`) con la instrucción de resumen diario (lo más relevante que hicieron las responsabilidades, el progreso o una decisión pendiente, en un único mensaje de un máximo de 200 caracteres).
- **Watches (migración 17):** cada dot puede tener señales baratas de solo lectura (`watches`: nombre, comando, intervalo de 5 a 1440 minutos, salida/hash anteriores, próxima ejecución, error y estado). `tick` ejecuta los watches vencidos antes de lanzar las home duties: shell en la raíz del workspace, stdin cerrado, límite de 60 s con muerte del grupo de procesos y salida limitada a 20 KB. La primera salida establece la referencia; un cambio de hash despierta la home duty con un diff compacto de hasta 1500 caracteres. Tres errores consecutivos la despiertan una sola vez; los errores quedan registrados y los watches pausados no se ejecutan. Un watch nunca lanza un agente por sí mismo. CLI `watch add|list|show|pause|resume|rm|run`, herramientas MCP `watch_*` y API `/api/watches`; `watch run` muestra la salida sin despertar al dot. El marco del dot muestra sus watches y le pide crear señales estables y útiles, eliminar ruido y revisar en cada ronda las fechas de objetivos, memoria y conversación para actuar o pedir permiso ante vencimientos dentro de unas 48 horas.
- **Interfaz:** CLI (`dot add|list|show|update|rm|say`, más `--dot`/`--no-dot` en `duty add|list|update`), MCP (`dot_add`, `dot_list`, `dot_show`, `dot_update`, `dot_remove`, `dot_say`, más `dot` en `duty_add|list|update`) y API HTTP (`/api/dots`, `/api/dots/:id`, `/api/dots/:id/messages`, más `dot` en `/api/duties`) con las mismas reglas de autenticación y origen. `dot show` ofrece la vista de actividad (responsabilidades con estado/próximo chequeo/última ejecución/pregunta pendiente, mensajes recientes, reglas y hora del resumen). `dot rm` rechaza borrar un dot mientras posea responsabilidades activas salvo con `--with-duties` (`with_duties` en MCP/API).

## Duties

Una duty guarda una responsabilidad abierta en lenguaje natural. La migración 11 añade `duties` y `duty_runs`; el ID son ocho caracteres hexadecimales. `duty add` la crea activa y vencida inmediatamente. `duty update` edita `title`, `goal`, `persona`, `size`, `mode`, `project` o `assignee` sin borrar la duty (`--no-persona`, `--no-size`, `--no-project`, `--no-assignee` o `null` en MCP/API los limpian) y actualiza `updated_at`. Si se indica persona, debe existir y ser válida tanto al crear como al actualizar (también por MCP y API HTTP). `duty show` muestra los detalles y las últimas ejecuciones en texto legible; `--json` conserva los datos estructurados. `tick` toma un candado global y ejecuta secuencialmente las duties activas cuyo `next_check_at` ha llegado, cada una con su propio candado. El temporizador de `routines install` invoca `tick` cada cinco minutos (systemd con `Persistent=true`, launchd con `StartInterval=300`); se instala siempre y `uninstall` lo retira.

La ejecución elige candidatos según `duty.size ?? persona.size ?? 'medium'`: el tamaño explícito de la duty prevalece; sin `--size` se guarda `null` para heredar el tamaño de la persona. Aplica el plugin de cupo, excluye los de pago y conserva el fallback al fallar al arrancar. El prompt contiene preámbulo, cuerpo de la persona si existe, objetivo y marco fijo, memoria de `global`, `duty:<id>`, persona y proyecto pertinentes, cinco ejecuciones previas, tareas abiertas del proyecto si lo hay, instrucciones de escritura en modo `write` y hora local. Incluye los últimos mensajes de la conversación y todos los mensajes entrantes sin leer; marca estos como leídos al terminar una ejecución real, nunca en dry-run. No usa `crewboss notify`: la conversación de duties se guarda aparte. En modo `read` solo investiga y propone. La respuesta termina en un único bloque JSON con `summary`, `actions`, `next_check_in_minutes`, `status` (`active|done`), `memory` (lista de textos), `messages` (lista opcional de avisos), `question` (pregunta opcional) y `findings` con la forma de las rutinas. Cada mensaje tiene como máximo 200 caracteres y 1–2 frases, sin listas y con una cifra como máximo salvo que el usuario pida números; los detalles solo se dan si los pide. Se envía un único mensaje por turno, salvo que el usuario pida varias cosas. Si hay más detalle, se ofrece en una frase y solo se entrega cuando lo pidan. Las preferencias `PREFERENCE:` del usuario sobre contenido y frecuencia se aplican dentro de este límite. El detalle va en `summary`, `actions` y `findings`, no en `messages`. Un mensaje saliente de más de 300 caracteres se conserva completo y genera `long message: N chars` en el `agent.log` de la ejecución. El próximo chequeo se limita a 15 minutos–7 días; un valor ausente o inválido usa 24 horas y deja un aviso en `agent.log`. Un error reintenta en una hora y genera un aviso saliente solo al comienzo de una racha de errores. Una `question` pone la duty en espera de respuesta, sin próximo chequeo visible; `tick` la omite hasta que llegue un mensaje. `done` detiene futuras ejecuciones. Las notas se guardan en `duty:<id>`; los hallazgos de prioridad alta o media crean tareas deduplicadas y se publica un informe por ejecución solamente cuando hay proyecto. Los logs se guardan en `<logs_dir>/duties/<id>/<fecha>/`. `duty run --dry-run` imprime candidato y prompt sin lanzar ni guardar ejecución.

**Continuidad, despertar y tiempo por ronda (migración 14).** Con `claude`, la ronda N+1 retoma la conversación de la N: `duties.session_id`/`session_started_at` guardan la sesión (`--session-id <uuid>` al abrirla, `--resume <uuid>` al retomarla; `planSession` en `src/duties.js`). Se retoma solo si la ronda anterior terminó en `ok`/`issues` hace menos de 3 h y la sesión se abrió hace menos de 24 h; si no, sesión nueva. Si al retomar falla el runner, se reintenta una vez con sesión nueva y queda dicho en `agent.log`. `duty wake` pone `next_check_at` a ahora (y quita la espera de respuesta) y acumula motivos en `duties.wake_reasons`; la ronda los lee, los añade al prompt («Te han despertado antes de tiempo…») y los limpia al arrancar. El tope de una ronda es `duties.timeout_minutes` (60 min por defecto, antes 20 fijos).

MCP ofrece `duty_add`, `duty_update`, `duty_list`, `duty_show`, `duty_messages`, `duty_say`, `duty_pause`, `duty_resume`, `duty_remove` y `duty_run` (proceso separado). La API HTTP ofrece las mismas operaciones bajo `/api/duties`: `GET`/`POST /api/duties`, `GET`/`PATCH`/`DELETE /api/duties/:id`, `POST /api/duties/:id/pause|resume|run`, `GET /api/duties/:id/messages` y `POST /api/duties/:id/messages` con `{text}`. Comparte la autenticación y las comprobaciones de origen de las demás rutas. La migración 12 añade `duty_messages` (id, duty_id con `ON DELETE CASCADE`, at, direction `in|out`, kind `message|question|error`, text, ref, delivered_at, read_at) y `duties.awaiting_reply`; la migración 15 añade `update` a los tipos de mensaje. `duty say <id> "<texto>"` acepta hasta 10 000 caracteres, reabre una duty terminada, limpia la espera y programa un chequeo inmediato; `--ref <ref>` identifica la duty por la referencia de un mensaje saliente. `duty messages <id> [--limit N]` y `duty show` enseñan la conversación; list/show indican «waiting for reply». Tras cada ejecución en la que hizo algo o aprendió algo nuevo, una duty independiente envía un único mensaje breve; una responsabilidad de un dot deja una nota breve para el dot sobre qué cambió y por qué importa, con los detalles en `summary`, `actions` y `findings` y solo calla si no pasó nada; las preferencias del usuario sobrescriben esta regla y se guardan en memoria como `PREFERENCE:`. Debe usar `question` antes de actos sin permiso que salgan de los sistemas del usuario o no se puedan deshacer (enviar algo a terceros o publicar en plataformas externas, gastar dinero, borrar datos), guardar `APPROVED:` o `DENIED:` como memoria y no tratar nunca el silencio como aprobación.

La ventana de mensajes recientes del prompt incluye hasta 30 mensajes y unos 8 KB de conversación; descarta los más antiguos primero, conserva los entrantes sin leer y trunca mensajes enormes con una marca.

## Agentes

`crewboss agent` lanza en el `mode` de la persona (`write` por defecto), que `--mode` sobrescribe; `--dry-run` imprime el modo y el comando que lanzaría. Logs en `<logs_dir>/agents/<persona>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md` y `choice.json` (nivel, candidato elegido, si fue forzado, descartados con motivo, inicio, fin y código de salida; en `--dry-run`, `dry_run: true` y no se lanza nada).

## Canal agente ↔ lanzador

Común a todos los runners (`src/events.js`). Son comandos de terminal más dos variables de entorno, no una función de ningún CLI.

- **Store:** migración 5, tabla `run_events` (`id` autoincremental, `run_id` con `ON DELETE CASCADE`, `at`, `direction` `out` agente→lanzador | `in` lanzador→agente, `kind` `started|finished|blocked|question|note|reply`, `message`, `read_at` solo para `in`). Métodos de `Store`: `addEvent`, `listEvents({since, runId, direction, limit})`, `lastEventId`, `takeInbox(runId)` (devuelve los `in` sin leer y los marca leídos en una transacción).
- **Identidad:** `launch()` y `launchWithFallback()` aceptan `env` y lo mezclan con `process.env` en el `spawn` del hijo; `agent` y las rutinas pasan `runEnv(runId, config)` = `CREWBOSS_RUN_ID` y `CREWBOSS_CONFIG` (ruta absoluta). `notify` e `inbox` encuentran la config solo por `CREWBOSS_CONFIG` (`findConfig`) y el run por `CREWBOSS_RUN_ID` o `--run`; sin ninguno fallan con código 1 y un mensaje claro, **antes** de buscar la config.
- **Eventos automáticos:** `started` (`persona@repo: tarea en una línea`, o `rutina: modo, proyecto`) al lanzar y `finished` (estado, código, duración, ruta de `answer.md`) al acabar, también con fallo del runner, excepción de lanzamiento, sin candidatos o `skipped` por candado (en estos dos últimos, solo `finished`). No hay eventos en el `--dry-run` de un agente. Nunca hacen fallar el run (`recordStarted` y `recordFinished` tragan sus errores).
- **Comandos:** `notify --kind blocked|question|note` (por defecto `note`; `started`, `finished` y `reply` no los manda el agente); `inbox` imprime `[#id hh:mm:ss] mensaje` por cada mensaje sin leer, nada si no hay, y `--json` un array; `say <run> <mensaje>` falla si el run no existe o no está `running`; `events` lista solo los `out` (`--all` también los `in`), línea `#<id> <hh:mm:ss> run <id> <persona>@<repo> <kind>: <mensaje>` con el mensaje en una línea, `--json` un objeto por línea con `run_name` y `repo`; sin `--follow` imprime los últimos `--limit` (100) tras `--since`; con `--follow` sondea cada ~1 s (`FOLLOW_POLL_MS`), empieza desde el último evento si no hay `--since`, y termina con código 0 en SIGINT/SIGTERM y en EPIPE (`bin/crewboss.js`).
- **Prompt:** `communicationSection(preamble, {notify, claude})` añade siempre `# Comunicación` o `# Communication` (idioma por `detectLanguage` del preamble; inglés por defecto) justo antes de `# Task` en agentes y tras la memoria en rutinas. Con `--notify` y primer candidato `claude`, añade el párrafo de `SendMessage` y `ListAgents`.
- **Pre-flight de personas:** `preflight` es una lista opcional de ficheros de reglas, resueltos desde la raíz del workspace; en personas de mod se resuelven y validan dentro del mod, como `skills`. En modo lectura se ignoran. En modo escritura, `buildPrompt` añade `# Before you edit` después del cuerpo de la persona y antes de la tarea, con el contenido de las reglas y la instrucción de enviar un evento `note` cuyo mensaje empieza por `PLAN:` antes de editar. Si una regla contradice la tarea o no puede identificar qué amplía, debe enviar `question` y esperar una respuesta con `inbox`. Migración 10 guarda si el run exige pre-flight; `Store.getRun/listRuns` calculan `planned` a partir de cualquier evento `note` de salida que empieza por `PLAN:` sin distinguir mayúsculas. API y MCP exponen `{required, planned}` en `preflight`.
- **Permisos:** `runners/claude.js` añade siempre `Bash(crewboss notify:*)` y `Bash(crewboss inbox:*)` a `--allowedTools` (sin duplicar; con `notify`, también `SendMessage,ListAgents`). Si `disallowed_tools` los contiene, `ConfigError` (`assertCommunicationAllowed`, antes de lanzar y también en `--dry-run`; en una rutina sale como informe de error); un `Bash` a secas solo deja una nota en `agent.log`. Codex permite escribir al store en modo `write` mediante `--add-dir` con el directorio del store; en modo `read` conserva el sandbox de solo lectura. `agy` en modo lectura usa `--sandbox` para imponer el acceso de solo lectura y `permissions.allow: ["command(*)"]` para permitir los comandos; `crewboss notify` puede quedar bloqueado porque escribe el store, por lo que su nota en `agent.log` permanece. `opencode` en modo lectura también deja una nota. `crewboss` debe estar en el `PATH` del agente.
- **API:** `GET /api/events?since=&run=&direction=&limit=` (con `run_name` y `repo`), `POST /api/runs/<id>/messages` `{message, remember?}` (remember es booleano; por defecto guarda memoria, `false` omite una respuesta; respuesta con `remembered` y `memory_id` si se guardó; 404 si no existe, 409 si no está `running`, hasta 10 000 caracteres; mismo token, `Host`, `Origin` y `Content-Type` que el resto) y `events` en `GET /api/runs/<id>`.
- **Receta para la sesión principal:** lanzar `crewboss --config <config> events --follow` con la herramienta Monitor (cada línea nueva = un aviso) y contestar con `crewboss --config <config> say <run id> "<mensaje>"`; el agente lo lee en su siguiente `crewboss inbox`.
- `say` guarda por defecto la respuesta como memoria del ámbito del run (`persona:<nombre>` o `routine:<nombre>`), con la última pregunta o bloqueo anterior en formato `Q: … A: …` o `A: …` si no hubo pregunta. `--no-remember` omite una respuesta; la opción global `memory.remember_answers` (por defecto `true`) y `remember: false` en API/MCP también desactivan el guardado. La memoria de persona se añade a los prompts futuros de esa persona; los resultados incluyen `remembered` y `memory_id` cuando se guardó. Un error de guardado avisa sin impedir enviar la respuesta.

## Presencia de sesiones principales

Cada sesión principal que lanza agentes puede declarar su presencia mientras existe. Se apoya en el canal anterior (`--notify`, `run_events`, `CREWBOSS_RUN_ID`) y vive en `src/presence.js`.

- **Store:** migración 6 (append-only) con la tabla `presence` (`session` clave, `state` `busy|idle`, `cwd`, `updated_at`, `started_at`; la migración 7 añade `label`) y la columna `runs.notify` (la sesión que se pasó a `agent --notify`; `startRun` acepta `notify` y solo lo escribe si la base tiene la migración 6). Métodos de `Store`: `setPresence(session, {state, cwd, label, expired})` (conserva `started_at` mientras la fila siga viva; si `expired(fila)` dice que caducó, empieza de nuevo; un `cwd` vacío no pisa el anterior), `removePresence`, `listPresence`; `listEvents` acepta `notify` (eventos de los runs de esa sesión).
- **Comando:** `crewboss presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]`, pensado para hooks de Claude Code (`UserPromptSubmit` → busy, `Stop` → idle, `SessionEnd` → gone). Rapidísimo y silencioso: no escribe nada en stdout ni stderr y **sale siempre con 0**, también con argumentos inválidos, config ausente o base rota; los errores van a `<logs_dir>/presence.log` (o a `presence.log` en el directorio temporal si no se pudo cargar la config). Con `CREWBOSS_RUN_ID` en el entorno no hace nada (los agentes de crewboss también son sesiones de Claude, y no deben declarar presencia principal). Identidad (`src/session.js`): `--session`, si no `uds:$CLAUDE_CODE_MESSAGING_SOCKET` (la dirección que acepta `SendMessage`, que cada sesión de Claude Code hereda en hooks y Bash), si no el JSON del hook por stdin (tope de 1 s; solo se lee en este caso) con `claude-<8 primeros caracteres de session_id>`. `label` (nombre mostrado, nunca la ruta del socket): `--label`, si no, para identidades derivadas (`uds:` o `claude-…`), `<carpeta de cwd>·<sufijo corto de la identidad>` (`presenceLabel`, p. ej. `Workspace·61164`); una sesión con nombre dado por `--session` se muestra con ese nombre. Sin `--cwd` ni cwd del hook, usa el directorio actual. `agent` usa la misma identidad como `--notify` por defecto (`resolveNotify`: `--notify`, `CREWBOSS_NOTIFY`, `uds:<socket>`; la del socket nunca dentro de un agente, con `CREWBOSS_RUN_ID`) y `--dry-run` imprime `Notify: <sesión> (from <origen>)`. `launch()` quita `CLAUDE_CODE_MESSAGING_SOCKET` y `CLAUDE_CODE_MESSAGING_TOKEN` del entorno de todo hijo (`withoutSessionCredentials`).
- **Caducidad:** `isPresent` / `livePresence`: una presencia sin actualizar en 15 min (`idle`, `IDLE_TTL_MS`) o 60 min (`busy`, `BUSY_TTL_MS`) se considera ida; `gone` borra la fila.
- **API:** `GET /api/presence` (mismo token que el resto) → `[{session, label, state, cwd, started_at, updated_at, agent_count, agents, events}]` solo con las presencias vivas, de la más antigua a la más reciente; `agents` son los runs `running` (no dry-run) con esa sesión en `notify` (como `GET /api/runs`), `events` los últimos 20 eventos `out` de todos los runs que la tienen como `notify`.
- **Hooks de ejemplo** (los instala la sesión principal con el visto bueno de Pablo, nunca crewboss) en `.claude/settings.json` del workspace:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "crewboss --config <ruta>/crewboss.json presence busy" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "crewboss --config <ruta>/crewboss.json presence idle" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "crewboss --config <ruta>/crewboss.json presence gone" }] }]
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

## Fase 2: crewboss autónomo (después del paso 5; no empezar sin que se pida)

Objetivo: que quien instale crewboss lo tenga todo sin conectar nada (tareas, historial, memoria y una API JSON), y que quien quiera siga conectando su propio gestor como ahora.

- **Almacén propio** en SQLite con `node:sqlite` (sigue sin dependencias; sube `engines` a Node ≥ 22.13): `<raíz>/.crewboss/crewboss.db`. Tablas: tareas (estado `open|in_progress|done`, prioridad, asignado, proyecto, notas), comentarios de tarea, ejecuciones (rutina o persona, candidato, estado, inicio, fin, duración, ruta de logs), informes con sus hallazgos, y memoria.
- **Dos papeles separados:** el **historial** (ejecuciones, informes y memoria) se guarda **siempre** en el almacén local, haya o no tracker externo. Las **tareas** van a `tracker`, que pasa a ser `local` por defecto; `command` y `file` siguen igual. Con tracker externo, los informes se publican en él y además quedan en local.
- **CLI de tareas para personas y agentes:** `crewboss task list|show|add|update|done|comment` (con `--json`). Con tracker `local` opera en SQLite; con `command`, añade al contrato las operaciones `list_tasks`, `update_task` y `comment_task` (opcionales: si el plugin responde `{"error": "unsupported"}`, se avisa).
- **Memoria:** notas con ámbito (`persona:<nombre>`, `project:<id>`, `routine:<nombre>` o global) y búsqueda FTS5. Se escriben con `crewboss memory add|list|search|rm` o con un campo opcional `memory: [{scope, text}]` en el JSON del informe de una rutina. Al construir un prompt se inyectan las notas de su ámbito (con tope de tamaño configurable).
- **API JSON:** `crewboss serve [--port 4317] [--host 127.0.0.1] [--public-url URL] [--ui DIR] [--no-token]`, con `node:http`. Lee y escribe el mismo SQLite. Una carpeta `ui` opcional sirve un frontend estático de quien use crewboss. Por defecto escucha solo en localhost.
- **Hecho en el paso 9** (`src/server.js`): en loopback (`127.0.0.1`, `::1`, `localhost`) sin `--public-url`, el token es opcional y se imprime la URL sin `?token=`; `CREWBOSS_TOKEN` sigue aceptándose como cookie o `Bearer`. Con `--public-url` o un host fuera de loopback, la API (`/api/...`) exige token (`CREWBOSS_TOKEN` o aleatorio al arrancar), salvo con `--no-token` o `CREWBOSS_NO_TOKEN=1`. La URL con token establece una cookie `HttpOnly; SameSite=Strict` y redirige a `/` sin el token (con https lleva `Secure`). Desactivar el token al exponer el servidor avisa que quien alcance la URL puede controlar agentes, tareas y rutinas; `--no-token` prevalece sobre `CREWBOSS_TOKEN`. La cabecera `Host` debe ser una dirección esperada (contra DNS rebinding): en loopback, la de escucha y `localhost:<puerto>` (más `127.0.0.1` y `[::1]` si escucha en `localhost`); con `--public-url <origen>`, solo la de esa URL (obligatoria con `--host 0.0.0.0` o `::`); con otro host, solo `host:puerto`. Un `Origin` que no corresponda se rechaza; las escrituras exigen `Content-Type: application/json` y un objeto JSON (cuerpo de hasta 1 MB). Cabeceras CSP `'self'`, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`. Con `--host` fuera de loopback se avisa de que queda expuesto a la red. «Ejecutar ahora» lanza `crewboss --config <config> routines run <rutina>` como proceso hijo separado (`detached`, sin esperar) y responde 409 si el candado de la rutina está ocupado. Sin `ui`, `/` devuelve una pista JSON; con `ui`, sirve archivos estáticos de la carpeta validada. La CSP es `default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`. Migración 4: `runs.work_dir` (directorio de trabajo del agente), que la API expone como `repo`.
- **Esquema y migraciones (hecho en el paso 6):** `src/store.js`. Tablas `meta`, `tasks`, `runs`, `reports` y `findings`; WAL, `foreign_keys` y `busy_timeout`. `meta.schema_version` guarda la última migración aplicada; las migraciones son una lista que solo crece (nunca se edita una publicada), cada una se aplica en su transacción junto con la subida de versión, y una base más nueva que el código se rechaza. Los comentarios y la memoria llegan como migraciones nuevas en los pasos 7 y 8. Con tracker `local`, `publishReport` no hace nada: el informe ya lo guarda el historial. En dry-run se registra la ejecución, no el informe.
- **Hecho en el paso 7:** migración 2 con `task_comments` y `runs.pid`. Al abrir el almacén, las filas `running` cuyo PID ya no existe pasan a `error` con resumen `process gone` (las anteriores a la migración, sin PID, no se tocan). `bin/crewboss.js` silencia solo el `ExperimentalWarning` de SQLite (Node 22/24) y carga la CLI después, con `import()` dinámico.
- **Hecho en el paso 8:** migración 3 con la tabla `memory` (`scope`, `text`, `author`, fechas). El índice FTS5 (`memory_fts` y sus triggers) **no** va en la migración: Node 22.13 trae SQLite sin FTS5 (Node 22.23 y 24 sí lo traen). `ensureMemoryIndex()` lo crea y lo reconstruye al abrir el almacén si SQLite tiene FTS5, y si no, quita los triggers para que las escrituras sigan funcionando; entonces `memory search` usa `LIKE` con todas las palabras. Los prompts reciben `# Memory` con las notas más recientes de sus ámbitos (agente: `global` + `persona:<n>`; rutina: `global` + `routine:<n>` + `project:<id>`), justo antes de `# Task` en el agente y tras las tareas abiertas en la rutina, hasta `memory_max_bytes` (8192 por defecto; 0 la desactiva). `memory.remember_answers` (opcional, `true` por defecto) controla si `say` guarda respuestas; `--no-remember` y `remember: false` en API/MCP omiten una concreta. Las respuestas se guardan con la última pregunta o bloqueo anterior como `Q: … A: …`, o solo `A: …`; la memoria de agente se añade a los prompts futuros de esa persona. Sin notas, no hay sección. Los errores de uso imprimen solo el mensaje y `Run crewboss --help for usage.`
- **Orden:** 6) almacén, tracker `local` por defecto e historial de ejecuciones (hecho); 7) CLI de tareas (hecho); 8) memoria (hecho); 9) `serve` (hecho). Cada paso, con sus tests y publicable por sí solo.

## Adopción en Devetty (después; no se hace aquí)

En el workspace de Devetty, con crewboss instalado por npm (o este repo en `proyectos/crewboss/`):
- `tools/tack_tracker.py`: plugin tracker ejecutable sobre `tools/tack.py` (lee la operación por stdin y responde JSON), equivalente a `report_to_tack()`, `add_task` y `add_report`.
- `tools/quota_usage.py`: plugin de cupo ejecutable sobre `tools/usage.py`, equivalente a `quota_status()`.
- `config/crewboss.json`: fusión de `config/routines.json` y `config/agent_tiers.json`, con el preamble de la sesión principal.
- Retirar `tools/agent.py` y `tools/routines.py`, actualizar `tools/blog_weekly.py` (hoy invoca `tools/agent.py` por CLI; pasará a `crewboss agent`) y los docs, y reinstalar los timers.
