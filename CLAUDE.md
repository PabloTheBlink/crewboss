# crewboss

Orquestador agnóstico de agentes de IA por CLI: modela un equipo de trabajo real con **teams** (un departamento, con objetivo y opcionalmente una métrica), **members** (empleados persistentes con rol, memoria y bandeja propias), **tareas** (puntuales y recurrentes, programadas por `serve`) y **turnos** (sesiones de trabajo de un member). Los sensores `watches` son comandos de shell baratos que pueden dar la métrica del team. Todo vive en un almacén SQLite propio, con **extensiones de sincronización (`sync`)** opcionales para reflejar o importar tareas e informes en gestores externos, una **API JSON** (`serve`) y un servidor **MCP** (`mcp`).

Lo puede usar cualquier workspace de cualquier empresa o proyecto personal, así que **nada del código puede asumir uno en particular**: ningún nombre de empresa, producto o persona aparece en `src/`. Lo específico de quien lo use va en su `crewboss.json`, sus personas (`.md`) y sus plugins.

Se distribuye por npm: paquete **`crewboss`**, binario **`crewboss`**. La guía paso a paso para migrar workspaces desde 0.5.0 a 1.0.0 está en `docs/migrating-to-1.0.md`.

## Acceso (desde 1.2.0)

Todos los usuarios y agentes autenticados pueden ejecutar todas las operaciones por CLI, HTTP/panel, MCP y canales. La autenticación y las identidades vinculadas solo identifican quién controla el workspace. No hay roles de permisos, aprobaciones, allowlists/denylists ni modo de solo lectura para tareas. Las acciones se ejecutan directamente; las preguntas conversacionales de un agente siguen disponibles. Los runners usan acceso completo (Codex `danger-full-access`, Claude `bypassPermissions`, agy permission bypass, opencode `--auto`). Configuraciones antiguas con `mode`, `allowed_tools`, `disallowed_tools` o `approval` se aceptan con aviso de obsolescencia y se ignoran. La migración 39 elimina las columnas y tablas retiradas, manteniendo usuarios, tokens e identidades.

## Conceptos

1. **Team** — un departamento: nombre, objetivo (`goal`, texto libre) y opcionalmente una métrica (un `watch` marcado `metric: true`), un líder, members y un único hilo de conversación con el usuario.
2. **Member** — un empleado persistente: nombre, rol (un fichero de persona `.md`: instrucciones, skills y nivel/modelo), memoria propia, bandeja propia, cola de tareas propia, team. El líder es el member cuyo rol es liderar (un team tiene exactamente un líder).
3. **Task** — trabajo asignado a un member. Puntual (vive en el almacén, con proyecto y estado) o recurrente (`schedule` en sintaxis OnCalendar, `every_minutes`, o adaptativa; con `collect` opcional, fichero de prompt opcional, y proyecto opcional para que sus hallazgos generen tareas + informe).
4. **Shift** (ronda) — una sesión de trabajo de un member: lee su bandeja, toma la tarea recurrente vencida o la tarea puntual abierta de mayor prioridad, la trabaja (lanza el runner con fallback), deja resultado/informe/notas, actualiza su memoria. Sin trabajo pendiente no hay ronda.
Los **watches** son sensores: comandos de shell de solo lectura en un intervalo; al cambiar, despiertan al líder del team con el diff. Nunca lanzan un agente. Como mucho uno por team puede marcarse `metric: true`: su valor pasa a ser la métrica de cabecera del team.

Cómo se comporta el equipo:
- **Proactivo**: el líder de cada team hace una revisión diaria (`brief_at`, 09:00 local por defecto) con la tendencia de su métrica y lo que ha hecho cada member desde la última revisión, y planifica: cuando un member no tiene tarea abierta, o la métrica no se mueve, crea o reasigna tareas con un resultado claro en vez de esperar a que se lo pidan.
- **Reparto de trabajo**: un member crea una tarea para un compañero de su team (`task add "<resultado>" --project <proyecto> --member <compañero>`) o escala a otro team mandando un mensaje a su líder (`team say <team> "<texto>"`). La escalada es member → líder → usuario.
- **Con quién habla el usuario**: con el líder de cada team, en el hilo de ese team.
- **Cerebro**: conocimiento compartido (memoria de ámbito `global`, la wiki de la empresa) más la memoria propia de cada member. Al final de cada ronda se guardan notas; una nota (del agente o de un mensaje del usuario) que empieza por `RULE:` o `PREFERENCE:` es una regla duradera y se inyecta siempre en los prompts futuros de su ámbito, aunque la memoria supere su límite de tamaño.
- **Exportar e importar**: un team (sus members, sus roles, sus tareas recurrentes, sus watches y opcionalmente su memoria) se exporta a una carpeta en formato mod y se importa en otro workspace.

Mecanismos (una sola implementación cada uno):
- Una tabla `runs` — toda ronda (agente, task, member, team) es una fila.
- Un único buzón `messages` (propietario `run` | `task` | `team` | `member`).
- Un único planificador dentro de `serve`: al arrancar, cada 60 segundos y tras escrituras API o llamadas de canales que crean trabajo ejecuta los sensores vencidos y lanza en un proceso desacoplado (con su propio candado) a cada member o team con trabajo pendiente. Un bucle de entrega separado atiende canales cada 2 segundos.
- Un único registro de operaciones (`src/operations.js`) del que salen CLI, MCP y HTTP.
- La política (longitud de mensaje, cadencia de revisión, ventanas de sesión) es configuración, no constantes fijas en los prompts.

## Reglas

- Node ≥ 22.13 (por `node:sqlite`), módulos ES (`"type": "module"`) y **sin dependencias** (ni de ejecución ni de desarrollo): solo la librería estándar de Node.
- Tests con `node:test` y `node:assert`. Los procesos (`spawn`) y los relojes se inyectan para poder simularlos: ningún test llama a un CLI real ni a una red.
- `parseReport` (`src/report-parser.js`) valida los informes de tareas recurrentes, turnos de miembro y rondas de team. Descarta entradas defectuosas en `findings`, `actions` y `memory` y registra avisos en `agent.log`; un bloque JSON ausente o ilegible, un estado inválido o un resumen vacío son errores. Los errores visibles en el chat usan un aviso breve y sin texto técnico de la excepción.
- Prohibido en el código: cualquier nombre de empresa, producto o persona. Lo específico va en la configuración o en plugins de quien lo use.
- Nada de alias, capas de compatibilidad ni flags legacy: un único modelo limpio. Un cambio de esquema es una migración nueva que se añade (nunca se edita una publicada) y migra los datos existentes; nunca se pierden.
- Ejecuta las suites con tope de tiempo y memoria: `env -u CREWBOSS_CONFIG -u CREWBOSS_RUN_ID bash -c 'ulimit -v 2000000; timeout 120 node --test'`. En macOS `ulimit -v` no se puede fijar (la suite corre igual, sin tope) y no hay `timeout`: usa `bash -c 'perl -e "alarm 120; exec @ARGV" node --test'`. Si en Linux V8 no arranca con ese tope, usa `timeout 120 node --max-old-space-size=1536 --test`.
- Código y mensajes de la CLI en inglés. Este documento está en español.
- Si stdout se cierra mientras crewboss escribe (EPIPE, p. ej. `crewboss … | head -1`), cualquier comando sale en silencio con código 0 (`bin/crewboss.js`): no se imprime «Error: write EPIPE».

## Interfaz

Cada operación declara `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), que MCP `tools/list` expone, y un test comprueba que las cuatro claves booleanas existen en cada herramienta.

Paquete npm con `"bin": {"crewboss": "bin/crewboss.js"}`; código en `src/`, tests en `test/`.

`src/operations.js` (junto con `src/operations/*.js`) es la única fuente de verdad de todas las operaciones compartidas entre CLI, MCP y HTTP (nombre, grupo `group`, pista de vista opcional `view` = `list|detail`, descripción, esquema de entrada, validación, anotaciones, `scheduleAfterWrite`, rutas REST, banderas CLI y formateadores). Las anotaciones describen las herramientas, pero no restringen quién puede invocarlas. `crewboss --help`, MCP `tools/list`, `GET /api/schema` y las rutas `/api/*` de `serve` se generan automáticamente desde ese registro; aquí no se duplica la lista a mano. Incluye, entre otras: `team add|list|show|overview|pause|resume|update|rm|say|messages|run`, `team export <team> [--dir DIR] [--with-memory]`, `team import <dir> [--rename]`, `member add|list|show|update|rm|pause|resume|say|messages|run`, `task add|list|show|update|done|comment|pause|resume|wake|rm|say|messages|run|runs|tidy`, `watch add|list|show|update|pause|resume|rm|run` (con `--metric` para marcar la métrica del team), `memory add|list|search|rm`, `skill list|show`, `run show|log|stop|steer`, `runs list`, `usage summary`, `user add|list|update|rm|token-reset|identity-add|identity-remove`, `whoami`, `config get|set`, `mod list|search|add|update|remove|install`, `status` y `doctor`.

Comandos exclusivos de CLI (ciclo de vida del servicio, hooks o procesos locales; no se exponen en MCP ni HTTP; `crewboss --help` los separa explícitamente de los comandos del registro):

```
crewboss --version | -v
crewboss init [--dir DIR] [--team NAME] [--goal TEXT] [--user NAME] [--channel SOURCE] [--install] [--interactive|-i] [--force] [--json]
crewboss [--config PATH] agent <persona> "<task>" [--member NAME] [--size small|medium|large]
               [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
               [--notify SESSION] [--run-id ID]
crewboss [--config PATH] notify [--kind blocked|question|note] [--run ID] [--json] "<message>"
crewboss [--config PATH] inbox [--run ID] [--json]
crewboss [--config PATH] events [--follow] [--since ID] [--run ID] [--session ADDR | --all-sessions] [--all] [--limit N] [--json]
crewboss [--config PATH] presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]
crewboss [--config PATH] install | uninstall
crewboss [--config PATH] task run <id|name> [--dry-run] [--json]
crewboss [--config PATH] team run <id> [--dry-run] [--json]
crewboss [--config PATH] member run <id> [--dry-run] [--json]
crewboss [--config PATH] serve
crewboss [--config PATH] mcp [--user NAME | --token TOKEN]
```

La CLI local y todos los usuarios autenticados tienen acceso completo. MCP puede usar `--user` / `--token` (`CREWBOSS_MCP_USER` / `CREWBOSS_MCP_TOKEN`) para identificar al usuario; la identidad no filtra ni bloquea operaciones.

`crewboss init` prepara en un solo paso un asistente personal funcional (no interactivo por defecto mediante flags, o interactivo en TTY con `--interactive`/`-i`): detecta los CLIs instalados para construir `tiers`, escribe `crewboss.json` (con `server` y `skills_dir: "skills"`), crea `logs_dir` (`logs/crewboss` por defecto) y `.gitignore`, las personas `assistant` (con la skill `remember`) y `dev`, la skill inicial `skills/remember/SKILL.md`, el team por defecto (`Assistant`, `--team`, `--goal`) con un único member líder con persona `assistant`, y el primer usuario (`--user`, por defecto el usuario del SO; se omite si ya existen usuarios), imprimiendo el token una sola vez junto con la URL de primer acceso (`/?token=...`). Con `--channel <source>` ejecuta `mod_add` confirmado, activa sus canales en `crewboss.json`, muestra el comando `crewboss user identity-add <user> <canal>:<id>` y lista las variables de entorno que pida el README del mod (sin nombres de canal fijos). Con `--install` instala el servicio al final. Rechaza sobrescribir un `crewboss.json` existente salvo con `--force` y nunca borra datos existentes del almacén; con `--json` imprime un resumen estructurado.

`install` y `uninstall` permanecen solo en CLI porque reinician el propio proceso `serve` que atendería la petición. (`agent` también acepta `--notify <sesión>`, o `CREWBOSS_NOTIFY`; ver «Canal agente ↔ lanzador».)

`mcp` sirve JSON-RPC 2.0 por stdin/stdout (un JSON por línea, solo protocolo en stdout) y expone todas las herramientas declaradas en el registro. Recarga la configuración cuando cambia el fichero (sincronizando `tasks` de config/mods en el almacén), conservando la anterior si es inválida o cambia `root`. `agent_start` (y `POST /api/runs`, `run start`) reserva una fila `runs` con PID nulo antes de lanzar un proceso separado y devuelve su ID inmediatamente. El hijo recibe `agent --run-id ID`, que reclama atómicamente esa fila y falla si el ID no corresponde a una ejecución de agente pendiente con esa persona; este flag es interno y no crea un segundo run. `task_run`, `team_run` y `member_run` lanzan procesos separados y devuelven su PID.

En systemd, la unidad `serve` usa `KillMode=process` para que las rondas desacopladas sobrevivan a un reinicio. En launchd, esas rondas se lanzan en su propio grupo de procesos desacoplado.

La configuración se busca en `--config`, después en `$CREWBOSS_CONFIG` y por último en `./crewboss.json`. La **raíz** del workspace usuario es la clave opcional `root` (relativa a la carpeta del fichero de configuración, o absoluta; debe existir y ser una carpeta, si no es un `ConfigError` con el valor y la ruta resuelta) o, sin ella, la carpeta del fichero de configuración. Todas las rutas relativas se resuelven contra la raíz (`resolveRoot` en `src/config.js`, que deja el resultado en `config.root`), y es también el `cwd` de colectores y plugins, el `WorkingDirectory` de las unidades de systemd y launchd y la base de `agent --dir`. Los logs, el almacén `.crewboss/` y los ficheros de la extensión de sincronización `file` quedan dentro de esa raíz: el workspace usuario debe ignorarlos en su `.gitignore`.

## Configuración (`crewboss.json`)

```json
{
  "root": ".",
  "personas_dir": "agents",
  "skills_dir": "skills",
  "logs_dir": "logs/crewboss",
  "server": {"host": "127.0.0.1", "port": 4317, "public_url": null, "trusted_identity_header": null},
  "preamble": "Texto opcional que se antepone a todo prompt (reglas del workspace).",
  "write_instructions": "Texto opcional que se añade a las tareas y rondas en modo write.",
  "unit_prefix": "crewboss-",
  "memory_max_bytes": 8192,
  "memory": {"remember_answers": true},
  "tidy": {"stale_after_days": 14},
  "tiers": {
    "small":  [{"tool": "claude", "model": "haiku"}],
    "medium": [{"tool": "claude", "model": "sonnet"}],
    "large":  [{"tool": "claude", "model": "opus", "paid": true}]
  },
  "prices": {
    "codex:gpt-sol": {"input": 2.0, "output": 8.0, "cached": 0.5}
  },
  "sync": [{"type": "file", "dir": "reports"}],
  "quota": null,
  "policy": {
    "message_max_chars": 200,
    "max_messages_per_turn": 1,
    "heartbeat_minutes": 180,
    "default_next_check_minutes": 1440,
    "session_resume_window_minutes": 180,
    "session_max_age_minutes": 1440,
    "member_work_interval_minutes": 60,
    "error_backoff_minutes": 30,
    "max_parallel_agents": 3,
    "coordinator_team": null,
    "ops_team": null,
      "max_proactive_user_messages_per_day": null
  },
  "tasks": [
    {
      "name": "deps-audit",
      "member": "Ops",
      "role": "dev",
      "team": "Platform",
      "enabled": true,
      "schedule": "Mon *-*-* 09:00:00",
      "size": "small",
      "prompt": "agents/tasks/deps-audit.md",
      "collect": "npm outdated --json",
      "collect_timeout_minutes": 10,
      "timeout_minutes": 20,
      "project": "PROJ"
    }
  ]
}
```

- `server`: opcional; `host` (`127.0.0.1` por defecto), `port` (`4317` por defecto), `public_url` (`null` por defecto) y `trusted_identity_header` (`null` por defecto; nombre de cabecera HTTP de un reverse proxy local en loopback cuya identidad `proxy:<valor>` se mapea contra `user_identities`). Rechaza claves desconocidas; un host comodín requiere `public_url`. Los cambios de dirección requieren reiniciar `serve`.
- `root`: opcional; ver arriba. `crewboss serve` recarga `crewboss.json` al cambiar, pero si cambia la raíz conserva la configuración anterior y avisa de que hay que reiniciarlo (el almacén ya está abierto en la raíz antigua).
- `tiers`: exactamente `small`, `medium` y `large`; cada uno, lista de candidatos `{tool, model, effort?, paid?}` de más barato a más caro. `paid` es opcional y vale `false` por defecto. `tool` tiene que ser un runner existente.
- `prices`: opcional (`{}` por defecto); tabla de precios por millón de tokens `{"tool:model": {"input": usd_per_mtok, "output": ..., "cached"?: ...}}` (números finitos ≥ 0; `cached` vale `0` por defecto). Se usa para calcular `runs.cost_usd` cuando el CLI no informa el coste directamente; no hay precios fijos en `src/`.
- `sync`: opcional, lista de cero o más extensiones de sincronización (`[]` por defecto). Cada entrada es `{"type": "file", "dir": "reports", "name"?: "..."}` o `{"type": "command", "command": [...], "options"?: {...}, "timeout_seconds"?: 60, "name"?: "..."}` (`name` es único y por defecto toma `type`).
- `tidy.stale_after_days`: opcional, entero de 1 a 365; activa `task tidy` dentro de `serve` una vez al día a las 07:00 locales; la última hora exacta se guarda en `meta.last_tidy_at`. No lanza un agente.
- `quota`: `null`, o bien un plugin ejecutable `{"command": [...]}`.
- `mods.<mod>.channels`: lista de canales activados; ver «Mods instalados» y «Canales de mods».
- `policy`: opcional; cada clave tiene como valor por defecto el número de hoy (ver arriba). `message_max_chars` y `max_messages_per_turn` guían el estilo de los mensajes de team/member; `heartbeat_minutes` es la cadencia por defecto de un team sin nada pendiente y el valor usado cuando el informe de un team omite `next_check_in_minutes`; `default_next_check_minutes` es el usado cuando una tarea adaptativa lo omite o lo manda inválido; `session_resume_window_minutes` y `session_max_age_minutes` controlan cuándo una ronda retoma la sesión del runner de la anterior; `member_work_interval_minutes` (60 por defecto; `0` lo desactiva) controla cada cuántos minutos tras iniciar su último turno vuelve a vencer un member con tareas puntuales abiertas (`open|in_progress`, sin recurrencia); `error_backoff_minutes` (30 por defecto, de 1 a 240) es la espera tras una ronda de team/member/task que acaba en `error` o `skipped`: el owner no vuelve a vencer (ni con mensajes sin leer) hasta pasar ese tiempo, que se duplica por cada ronda fallida consecutiva hasta 240 min y se reinicia con la siguiente ronda `ok`/`issues`; un mensaje nuevo con `origin = 'user'` posterior al fallo lo despierta una vez de inmediato; `max_parallel_agents` (3 por defecto, de 1 a 100) es el límite global de ejecuciones simultáneas lanzadas por `serve` (agentes delegados en cola, tareas recurrentes, turnos de member y rondas de team; cuentan tanto las rondas en curso como los candados activos). Ante contención, `serve` despacha primero el trabajo que responde al usuario (teams —incluyendo la bandeja de su líder— o members con mensajes entrantes sin leer con `origin = 'user'`), después agentes delegados en cola y, con los huecos restantes, reparte en round-robin justo persistido (`tasks` → `teams` → `members`); los agentes iniciados directamente por un usuario (`crewboss agent` en CLI o `agent_start` sin cola) no cuentan. `coordinator_team` (nombre de team o `null`, por defecto `null`) manda los mensajes y preguntas proactivos de los demás teams al buzón del líder coordinador y despierta su team; las respuestas a un mensaje del usuario en el hilo original siguen saliendo allí. `ops_team` (nombre de team o `null`, por defecto `null`) envía los avisos automáticos de error al líder de operaciones; sin él quedan solo como mensajes internos, nunca salen al canal. `max_proactive_user_messages_per_day` (entero no negativo o `null`, por defecto `null`) limita los mensajes proactivos del coordinador por día local; las respuestas y preguntas no cuentan, y el exceso se incluye en el siguiente resumen diario. Dos claves opcionales de texto, `brief_text` (el párrafo de la revisión diaria) y `deep_round_text` (`{"en": {"deep": "...", "sweep": "..."}, "es": {...}}`, fusionado sobre el texto por defecto), permiten personalizar esos textos. Un team ya puede matizar cualquiera de estas guías de forma informal en su propio `rules`, que los prompts colocan siempre por encima de la guía general.
- `tasks`: lista de tareas recurrentes declaradas en config (sincronizadas al almacén con `source = 'config'`). Cada tarea requiere `name` y `member` (con `role` y `team` opcionales; el miembro y el team se crean automáticamente si no existen). Admite `schedule` (OnCalendar) o `every_minutes` (no ambos; sin ninguno, adaptativa), `goal` o `prompt` (fichero dentro de la raíz), `size` o `tool` + `model` (+ `effort`), `collect`, `collect_timeout_minutes`, `timeout_minutes`, `project`, `deep_size`, `deep_allow_paid`, `deep_max_per_hour`, `options`. Cualquier otra clave es un error.
- `project` es una cadena opaca no vacía; la asignación siempre apunta a un miembro real (`member_id`).
- Valida la configuración al cargarla, con errores claros y rechazando claves desconocidas (ver `loadConfig`, `loadTiers`, `loadSync`, `loadPolicy` y `loadTasks` en `src/config.js`).

## Mods instalados

Un mod es una carpeta instalada en `<root>/.crewboss/mods/<nombre>/`, con `crewboss-mod.json`. El manifiesto admite únicamente `name` obligatorio (debe cumplir `NAME_RE` y coincidir con `<nombre>`), `description` opcional de tipo string, `personas` opcional (carpeta de `.md`), `skills` opcional (carpeta de carpetas de skill con `SKILL.md`), `tasks` opcional (misma forma y validación que `tasks` del workspace), `services` y `channels` opcionales (listas de `{name, description?, command}`; `command` es un argv no vacío), `memory` opcional (`{command, description}`) y `ui` opcional (carpeta con `index.html`). Servicios y canales rechazan claves y nombres duplicados. Los argumentos de comando que empiezan por `./` se resuelven desde la carpeta del mod y, como prompts y skills, deben permanecer dentro de ella incluso mediante symlinks. Los demás argumentos se pasan sin cambios. El `dir` de la persona sigue relativo a la raíz del workspace.

En `crewboss.json`, `mods` es un objeto `{ "<nombre>": { "source": "...", "commit": "...", "tasks": ["<tarea>"], "services": ["<servicio>"], "channels": ["<canal>"], "memory": true, "ui": true } }`. `source` y `commit` son strings opcionales no vacíos; las instalaciones por Git guardan el source original y el SHA completo. Solo las tareas, servicios, canales, UI (`ui: true`) y memoria (`memory: true`) listados se activan; los nombres desconocidos o activar UI/memoria sin su declaración en el manifiesto son error. Solo se puede activar un proveedor de memoria. Cada tarea, servicio o canal activado se llama `<mod>-<nombre>` (las tareas se sincronizan al almacén con `source = 'mod:<mod>'`); los nombres duplicados con tareas del workspace son error. Una UI de mod activada se monta en `/mods/<mod>/` (con redirección `/mods/<mod>` → `/mods/<mod>/`) y aparece como página en la navegación del panel web. El colector corre con `cwd` = raíz del workspace y `CREWBOSS_MOD_DIR` = carpeta del mod. Si falta la carpeta o el manifiesto, `loadConfig` da `ConfigError` con la ruta y `crewboss mod install`. La opción `skipMods` de `loadConfig` valida la forma de `mods` pero omite leer sus carpetas para el instalador.

Las operaciones de mods (`mod_list`, `mod_search`, `mod_add`, `mod_update`, `mod_remove`, `mod_install` en `src/operations/mods.js`) forman parte del registro compartido (CLI, MCP y HTTP `/api/mods*`). En `mod_add`, `mod_update` y `mod_remove`, la confirmación es explícita con `confirm: true`: sin ella, la operación devuelve el plan (comandos y cambios) sin modificar el disco ni `crewboss.json`. En la CLI `--yes` se mapea a `confirm` y el prompt interactivo por TTY vive solo en el adaptador CLI (sin TTY y sin `--yes` falla). Git se lanza por `spawn` sin shell y se inyecta en tests; ningún test llama a Git real ni a la red. Las operaciones llevan un lock compartido. La escritura de `mods` es atómica y normaliza el JSON a dos espacios y salto final, manteniendo el orden de claves. `crewboss.json` no admite comentarios, ya que es JSON estricto.

Si el checkout del mod contiene `team.json`, `mod add` o una primera clonación con `mod install` importa ese team al almacén; una instalación ya presente no vuelve a importarlo.

`mod search [query] [--json] [--limit N]` consulta la API de GitHub por el topic `crewboss-mod` (20 resultados por defecto, máximo 50), con `fetch` inyectable, timeout de 15 s y `GITHUB_TOKEN` opcional. Señala los repositorios ya instalados. Git cierra stdin, desactiva prompts y mata el grupo de procesos tras 300 s para clone/fetch o 60 s para operaciones locales. Los fallos de autenticación al clonar URLs GitHub/HTTPS sugieren credenciales o una URL SSH.

La búsqueda de personas usa primero `personas_dir`, luego los mods; las skills siguen exactamente las mismas reglas buscando primero en `skills_dir` y luego en mods que declaren `skills`. `<mod>/<persona>` y `<mod>/<skill>` eligen siempre el recurso del mod; una coincidencia no cualificada en dos mods es error con ambos nombres cualificados. Las listas de personas, skills (`skill_list`) y tareas recurrentes en MCP y la API exponen el origen (`mod` en personas, `source` = `workspace|mod:<nombre>` en skills, `source` = `store|config|mod:<nombre>` en tareas recurrentes). `.crewboss/` permanece ignorado por Git; la entrada `mods` de `crewboss.json` se versiona. Los prompts del mod entran en el agente y sus colectores ejecutan comandos: solo se activan mods de confianza.

## Exportar e importar un team

`team export <team> [--dir DIR] [--with-memory]` (`src/export.js`) escribe en `DIR` (relativa a `root`; por defecto `exports/<slug-del-team>`, que debe estar vacío o no existir) una carpeta en formato mod: `crewboss-mod.json` (válida para instalarse como mod; al instalarla se importa también el team), `personas/<rol>.md` por cada rol exportado, `skills/<nombre>/...` por cada skill usada por esos roles (declarada como `"skills": "skills"` en el manifiesto), `tasks/<id>.md` por cada tarea recurrente con fichero de prompt, y `team.json` con el team, sus members (nombre, líder, persona y nivel) y sus tareas recurrentes y watches — es la fuente que usa `team import`. Con `--with-memory`, además `memory.json` con las notas de memoria del team y de cada member (anonimizadas por nombre, no por ID).

`team import <dir>` (relativa a `root`, o absoluta) lee `team.json`, copia las skills a `skills_dir` y los roles a `personas_dir` (rechaza contenido distinto con el mismo nombre salvo con `--rename`, que renombra la skill actualizando su `name` en `SKILL.md` y la referencia en el rol importado), y crea el team, sus members, sus tareas recurrentes y sus watches en el almacén local; con `memory.json` presente, también la memoria. Un nombre de team ya existente se rechaza salvo `--rename`, que importa como `"<nombre> (2)"` (o el primer número libre). Los nombres de member que ya existan también se rechazan, salvo con `--rename`, que les añade un sufijo numérico válido (por ejemplo, `Bob 2`). Los roles y skills del mod exportado se copian al workspace; las tareas y watches conservan su estado.

## Plugins (contratos)

Los plugins son **ejecutables en cualquier lenguaje**. Los de sync y cuota se lanzan sin shell, con `cwd` = raíz: reciben **un** JSON por stdin y devuelven **un** JSON por stdout. Si salen con código distinto de 0, superan su `timeout_seconds` (por defecto 60) o no devuelven JSON válido, es un error (con el final de stderr en el mensaje). Los canales persistentes usan el protocolo por líneas descrito abajo.

**Sync (`sync[]`)** (`{"type": "command", "name"?: "...", "command": ["python3", "tools/my_sync.py"], "options"?: {...}, "timeout_seconds"?: 60}` o `{"type": "file", "dir": "reports"}`). crewboss es propietario de todas las tareas en SQLite; las extensiones de sincronización empujan cambios desde la cola duradera `sync_outbox`, importan cambios externos opcionales en el planificador, y nunca bloquean ni hacen fallar operaciones locales de crewboss si fallan. Una ejecución por operación:

```
stdin:  {"op": "<operación>", "options": {...}, "args": {...}}
stdout: {"result": ...}   o   {"error": "mensaje"}
```

| `op` | `args` | `result` |
|---|---|---|
| `upsert_task` | `{task: {id, project, title, notes, status, priority, assignee, due, created_at, updated_at, done_at}, ref: string \| null}` | `{ref: "<id externo>"}` (guardado en `task_refs`) |
| `comment_task` (opcional) | `{ref, author, body, created_at}` | objeto o `null` |
| `publish_report` | `{project, source, title, status, summary, body, findings}` | `{url?, ref?, id?}` o `null` |
| `changes` (pull opcional) | `{since: cursor \| null}` | `{tasks: [{ref, title, notes?, status?, priority?, project?, assignee?, due?, updated_at}], cursor}` |
| `list_projects` (opcional) | `{}` | `[{"id": "...", "name": "..."}]` (se fusiona con los proyectos del almacén en `projects list`) |

Responder `{"error": "unsupported"}` (`UnsupportedError`) en operaciones opcionales descarta el envío/pull sin error. Las escrituras locales de tareas puntuales, comentarios e informes encolan la fila correspondiente en `sync_outbox` dentro de la misma transacción SQLite; el llamador intenta entregarla inmediatamente (best-effort) y `serve` reintenta las pendientes con backoff y ejecuta `changes` por cada extensión. Al importar con `changes`, las tareas se emparejan por `ref` en `task_refs`; si ya existe, gana el `updated_at` más reciente, y `assignee` se resuelve contra `members` (si no existe, queda sin asignar con aviso). Quitar `sync` de la configuración deja todas las tareas intactas y operativas en el almacén.

La extensión integrada `file` (`src/sync/file.js`) refleja las tareas en `<dir>/tasks.json` (con sus comentarios) y escribe cada informe en `<dir>/<source>/<YYYYmmdd-HHMM>[-n].md` y `.json`. Sirve para pruebas, copias locales legibles o entornos sin API.

`task list --done-since`, `GET /api/tasks?done_since=` y MCP `task_list.done_since` leen del almacén SQLite e incluyen tareas abiertas y en progreso más las terminadas desde el instante indicado (una fecha sola usa medianoche local; las terminadas sin `done_at` quedan fuera). `task tidy` devuelve tareas en progreso sin actividad a `open`, añade un comentario y encola la actualización en `sync_outbox`.

**Quota (opcional)** (`{"command": [...], "timeout_seconds": 30}`):

```
stdin:  {"candidate": {"tool", "model", "effort"?, "paid"}}
stdout: {"skip": null}   o   {"skip": "motivo"}
```

Si devuelve un motivo, se salta ese candidato. Si el plugin falla, también se salta, con motivo `quota check failed: …`. Con `--model` (candidato forzado) el cupo solo se avisa. Sin plugin, nunca se salta ninguno.

### Canales de mods

Un canal activado es un hijo persistente de `serve`. Comparte la supervisión de servicios: reinicio con espera creciente, recarga al cambiar configuración y cierre con SIGTERM y SIGKILL tras 10 segundos. Su directorio de trabajo es `root`; recibe `CREWBOSS_CONFIG`, `CREWBOSS_MOD_DIR` y `CREWBOSS_CHANNEL=<mod>-<nombre>`. Stderr se añade a `<logs_dir>/channels/<nombre>.log`; stdin y stdout son exclusivamente JSON por líneas. Los mensajes de solicitud de cada lado llevan un `id` numérico único para ese emisor; cada solicitud recibe una sola respuesta con el mismo `id`.

| Dirección | Solicitud | Respuesta |
|---|---|---|
| Core → canal | `{"type":"send","id":N,"message":{…}}`; `message` incluye `message_id`, `owner` (`kind`, `id`, `name`), `team` (`id`, `name`) o null, `task` (`id`, `title`) o null, `kind`, `text`, `at` | `{"type":"sent","id":N,"ref":"<id externo>"}` (o `ref:null`) o `{"type":"error","id":N,"error":"…"}` |
| Core → canal | `{"type":"event","event":{…}}` para eventos de run `blocked`, `question`, `note` y `finished` (`eventView`, igual a `events --json`) | Ninguna |
| Canal → core | `{"type":"message","id":K,"from":{"id":"<sender id>","name":"<display name>"},"text":"…","reply_to":null,"target":null}`; **`from` es obligatorio**; `reply_to` admite una referencia externa y `target` admite `{"team":"<nombre o id>"}`, `{"task":"<id o nombre>"}`, `{"member":"<nombre o id>"}` o `{"run":N}` | `{"type":"result","id":K,"result":{"message_id":N}}` o `{"type":"result","id":K,"error":"…"}` |
| Canal → core | `{"type":"call","id":K,"from":{"id":"<sender id>","name":"<display name>"},"operation":"<nombre MCP>","input":{…}}` (**`from` es obligatorio**) | `{"type":"result","id":K,"result":…}` o `{"type":"result","id":K,"error":"…"}` |

### Proveedor de memoria de mods

Un proveedor se declara con `memory: { "command": ["node", "./memory.js"], "description": "..." }` y se activa con `mods.<mod>.memory: true`. Si no hay proveedor activo, el core usa SQLite. Solo se puede activar un proveedor. El proceso corre desde la raíz del workspace con `CREWBOSS_CONFIG`, `CREWBOSS_MOD_DIR` y las variables heredadas; stderr se añade a `<logs_dir>/mods/<mod>-memory.log`. Se inicia al necesitar memoria, usa JSON por línea en stdin/stdout y tiene 10 segundos por petición. Un proceso muerto se inicia otra vez en la petición siguiente.

El core envía `{"id":1,"op":"add","input":{"scope":"global","text":"...","author":"..."}}`; el proveedor responde `{"id":1,"result":{"id":"opaque","scope":"global","text":"...","author":"...","created_at":"...","updated_at":"..."}}`. Las operaciones son `add` (`scope`, `text`, `author`), `get` (`id`), `list` (`scopes|null`, `limit`), `list_durable` (`scopes|null`), `search` (`query`, `scopes|null`, `limit`) y `remove` (`id`). La respuesta contiene una nota o null para `get`, notas más recientes primero para listas y búsqueda, o boolean para `remove`. Una nota durable comienza con `RULE:` o `PREFERENCE:`. Los fallos usan `{"id":1,"error":"..."}`. Los fallos de lectura omiten la sección de memoria del prompt y se registran; los fallos de escritura se devuelven al llamador.

Todo `message` y `call` entrante **debe** incluir `from: {id, name}`. El core mapea `<nombre del canal>:<from.id>` contra `user_identities`: si no existe ningún usuario con esa identidad, rechaza la solicitud con un error que indica la identidad exacta a añadir (`crewboss user identity-add <user> <canal>:<id>`); si existe, los mensajes usan el nombre del usuario como `author` y tanto mensajes como llamadas ejecutan con la identidad vinculada. `message.reply_to` se busca solo entre las referencias de entrega del mismo canal y dirige la respuesta al propietario del mensaje (una referencia desconocida devuelve error incluso si también se indica `target`). Cuando `reply_to` es `null` (o se omite), `target` dirige al team, tarea, member o run; sin ambos, se rechaza. Se usan las mismas operaciones que `team say`, `task say`, `member say` y `say <run>`: despiertan al destinatario, guardan reglas duraderas y recuerdan respuestas según corresponda. `call` ejecuta cualquier operación del registro con su validación normal; las escrituras marcadas `scheduleAfterWrite` despiertan al planificador igual que HTTP. Una línea inválida se registra en el log y, si contiene `id`, recibe un error; no termina `serve`.

Cada 2 segundos `serve` entrega mensajes salientes de teams y tareas de miembros sin team (excepto `update` privado), eventos de run a todos los canales activos. La tabla `message_deliveries` guarda por `(message_id, channel)` el `ref`, instante, intentos y último error; cada canal reintenta con espera creciente sin bloquear los demás. Un canal solo recibe lo ocurrido tras su primera conexión: al conectarse por primera vez, el almacén guarda en una transacción `channel_message_start:<nombre>` (máximo `messages.id` actual), `channel_event_cursor:<nombre>` (`lastRunEventId()`), de modo que un canal nuevo nunca reenvía historial previo y un canal caído sí acumula pendientes mientras se recupera. El canal debe deduplicar `send` por `message_id` si una respuesta se pierde tras efectuar la entrega externa. El cursor de eventos de cada canal se guarda en `meta`; tras reiniciar continúa desde el último evento emitido. Como `event` no tiene acuse de recibo, un cierre abrupto entre escribir la línea y guardar el cursor puede repetirlo; si el hijo muere antes de procesar una línea escrita, puede perderlo. La migración 32 crea `message_deliveries` y elimina `messages.ref` y `messages.delivered_at` conservando el resto de datos; las referencias anteriores se descartan y las respuestas a mensajes enviados antes de esta versión no se pueden enrutar.

Ejemplo: un canal recibe `{"type":"send","id":1,"message":{"message_id":42,"owner":{"kind":"team","id":"abc","name":"Ops"},"team":{"id":"abc","name":"Ops"},"task":null,"kind":"question","text":"¿Aprobar?","at":"2026-12-13T10:00:00.000Z"}}` y contesta `{"type":"sent","id":1,"ref":"remote-42"}`. Si el usuario responde allí, envía `{"type":"message","id":2,"from":{"id":"u123","name":"Alice"},"text":"Sí","reply_to":"remote-42","target":null}` y recibe `{"type":"result","id":2,"result":{"message_id":43}}`.

## Runners

Un runner por CLI (`src/runners/{claude,codex,opencode,agy}.js`) construye y reanuda sesiones, extrae el ID en vivo y parsea resultado, uso y coste. Todos se lanzan con acceso completo. No hay restricciones por persona, tarea o usuario.

- Claude usa `--permission-mode bypassPermissions`.
- Codex usa `-s danger-full-access`.
- agy usa `--dangerously-skip-permissions`.
- opencode usa `--auto`.
- El proceso recibe las variables de entorno de ejecución de crewboss, y stdout/stderr se transmiten a `agent.log`.

- `runs.session_id` (migración 34) guarda la sesión de cualquier runner con soporte de reanudación. Responder a un run terminado (`say <run> <mensaje>`, `@persona#N` en el panel) reanuda la misma sesión si el runner la soporta; si no, inicia un nuevo run con el resumen del hilo.
- `run_stop` (`POST /api/runs/:id/stop`, `crewboss run stop <id>`) marca el motivo (`stopped by user`) antes de señalizar, envía `SIGINT`, tras un periodo de gracia `SIGTERM` y tras un segundo periodo de gracia `SIGKILL` al grupo del runner (`-runner_pgid`), señaliza también al proceso padre de crewboss (por PID positivo, sin tocar el grupo de la shell que lo lanzó) para que cierre el registro conservando `stopped by user`, y solo informa éxito tras verificar que el grupo desapareció (si no, informa que sigue terminando); rechaza runs ya terminados. `run_steer` (`POST /api/runs/:id/steer`, `crewboss run steer <id> <mensaje>`) usa el mismo mecanismo de parada, anota el steer en `agent.log` y reanuda la misma sesión conservando el mismo `run.id`; en runners sin soporte de reanudación devuelve error.
- `runs` guarda además `input_tokens`, `output_tokens`, `cached_tokens`, `cost_usd` y `actual_model` (migración 35; `NULL` cuando el CLI no lo informa, nunca estimado). Semántica de tokens unificada para todos los runners:
  - `cached_tokens` = tokens **leídos** de caché únicamente (`claude`: `cache_read_input_tokens`; `opencode`: `cache.read`; `codex`: `cached_input_tokens`; `agy`: `cache_read_tokens`);
  - `input_tokens` = toda la entrada no servida desde caché, incluyendo la creación de caché (`claude`: `input_tokens + cache_creation_input_tokens`; `opencode`: `input + cache.write`; `codex`: `max(0, input_tokens - cached_input_tokens)`; `agy`: `input_tokens`).
- El coste se toma del CLI si lo reporta o de `prices` en config. `usage_summary` (`GET /api/usage`, `crewboss usage summary [--since] [--until] [--group-by tool|model|member|team|persona]`) agrega totales, `status` expone `usage_today`, y las rondas de team y vistas de team (`run_show.accumulated_usage`, `team_show.usage`, `team_overview.usage_today`) suman dinámicamente el uso de sus runs sin duplicar almacenamiento. Los agregados distinguen coste conocido y desconocido (`cost_usd` es `null` si ningún run tiene precio; `known_cost_runs` y `unknown_cost_runs` cuentan cuántos runs tienen o no precio) y nunca muestran `$0` para costes desconocidos (en CLI, JSON y panel).
- Con `--attachment` se añade siempre al prompt `Read the attached context file: <ruta>`; `opencode` además lo recibe con `-f`. Los runners se ejecutan con acceso completo; `effort` lo ignoran `claude` y `opencode` (avisando en `agent.log`).
- Se conserva el **fallback** en el pipeline único (`executeRound` en `src/round.js`), compartido por `agent`, tareas recurrentes, turnos de miembro y rondas de team: si un candidato termina con `answer.md` vacío (también si solo contiene espacios) o su parte de `agent.log` dice `no output produced`, se prueba el siguiente del nivel sin límite de tiempo. También se reintenta si, en menos de 60 s, hay una salida distinta de 0 o errores como 429, quota o model_not_found en su parte del log. Se vacía `answer.md` antes de cada intento para no reutilizar la respuesta anterior. Se informa como `Failed at startup: herramienta:model (motivo) -> trying herramienta:model`. Una excepción al lanzar (binario ausente, timeout) cuenta como salida 1 con su duración real, así que un timeout tras una ejecución larga no se reintenta. Con `--model` no hay reintentos.
- Los candidatos con `paid: true` se excluyen salvo `--allow-paid` (en `agent`) o rondas profundas con `deep_allow_paid`.

## Almacén, tareas, teams, members y buzón único

Todo vive en SQLite (`<root>/.crewboss/crewboss.db`, `src/store.js`), con WAL, `foreign_keys` y `busy_timeout` activos. `meta.schema_version` guarda la última migración aplicada; las migraciones son una lista que solo crece (nunca se edita una publicada), cada una se aplica en su propia transacción junto con la subida de versión, y una base más nueva que el código se rechaza.

- **Tareas:** una única tabla `tasks` con IDs hexadecimales de 8 caracteres (`[a-f0-9]{8}`), unifica tareas puntuales (`recurrence IS NULL`) y recurrentes (`recurrence IN ('schedule', 'every_minutes', 'adaptive')`). Los estados son `open | in_progress | paused | done | retired`. El asignado/propietario es `member_id` (FK a `members(id) ON DELETE SET NULL`, obligatorio en tareas recurrentes; crear una tarea puntual con un `--member` inexistente es error).
- **Teams y members:** `teams` (nombre, `goal`, `rules`, `brief_at` (09:00 local por defecto), `last_brief_at` (instante exacto de la última revisión), sesión y digest de la conversación) y `members` (nombre, `team_id`, rol, `lead` booleano —como mucho un líder por team—, nivel, modo). Asignar una tarea puntual abierta (`open|in_progress`, sin recurrencia) a un member —desde `task add`/`update` en cualquier superficie o `pullSync`— entrega `"New task assigned: <title> (<id>)"` como mensaje `in` en su buzón para que arranque en el siguiente pase del planificador. Un member no pausado (en un team no pausado) vence en `listDueMembers` si tiene mensajes `in` sin leer o si tiene tareas puntuales abiertas asignadas y su último turno (`runs.kind = 'member'`) empezó hace al menos `policy.member_work_interval_minutes` (`0` desactiva esta regla). Los leads nunca reciben turnos `member`: sus mensajes de buzón y sus tareas puntuales despiertan al team; la tarea vuelve a vencer tras el intervalo desde la última ronda de team. El prompt del team incluye y consume el inbox y las tareas propias del lead. `member say` dirigido al lead se entrega al hilo del team. En cada turno de member se escoge **una** tarea (`selectMemberTask`): la que indique el buzón o, si no, la de fecha/hora `due` más próxima, luego mayor prioridad (`high` > `medium` > `low`) y luego la más antigua; se marca `in_progress` al empezar (nunca en `--dry-run` ni en rondas omitidas), se muestra al member su cola completa (id, título, `due`, prioridad) para poder avisar de sobrecarga al líder, y al terminar se cierra (`done`) si el informe trae `status: "done"` o se añade un comentario de progreso/pregunta si no la cerró ni comentó directamente. `watches` cuelga de un team; a lo sumo uno puede tener `metric = 1` por team (índice único parcial), y guarda junto al último valor (`last_output`) el anterior (`previous_output`), actualizado cada vez que el valor cambia.
- **Buzón:** una única tabla `messages` (propietario `run | task | team | member`, dirección `in`/`out`, tipo). `runs.kind` acepta `agent|task|team|member` con `task_id`/`team_id`/`member_id`. La memoria usa los ámbitos `global`, `persona:<nombre>`, `project:<id>`, `task:<8-hex>`, `team:<8-hex>` y `member:<8-hex>`.
- **Sincronización:** tablas auxiliares `task_refs` (referencias externas por extensión), `sync_outbox` (cola duradera de envíos) y `sync_cursors` (cursores de pull por extensión).
-
- **Configuración y mods sincronizados:** `syncConfigTasks` crea/actualiza en el almacén las tareas de `crewboss.json` (`tasks`) y de mods activados (`mods.<mod>.tasks`), creando automáticamente el `member` (y `team`) si faltan, retirando (`status = 'retired'`) las eliminadas del config sin borrar su historial, y preservando pausas hechas por CLI. La CLI/MCP/HTTP rechazan editar o borrar tareas `config`/`mod:*`, pero permiten `pause`/`resume`/`run`/`wake`.
- **Planificador e instalador únicos (`serve`, `crewboss install|uninstall`):** `crewboss install` (Linux systemd / macOS launchd, `src/schedule.js`, `src/units.js`, `src/launchd.js`) instala una sola unidad `serve`; también reconcilia y elimina otras unidades con `unit_prefix`. `serve` ejecuta un pase al arrancar, cada 60 segundos y tras escrituras API o llamadas de canales que generan trabajo, sin solapar pases. Reintenta `sync_outbox`, importa cambios externos (`pullSync`), ejecuta `watches` vencidos y despacha el trabajo pendiente (agentes delegados en cola por orden de reserva, tareas recurrentes, turnos de member y rondas de team en procesos desacoplados con su propio candado `<logs_dir>/tasks/<id>.lock`, `members/<id>.lock`, `teams/<id>.lock`) bajo el límite global `policy.max_parallel_agents` (contando rondas en curso, candados activos y agentes delegados lanzados; los agentes iniciados directamente por un usuario vía CLI `agent` o `agent_start` sin cola no cuentan). Cuando hay contención, prioriza primero el trabajo que responde al usuario (teams —incluida la bandeja de su líder— y members con mensajes entrantes sin leer con `origin = 'user'`), luego agentes delegados en cola y después un round-robin persistido (`meta.scheduler_rr_cursor`) en orden `tasks` → `teams` → `members` para los huecos restantes. Un bucle independiente entrega mensajes y eventos a los canales cada 2 segundos. Supervisa los servicios y canales de mods activados y los reinicia con espera creciente tras fallos. El mantenimiento `tidy` configurado corre diariamente a las 07:00 locales y registra la última hora exacta en `meta.last_tidy_at`.
- **Rondas, prompts y enrutado:** el pipeline único (`executeRound` en `src/round.js`) cubre selección de candidato, `collect` opcional (adjunto si supera ~60 KB), `prompt.txt` (`src/prompts.js`), lanzamiento con fallback y reanudación de sesión del runner (`planSession`, con las ventanas de `policy.session_resume_window_minutes`/`session_max_age_minutes`), `parseReport`, notas de memoria, hallazgos a tareas deduplicadas en el almacén + informe + entrega best-effort de `sync_outbox` cuando `project` está definido (`src/reports.js`), registro en `runs` y enrutado de mensajes salientes. Los mensajes y preguntas de un member no líder (en su turno o en su tarea recurrente) van al buzón de su líder como `in`/`update` y despiertan al team. Los de un líder van al hilo del team y al canal si no hay coordinador, o al líder coordinador si está configurado; las respuestas a un mensaje del usuario conservan su hilo. Los de un member sin team van a su propio hilo y al canal. Los avisos automáticos de error quedan internos o van al líder de operaciones, nunca al canal.
- **Interfaz unificada (`task` / `/api/tasks` / `task_*`):** `crewboss task add "<title>" --member M (--every N | --schedule "<OnCalendar>" | --adaptive) ...` crea una tarea recurrente; sin flag de recurrencia crea una tarea puntual en el almacén (`--project P`, `--member M` opcional). `task list [--recurring]`, `task show|update|done|comment|pause|resume|wake|rm|run|say|messages|runs <id>` operan sobre el almacén unificado (aceptando `name` para tareas de config/mod). `team rm` rechaza borrar un team con tareas recurrentes abiertas salvo con `--with-tasks`.

## Preguntas pendientes

Los prompts de teams y members muestran las preguntas salientes aún sin respuesta del usuario, y piden no repetirlas ni recordar una pregunta más de una vez cada 24 horas. El enrutado suprime como mensaje interno una pregunta saliente normalizada que coincida con otra pendiente en las últimas 24 horas, o enviada por el mismo team en ese minuto, y deja un aviso en `agent.log`.

## Agentes

`crewboss agent <persona> "<task>"` ejecuta una persona ad-hoc con acceso completo. Dentro de un agente (`CREWBOSS_RUN_ID`), el comando reserva una ejecución pendiente y devuelve `queued agent run <id>` sin iniciar otro runner en el sandbox. `serve` la lanza con las opciones guardadas; al terminar, el resultado despierta al owner indicado por `CREWBOSS_NOTIFY` o al buzón del run que delegó. Estas ejecuciones comparten el límite global `policy.max_parallel_agents` (3 por defecto) con el resto de rondas lanzadas por `serve`; los agentes lanzados directamente por un usuario (`crewboss agent` fuera de un agente o `agent_start` sin cola) no cuentan contra ese límite. Con `--member <name>` (donde `<persona>` puede omitirse para usar `member.role`), atribuye el run a `runs.member_id`, aplica la persona, nivel y memoria del miembro (`member:<id>`, además de `global`, `team:<id>` y `persona:<role>`) y `say` guarda las respuestas en `member:<id>` en lugar de `persona:<name>`. `--dry-run` imprime el comando que lanzaría. Logs en `<logs_dir>/agents/<persona|member-id>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md` y `choice.json` (nivel, candidato elegido, si fue forzado, descartados con motivo, inicio, fin y código de salida; en `--dry-run`, `dry_run: true` y no se lanza nada).

## Memoria y reglas duraderas

Las notas de memoria tienen un ámbito (`global`, `persona:<nombre>`, `project:<id>`, `task:<id>`, `team:<id>` o `member:<id>`) y se escriben con `crewboss memory add|list|search|rm` o con un campo `memory: [{scope, text}]` (o cadenas simples) en el JSON del informe de una ronda. Las notas simples de un turno de member o del lead se guardan en la memoria de ese member. `memory add` sin `--scope` usa `global`: es la wiki compartida de la empresa, visible por todos los teams y members; añade ahí cualquier hecho duradero que otros necesiten saber. Al construir un prompt se inyectan las notas más recientes de sus ámbitos bajo `# Memory` hasta `memory_max_bytes` (8192 por defecto; 0 excluye las notas normales, pero mantiene las reglas duraderas); con FTS5 disponible (no en Node 22.13) `memory search` usa búsqueda de texto completo, si no, `LIKE` con todas las palabras.

Una nota (o un mensaje entrante de `task say`/`member say`/`team say`) que empieza por `RULE:` o `PREFERENCE:` es una **regla duradera**: al construir el prompt se incluye siempre antes que las notas normales, así que sobrevive al límite de tamaño aunque la memoria lo supere. Un mensaje del usuario que empiece por uno de esos prefijos se guarda en memoria del team o member destinatario (para `task say`, en la del member asignado) en el momento, sin esperar a que el agente la anote en su siguiente ronda.

## Canal agente ↔ lanzador

Común a todos los runners (`src/events.js`), apoyado en el buzón único (`messages` con `owner_kind = 'run'` y `owner_id = String(runId)`).

- **Store:** `Store.deliver('run', runId, {direction, kind, text})` escribe eventos (`direction` `out` agente→lanzador | `in` lanzador→agente, `kind` `started|finished|blocked|question|note|reply`), `listRunEvents({since, runId, direction, limit, notify})`, `lastRunEventId()` y `takeInbox('run', String(runId))` (devuelve los `in` sin leer y marca `read_at` en una transacción).
- **Identidad y entrega al propietario:** `agent` y las tareas recurrentes pasan `runEnv(runId, config)` = `CREWBOSS_RUN_ID` y `CREWBOSS_CONFIG`. `notify` e `inbox` resuelven el run por `CREWBOSS_RUN_ID` o `--run` antes de cargar la config. Cuando `runs.notify` es `run:<id>`, `task:<id>`, `team:<id>` o `member:<id>` (`ownerFromAddress` en `src/session.js`), `deliverToOwner` despierta al propietario entregándole un `in`/`wake` en `messages` al recibir `notify` o `finished`.
- **Eventos automáticos y comandos:** `started` y `finished` se registran automáticamente (salvo en `--dry-run`) sin hacer fallar el run. `notify --kind blocked|question|note`, `inbox`, `say <run> <mensaje>` (guarda Q/A en memoria salvo `--no-remember` o `memory.remember_answers: false`) y `events [--follow] [--since] [--run] [--session | --all-sessions] [--all] [--limit] [--json]` operan sobre el buzón. En JSON, `eventView` incluye `run_name`, `repo`, `notify` y `team` (`{id, name} | null`).
- **Prompt y pre-flight:** `communicationSection` añade `# Comunicación` o `# Communication` según el idioma del preamble (añade `SendMessage`/`ListAgents` solo en `claude` con sesión viva, nunca con `task:`/`team:`). Con `preflight`, `Store.getRun`/`listRuns` calculan `preflight.planned` buscando un mensaje `out`/`note` de ese run cuyo `text` empiece por `PLAN:` en `messages`.
- **API:** `GET /api/events?since=&run=&direction=&limit=`, `POST /api/runs/<id>/messages` `{message, remember?}` y `events` en `GET /api/runs/<id>`.

## Presencia de sesiones principales

Cada sesión principal que lanza agentes declara su presencia mientras existe. Se apoya en `--notify`, `messages` (`owner_kind = 'run'`) y `CREWBOSS_RUN_ID`, y vive en `src/presence.js`.

- **Store:** tabla `presence` (`session` clave, `state` `busy|idle`, `cwd`, `label`, `updated_at`, `started_at`) y `runs.notify`. Métodos de `Store`: `setPresence(session, {state, cwd, label, expired})`, `removePresence`, `listPresence`; `listRunEvents` acepta `notify` (eventos de los runs de esa sesión).
- **Comando:** `crewboss presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]`, pensado para hooks de Claude Code (`UserPromptSubmit` → busy, `Stop` → idle, `SessionEnd` → gone). Rapidísimo y silencioso: no escribe nada en stdout ni stderr y **sale siempre con 0**, también con argumentos inválidos, config ausente o base rota; los errores van a `<logs_dir>/presence.log` (o a `presence.log` en el directorio temporal si no se pudo cargar la config). Con `CREWBOSS_RUN_ID` en el entorno no hace nada (los agentes de crewboss también son sesiones de Claude, y no deben declarar presencia principal). Identidad (`src/session.js`): `--session`, si no `uds:$CLAUDE_CODE_MESSAGING_SOCKET` (la dirección que acepta `SendMessage`, que cada sesión de Claude Code hereda en hooks y Bash), si no el JSON del hook por stdin (tope de 1 s; solo se lee en este caso) con `claude-<8 primeros caracteres de session_id>`. `label` (nombre mostrado, nunca la ruta del socket): `--label`, si no, para identidades derivadas (`uds:` o `claude-…`), `<carpeta de cwd>·<sufijo corto de la identidad>` (`presenceLabel`, p. ej. `Workspace·61164`); una sesión con nombre dado por `--session` se muestra con ese nombre. Sin `--cwd` ni cwd del hook, usa el directorio actual. `agent` usa la misma identidad como `--notify` por defecto (`resolveNotify`: `--notify`, `CREWBOSS_NOTIFY`, `uds:<socket>`; la del socket nunca dentro de un agente, con `CREWBOSS_RUN_ID`) y `--dry-run` imprime `Notify: <sesión> (from <origen>)`. `launch()` quita `CLAUDE_CODE_MESSAGING_SOCKET` y `CLAUDE_CODE_MESSAGING_TOKEN` del entorno de todo hijo (`withoutSessionCredentials`).
- **Caducidad:** `isPresent` / `livePresence`: una presencia sin actualizar en 15 min (`idle`, `IDLE_TTL_MS`) o 60 min (`busy`, `BUSY_TTL_MS`) se considera ida; `gone` borra la fila.
- **API:** `GET /api/presence` (misma autenticación que el resto) → `[{session, label, state, cwd, started_at, updated_at, agent_count, agents, events}]` solo con las presencias vivas, de la más antigua a la más reciente; `agents` son los runs `running` (no dry-run) con esa sesión en `notify` (como `GET /api/runs`), `events` los últimos 20 eventos `out` de todos los runs que la tienen como `notify`.
- **Hooks de ejemplo** (los instala quien use la sesión principal, nunca crewboss) en `.claude/settings.json` del workspace:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "crewboss --config <ruta>/crewboss.json presence busy" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "crewboss --config <ruta>/crewboss.json presence idle" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "crewboss --config <ruta>/crewboss.json presence gone" }] }]
  }
}
```

## Personas y skills

Ficheros Markdown con front matter: `name`, `size`, `skills` (lista de **nombres** de skill, p. ej. `remember` o `<mod>/<skill>`) y `dir`, seguido del cuerpo con las instrucciones. Los campos antiguos `mode`, `allowed_tools`, `disallowed_tools` y `approval` se aceptan con aviso y se ignoran.

Cada **skill** (`src/skills.js`) es una carpeta `<skills_dir>/<nombre>/` (por defecto `skills/<nombre>/`, o `<mod>/skills/<nombre>/` en un mod que declare `"skills"` en `crewboss-mod.json`) con un `SKILL.md` cuyo front matter exige `name` (idéntico al nombre de la carpeta) y `description` (una o dos frases), seguido del cuerpo; la carpeta puede incluir otros ficheros (referencias, scripts, plantillas). Un nombre desconocido, una descripción ausente, un `name` distinto al de la carpeta, una ambigüedad entre dos mods o una ruta/symlink que escape de su raíz fallan al cargar. Los prompts (agente, team, member y tarea recurrente) inyectan una sección `# Skills` con divulgación progresiva: nombre, descripción, ruta absoluta de `SKILL.md` e instrucción de leer el fichero (y los que referencie) antes de realizar trabajo que coincida, sin incrustar el cuerpo. El registro expone `skill_list` (`name`, `description`, `source`, `path`, `personas`) y `skill_show` (`src/operations/skills.js`), con CLI (`skill list|show`), MCP, HTTP (`/api/skills`, `/api/skills/:name`) y grupo **Skills** en el panel web generados automáticamente.

## Usuarios e identidades

`users` conserva nombre y hash de token API; `user_identities` vincula identidades externas (`proxy:<id>` o `<canal>:<sender_id>`) al usuario autenticado. Tokens aleatorios de 32 bytes (base64url) se almacenan como hash SHA-256 y se verifican en tiempo constante. No hay roles de permisos: la identidad se usa para autoría y para evitar que remitentes no vinculados controlen el workspace. Migración 39 elimina las columnas de rol y las tablas/columnas de aprobaciones.

## Servidor HTTP (`serve`) y API JSON

`crewboss serve` (`src/server.js`, `node:http`) lee y escribe el mismo almacén SQLite y sirve una única web integrada: el panel integrado en `/`, la API JSON en `/api/*`, las UIs de mods activas (`mods.<mod>.ui: true`) en `/mods/<mod>/` y `/health`. Por defecto escucha solo en loopback.

**Autenticación HTTP (sin acceso anónimo en ningún caso, tampoco en loopback, salvo `GET /health` y los ficheros estáticos del panel en `/` para renderizar el inicio de sesión):**
1. `Authorization: Bearer <token>` o cookie de sesión por usuario `crewboss_token` (`HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`, `Secure` en HTTPS), establecida por `GET /?token=<token>` (redirige 303 a `/`) o `POST /api/auth/login` (`POST /api/auth/logout` la borra);
2. Identidad de proxy de confianza (`server.trusted_identity_header`): se honra **únicamente** cuando la dirección TCP del peer (`req.socket.remoteAddress`) es loopback (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`), buscando `proxy:<valor>` en `user_identities`. Una identidad desconocida devuelve `401` nombrando exactamente qué identidad añadir.
- **Bootstrap:** si no existe ningún usuario en el almacén, `crewboss serve` imprime en stderr cómo crear el primer usuario (`crewboss user add <name>`) y la API responde `401` con `bootstrap_required: true`. `--no-token`, `CREWBOSS_NO_TOKEN`, `CREWBOSS_TOKEN` y el token compartido auto-generado ya no existen.
- **Autorización y autoría:** cada petición autenticada puede ejecutar cualquier operación y graba su `name` como autor en mensajes, comentarios y notas de memoria.

La cabecera `Host` debe ser una dirección esperada (contra DNS rebinding): en loopback, la de escucha y `localhost:<puerto>` (más `127.0.0.1` y `[::1]` si escucha en `localhost`); con `server.public_url`, solo la de esa URL (obligatoria con `server.host: "0.0.0.0"` o `::`); con otro host, solo `host:puerto`. Un `Origin` que no corresponda se rechaza; las escrituras exigen `Content-Type: application/json` y un objeto JSON (cuerpo de hasta 1 MB). Cabeceras CSP `default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'`, `X-Frame-Options: SAMEORIGIN`, `nosniff`, `no-referrer` (permitiendo iframes del mismo origen para embeber UIs de mods dentro del panel). Con `server.host` fuera de loopback se avisa de que queda expuesto a la red. «Ejecutar ahora» lanza el comando `run` correspondiente como proceso hijo separado (`detached`, sin esperar) y responde 409 si el candado está ocupado. `runs.work_dir` (directorio de trabajo del agente) se expone en la API como `repo`.

### Introspección, flujo en vivo, configuración, salud y diagnóstico

- **`GET /api/schema`** (solo HTTP; equivalente HTTP de MCP `tools/list`, con las mismas reglas de auth/`Host`/`Origin`): devuelve `{groups, operations}` derivado íntegramente de `OPERATIONS`, con `name`, `mcp`, `cli`, `group`, `view` (`list` | `detail` | `null`), `description`, `inputSchema`, `annotations`, `scheduleAfterWrite` y `http` (`{method, path}`).
- **`GET /api/stream`** (SSE en `src/stream.js`, mismas reglas de auth/`Host`/`Origin`): vacía las cabeceras (`flushHeaders`) y envía de inmediato `retry: 3000` y `: connected` al conectar antes de que exista ningún evento. Un único poller compartido en `serve` consulta SQLite cada 1 s mediante cursores indexados por tabla (`messages.id`, `runs.id`, `runs.ended_seq`, `message_deliveries.updated_seq`, añadidos en la migración 33 con triggers para observar también procesos desacoplados), envía `: heartbeat` cada 25 s y limpia clientes al desconectar. Cada evento lleva `id: <msgId>:<runStartId>:<runEndSeq>:<deliverySeq>`, de modo que `Last-Event-ID` reanuda sin pérdidas ni duplicados. Formas de los eventos:
  - `event: message` → `{id, owner_kind, owner_id, direction, kind, origin, author, text, at}`
  - `event: run` → `{id, kind, name, status, phase: "started"|"finished", owner: {kind, id, name}, task_id, team_id, member_id, notify, tool, model, started_at, ended_at, exit_code, duration_ms, summary}`
  - `event: delivery` → `{message_id, channel, status: "delivered"|"failed", ref, delivered_at, attempts, last_error, last_attempt_at}`
  - `event: run_output` → `{run_id, size}` (limitado a como mucho 1 evento/segundo por run activo cuando crece `agent.log`; no altera los cursores SQLite)
  - **Resumen de cabecera de team (`team_overview` / `GET /api/teams/:id/overview`)**: operación de solo lectura del registro (CLI `team overview <id>`, MCP `team_overview`, HTTP) que devuelve en una sola llamada la cabecera completa del hilo del team: `goal`, métrica (`latest` y `previous`), trabajo completado hoy de cada member (y último turno correcto / fallo del líder), preguntas pendientes del team y de tareas en espera, estado `paused`, rondas/agentes actualmente en curso (`working`) y `usage_today`.
- **Configuración (`config_get` / `GET /api/config`, `config_set` / `PUT /api/config`)**: `config_get` devuelve el JSON crudo de `crewboss.json` (`raw`) y su resumen resuelto (`resolved`: `path`, `root`, `skills_dir`, `server`, `coordinator_team`, `mods`, `uis`, `services`, `channels`, `tasks`). `config_set` recibe `{config}` (anotado `destructiveHint: false, idempotentHint: true`), lo valida con `loadConfig` sobre un fichero temporal en la misma carpeta, rechaza con el mensaje exacto de validación sin tocar el original y escribe de forma atómica con sangría de 2 espacios y salto final; la recarga en caliente de `serve` lo recoge automáticamente.
- **Logs de ejecución (`run_log` / `GET /api/runs/:run_id/log`)**: reutiliza `readRunFiles` (`src/rundir.js`) para devolver `prompt.txt`, `answer.md` y el final acotado de `agent.log` (hasta 64 KB por defecto, configurable con `tail_bytes`), o un fragmento incremental a partir del desplazamiento en bytes `since` (devolviendo `log_size`, `log_offset` y `next_offset`), respetando los límites de `logsDir` y rechazando symlinks.
- **Uso y coste (`usage_summary` / `GET /api/usage`)**: operación de solo lectura del registro (`usage summary [--since] [--until] [--group-by tool|model|member|team|persona]`) que suma tokens y coste USD de runs no dry-run; `status` añade `usage_today`.
- **Salud (`status` / `GET /api/status`)**: `serve` persiste el snapshot `meta.serve_status` al arrancar, tras cada pase del planificador (con `last_pass_at` y `last_pass_duration_ms`) y ante cada cambio de estado de un servicio o canal supervisado (`state`, `restarts`, `last_exit`, `pid`, `started_at`). Dentro de `serve` devuelve el estado vivo; desde CLI o MCP lee el snapshot persistido y lo combina con el almacén (`deliveries` pendientes y último error por canal, `running_rounds`, `error_backoff`, `sync_outbox`, `usage_today`, además de `sync`, `tasks`, `recurringTasks` y `fullTextSearch`).
- **Diagnóstico (`doctor` / `GET /api/doctor`, `src/doctor.js`)**: comprobaciones de solo lectura (`{ok, checks: [{check, ok, detail, fix}]}`): `config`, `runners` (CLI de cada candidato en `PATH`), `mods` (presentes y en su commit fijado), `skills` (toda skill referenciada por cualquier persona resuelve y es válida), `service` (unidad systemd o plist launchd instalada y coincidente con binario y config), `serve` (frescura del snapshot `serve_status`, ≤ 180 s), `store_integrity` (`PRAGMA integrity_check`), `schema_version` (sin migrar el almacén) y `logs_dir` (escribible). La CLI devuelve código de salida 1 si falla cualquier comprobación.

### Web integrada (`/`) y UIs de mods (`/mods/<mod>/`)

El paquete incluye la aplicación web en `web/` (sin dependencias ni paso de compilación, módulos ES nativos, sin estilos ni scripts en línea para cumplir la CSP `default-src 'self'`). `serve` la sirve siempre en `/`, y monta cada mod con `"mods": {"<mod>": {"ui": true}}` en `/mods/<mod>/` (con redirección `/mods/<mod>` → `/mods/<mod>/` para conservar las rutas relativas y reutilizar `/api` en el mismo origen). La clave `ui` de nivel superior y las rutas `/admin` y `/admin/` ya no existen.

**Regla:** el panel se genera desde el registro (`GET /api/schema`); solo las vistas específicas listadas abajo están escritas a mano. Cualquier operación o grupo nuevo añadido a `src/operations.js` aparece automáticamente en la navegación, tablas (`view: list`, con filtros colapsados en un desplegable *Filters* en pantallas estrechas y estado derivado `paused`/`active` para objetos con `paused_at`), vistas de detalle (`view: detail`) y formularios de escritura (coerción en cliente; el servidor sigue siendo el validador) sin tocar `web/`. Las UIs de mods activas llegan al panel desde `config_get` (`resolved.uis`) y aparecen en la navegación como páginas con su nombre y descripción.

Módulos en `web/`: `auth.js` (lógica pura de inicio de sesión sin DOM), `schema.js` (modelo puro esquema → UI, columnas, estado derivado, coerción y rutas sin DOM), `chat-model.js` (modelo puro de conversación, parser del compositor, orden de hilos, ventana de sesiones 24 h, no leídos, filtro de actividad y modelo de cabecera), `api.js` (cliente HTTP, login/logout y errores de autenticación), `stream.js` (único `EventSource` a `/api/stream` que pasa a *Live* al recibir `open`), `forms.js` (formularios generados y ejecución de operaciones), `views/generic.js` y `app.js` (pantalla de inicio de sesión pegando token o instrucciones de bootstrap, usuario actual + *Logout* en la barra superior y navegación).

Únicas vistas específicas escritas a mano (`web/views/`), construidas sobre las mismas piezas generadas:
- **Overview (`views/overview.js`)**: `status`, resultados de `doctor` con sus pistas `fix` y rondas en curso, actualizados en vivo vía SSE.
- **Conversation (`views/team-chat.js`)**: reemplaza al mod `crewboss-chat` directamente sobre el registro y SSE:
  - **Lista de hilos**: primero los teams (el `policy.coordinator_team` si está configurado, luego el resto por última actividad) y después los hilos de sesiones interactivas (`runs.notify` distinto de `team:`/`task:`/`member:`/`run:`) con eventos en las últimas 24 h; en móvil lista primero y luego hilo con retorno por botón Atrás del navegador (hash `#/chat/t/<hilo>`), en escritorio lado a lado; marcas de no leído en `localStorage` con acción *Mark all read* y botón `+` para crear teams (`team_add`,). Los mensajes enviados usan el nombre del usuario autenticado (el ajuste localStorage *User* ya no existe).
  - **Cabecera del team** (desde `team_overview`): objetivo, métrica actual vs anterior, trabajo completado hoy de cada member, preguntas pendientes, *Pause*/*Resume* e indicador de rondas/agentes activos.
  - **Mensajes y actividad**: muestra por defecto mensajes de usuario, team y members; el botón *Activity* (recordado por hilo en `localStorage`) añade rondas, eventos de agente y avisos de sistema de forma compacta; todo se actualiza en vivo por SSE; las preguntas del team incluyen botones *Yes*/*No*.
  - **Sintaxis del compositor** (`web/chat-model.js`):
    - texto plano o respuesta a mensaje de team → `team_say` al team del hilo;
    - `@Member texto` → `member_say` con el usuario autenticado como autor;
    - `@Team texto` (si no coincide con un member) → `team_say` a ese team;
    - `@persona texto` → `agent_start` (con `notify: "team:<id>"` para que sus eventos aparezcan en el hilo);
    - `@persona#123 texto` o respuesta a mensaje de agente → `say` al run 123.
    - Los hilos de sesión son de solo lectura salvo respuestas a mensajes de agente y `@persona#id`. Teclado: `Enter` envía, `Shift+Enter` inserta salto de línea.
- **Users (`views/users.js`)**: crear usuarios, rotar tokens, gestionar identidades externas (`<provider>:<id>`) y eliminar usuarios.
- **Mod UI (`views/mod-ui.js`)**: abre una UI de mod activa dentro del marco del panel en un `<iframe>` a altura completa apuntando a `/mods/<mod>/`, manteniendo visible la navegación y con enlace *Open full screen*.
- **Run (`views/run-detail.js`)**: `run_log` (`prompt.txt`, `answer.md`, `agent.log` en vivo mediante SSE `run_output` + `since` sin polling), botones *Stop* (`run_stop`), formulario *Steer* (`run_steer`), responder/continuar (`say`), tokens/coste USD y eventos del run.
- **Usage (`views/usage.js`)**: página de uso y coste basada en `usage_summary`, con filtros de fecha (`since`, `until`) y agrupación por `tool`, `model`, `member`, `team` o `persona`.
- **Config (`views/config.js`)**: editor JSON cargado desde `config_get`, con guarda de parseo que impide guardar JSON inválido, muestra el error exacto de validación de `config_set` y actualiza la navegación al guardar (editable por usuarios autenticados).
- **Mods (`views/mods.js`)**: listado (`mod_list`) y acciones directas para añadir, actualizar o eliminar.
