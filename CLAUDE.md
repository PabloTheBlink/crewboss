# foreman

Orquestador agnóstico de agentes de IA por CLI: lanza **agentes** (personas en `.md`) y **rutinas programadas** (timers de systemd) que analizan o corrigen algo y publican un informe con hallazgos en un **gestor de tareas** enchufable.

Lo usarán dos sitios distintos, así que **nada del código puede asumir ninguno de ellos**:
- **Trabajo**: solo Claude Code (`claude`) y el gestor de tareas de la empresa.
- **Devetty** (proyecto personal): `codex`, `agy` y `opencode`, con el gestor «Tack» y comprobación de cupo propia. Lo adoptará después por configuración y plugins (ver «Adopción en Devetty»).

Se distribuye por npm para que cualquiera lo instale: paquete **`@pablotheblink/foreman`** (el nombre `foreman` está cogido en npm), binario **`foreman`**.

## Estado

Hay especificación y código de referencia, pero todavía no hay implementación. `reference/` contiene la versión original en Python, acoplada a Devetty (`agent.py`, `routines.py`, sus tests, configs y docs). **Léela entera antes de empezar:** el comportamiento ya está resuelto y probado allí, y hay que portarlo a Node, no reinventarlo. Cuando esté todo portado, borra `reference/`.

## Reglas

- Node ≥ 20, módulos ES (`"type": "module"`) y **sin dependencias** (ni de ejecución ni de desarrollo): solo la librería estándar de Node.
- Tests con `node:test` y `node:assert`. Los procesos (`spawn`) y los relojes se inyectan para poder simularlos: ningún test llama a un CLI real ni a una red.
- Prohibido en el código: Devetty, Tack, microapps, Gemini o cualquier nombre de empresa, producto o persona. Lo específico va en la configuración o en plugins de quien lo use. Única excepción: el scope del paquete en `package.json`.
- Nada de alias, capas de compatibilidad ni flags legacy del original: un único modelo limpio.
- Ejecuta las suites con tope de tiempo y memoria: `bash -c 'ulimit -v 2000000; timeout 120 node --test'`. En macOS `ulimit -v` no se puede fijar (la suite corre igual, sin tope) y no hay `timeout`: usa `bash -c 'perl -e "alarm 120; exec @ARGV" node --test'`. Si en Linux V8 no arranca con ese tope, usa `timeout 120 node --max-old-space-size=1536 --test`.
- Código y mensajes de la CLI en inglés. Este documento está en español.

## Interfaz

Paquete npm con `"bin": {"foreman": "bin/foreman.js"}`; código en `src/`, tests en `test/`.

```
foreman [--config PATH] agent <persona> "<task>" [--size small|medium|large]
               [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
foreman [--config PATH] routines list
foreman [--config PATH] routines run <name> [--dry-run]
foreman [--config PATH] routines install | uninstall
```

La configuración se busca en `--config`, después en `$FOREMAN_CONFIG` y por último en `./foreman.json`. Las rutas relativas se resuelven contra la carpeta del fichero de configuración, que es la **raíz** del workspace usuario. Los logs y los informes del tracker `file` quedan dentro de esa raíz: el workspace usuario debe ignorarlos en su `.gitignore`.

## Configuración (`foreman.json`)

```json
{
  "personas_dir": "agents",
  "logs_dir": "logs/foreman",
  "preamble": "Texto opcional que se antepone a todo prompt (reglas del workspace).",
  "write_instructions": "Texto opcional que se añade a las rutinas en modo write.",
  "unit_prefix": "foreman-",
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

- `tiers`: exactamente `small`, `medium` y `large`; cada uno, lista de candidatos `{tool, model, effort?, paid?}` de más barato a más caro. `paid` es opcional y vale `false` por defecto. `tool` tiene que ser un runner existente.
- `tracker.type`: `file` (integrado) o `command` (plugin ejecutable, ver «Plugins»).
- `quota`: `null`, o bien un plugin ejecutable `{"command": [...]}`.
- Una rutina indica `size` (elige de `tiers`) **o** `tool` + `model` (+ `effort`), nunca ambos. `mode` vale `read` (por defecto) o `write`. Opcionales: `allowed_tools` (lista) y `options` (objeto libre que foreman ignora, para que lo lean los colectores). Cualquier otra clave es un error.
- El `prompt` de una rutina debe ser un fichero existente dentro de la raíz.
- `project` y `assignee` son cadenas opacas no vacías: solo las interpreta el tracker.
- Valida la configuración al cargarla, con errores claros y rechazando claves desconocidas (ver `load_config` y `load_tiers` en la referencia).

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

`priority` vale `"high"` o `"medium"`. Cualquier fallo del tracker se convierte en `TrackerError`, que define el paquete.

El tracker `file` integrado implementa el mismo contrato en proceso: guarda las tareas en `<dir>/tasks.json` (ids uuid cortos, `status: "open"` mientras estén abiertas; se cierran editando el fichero) y cada informe en `<dir>/<source>/<YYYYmmdd-HHMM>[-n].md` y `.json`. Sirve para probar y para quien no tenga API.

**Quota (opcional)** (`{"command": [...], "timeout_seconds": 30}`):

```
stdin:  {"candidate": {"tool", "model", "effort"?, "paid"}}
stdout: {"skip": null}   o   {"skip": "motivo"}
```

Si devuelve un motivo, se salta ese candidato. Si el plugin falla, también se salta, con motivo `quota check failed: …`. Con `--model` (candidato forzado) el cupo solo se avisa. Sin plugin, nunca se salta ninguno.

## Runners

Un runner por CLI: construye el comando según el modo `read` o `write`, y el lanzador recoge `answer.md` y `agent.log` igual que `launch()` en la referencia.

- **stdin cerrado siempre** (`stdio: ['ignore', …]`) en todos los CLIs: si no, Codex se queda colgado.
- Si hay timeout, se lanza con `detached: true` y se mata el grupo entero con `process.kill(-pid, 'SIGKILL')`.

| Tool | read | write |
|---|---|---|
| `claude` | `claude -p <prompt> --model M --output-format text --permission-mode plan` | igual, con `--permission-mode acceptEdits`; si la rutina o la persona definen `allowed_tools`, se añade `--allowedTools a,b` |
| `codex`, `agy`, `opencode` | copiar exactamente `build_command()` de `reference/agent.py` | ídem |

- En `claude`, `effort` no aplica: si llega, se ignora y se avisa en `agent.log`. La respuesta es stdout, que va a `answer.md` (y se copia también a `agent.log`).
- Con `--attachment` se añade siempre al prompt `Read the attached context file: <ruta>`; `opencode` además lo recibe con `-f`. `allowed_tools` solo lo aplica `claude`; `effort` lo ignoran `claude` y `opencode` (avisando en `agent.log`).
- Se conserva el **fallback**, en `agent` y en las rutinas: si un candidato falla al arrancar (`is_startup_failure`: en menos de 60 s, salida distinta de 0 o 429, quota, model_not_found… en su parte de `agent.log`), se prueba el siguiente del nivel. Una excepción al lanzar (binario ausente, timeout) cuenta como salida 1 con su duración real, así que un timeout tras una ejecución larga no se reintenta. Con `--model` no hay reintentos.
- Los candidatos con `paid: true` se excluyen salvo `--allow-paid`. Las rutinas nunca usan candidatos de pago.

## Comportamiento de rutinas (portar de `reference/routines.py`)

1. Candado por rutina en `<logs_dir>/routines/<rutina>.lock`, creado con `open(…, 'wx')` y el PID dentro. Si existe y ese PID ya no vive (`process.kill(pid, 0)` da `ESRCH`), se borra y se reintenta una vez. Si está ocupado, se publica un informe `skipped`. Se borra al terminar, también en error.
2. Selección de candidatos (nivel o tool fijo + plugin de cupo). Si no queda ninguno, informe `skipped`.
3. `collect` opcional, ejecutado con shell en la raíz, `stdin` cerrado, `detached: true` y timeout que mata el grupo con `process.kill(-pid, 'SIGKILL')`. La salida va a `collect.txt`; si supera unos 60 KB, se pasa como fichero adjunto o por ruta.
4. Prompt = preamble + fichero de la rutina + tareas abiertas del proyecto (`open_tasks`) + datos recogidos + instrucción de modo (`write_instructions` en write).
5. La respuesta debe terminar en un bloque JSON `{status, summary, findings:[{severity, title, evidence, proposal}], notify?}`. El agente solo puede devolver `status` `ok` o `issues`; `error` y `skipped` los pone foreman. Se valida como hace `parse_report`.
6. Los hallazgos `high` y `medium` se convierten en tareas, deduplicadas contra las abiertas por (título, asignado). Cada finding guarda el id de su tarea, existente o nueva.
7. **Exactamente un informe por ejecución**, también en error y skipped: el error lleva el final de `agent.log`, `answer.md` y `collect.txt`. Los datos recogidos van en un `<details>` de hasta unos 50 KB. `notify` se queda como línea en el cuerpo y no envía nada.
8. Logs en `<logs_dir>/routines/<rutina>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md`, `collect.txt` y `status.json`.
9. `--dry-run` ejecuta el colector y el agente, pero el agente va **siempre en modo `read`** (con la instrucción de solo lectura, aunque la rutina sea `write`); lee tareas para simular la deduplicación, imprime el informe y las tareas previstas, y no escribe nada en el tracker.
10. `install` crea un `.service` y un `.timer` de usuario por rutina activa, con `OnCalendar` = `schedule`, y retira los de rutinas desactivadas o borradas. `uninstall` los quita todos. El nombre de las unidades lleva el prefijo `unit_prefix` (por defecto `foreman-`). `ExecStart` = `<process.execPath> <ruta absoluta de bin/foreman.js> --config <config> routines run <rutina>`, con `PATH` y `HOME` del entorno, como en el original.

## Agentes

`foreman agent` lanza siempre en modo `write`. Logs en `<logs_dir>/agents/<persona>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md` y `choice.json` (nivel, candidato elegido, si fue forzado, descartados con motivo, inicio, fin y código de salida; en `--dry-run`, `dry_run: true` y no se lanza nada).

## Personas

Formato de `reference/dani.md`: front matter con `name`, `size`, `skills` (rutas de ficheros relativas a la raíz que se añaden al prompt), `dir` y, opcionalmente, `allowed_tools`, seguido del cuerpo con las instrucciones. `build_prompt` usa `preamble` de la configuración en lugar del texto fijo `ROLE` del original: prompt = preamble + cuerpo + skills + `# Task`.

## Orden de trabajo

1. Núcleo: configuración, personas, runner `claude`, tracker `file`, comando `agent` y tests.
2. Rutinas: `run`, `list`, `install`, `uninstall` y tests, portados de `reference/test_routines.py`.
3. Runners `codex`, `agy` y `opencode`, plugins ejecutables (tracker `command` y cupo) y fallback, con los tests de `reference/test_agent.py`.
4. Tracker del trabajo: como plugin `command` en el workspace del trabajo. Si es un gestor común con API pública (Jira, Linear, GitHub Issues…), puede entrar como tracker integrado, configurable por URL y token desde variables de entorno.
5. README breve con un ejemplo de punta a punta usando el tracker `file`, y `package.json` listo para `npm publish` (sin publicar).

## Adopción en Devetty (después; no se hace aquí)

En el workspace de Devetty, con foreman instalado por npm (o este repo en `proyectos/foreman/`):
- `tools/tack_tracker.py`: plugin tracker ejecutable sobre `tools/tack.py` (lee la operación por stdin y responde JSON), equivalente a `report_to_tack()`, `add_task` y `add_report`.
- `tools/quota_usage.py`: plugin de cupo ejecutable sobre `tools/usage.py`, equivalente a `quota_status()`.
- `config/foreman.json`: fusión de `config/routines.json` y `config/agent_tiers.json`, con el preamble del CEO.
- Retirar `tools/agent.py` y `tools/routines.py`, actualizar `tools/blog_weekly.py` (hoy invoca `tools/agent.py` por CLI; pasará a `foreman agent`) y los docs, y reinstalar los timers.
