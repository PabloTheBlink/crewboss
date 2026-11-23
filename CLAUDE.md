# agent-routines

Orquestador agnóstico de agentes de IA por CLI: lanza **agentes** (personas en `.md`) y **rutinas programadas** (timers de systemd) que analizan o corrigen algo y publican un informe con hallazgos en un **gestor de tareas** enchufable.

Lo usarán dos sitios distintos, así que **nada del código puede asumir ninguno de ellos**:
- **Trabajo**: solo Claude Code (`claude`) y el gestor de tareas de la empresa.
- **Devetty** (proyecto personal): `codex`, `agy` y `opencode`, con el gestor «Tack» y comprobación de cupo propia. Lo adoptará después por configuración y plugins (ver «Adopción en Devetty»).

## Estado

Hay especificación y código de referencia, pero todavía no hay implementación. `reference/` contiene la versión original, acoplada a Devetty (`agent.py`, `routines.py`, sus tests, configs y docs). **Léela entera antes de empezar:** el comportamiento ya está resuelto y probado allí, y hay que portarlo, no reinventarlo. Cuando esté todo portado, borra `reference/`.

## Reglas

- Python ≥ 3.11 y solo librería estándar. Tests con `pytest` y mocks de `subprocess`; ningún test llama a un CLI real ni a una red.
- Prohibido en el código: Devetty, Tack, microapps, Gemini o cualquier nombre de empresa, producto o persona. Lo específico va en la configuración o en plugins de quien lo use.
- Nada de alias, capas de compatibilidad ni flags legacy del original: un único modelo limpio.
- Ejecuta las suites con tope de memoria: `bash -c 'ulimit -v 2000000; timeout 120 python3 -m pytest -q'`.
- Código y mensajes de la CLI en inglés. Este documento está en español.

## Interfaz

Paquete `agent_routines/` y ejecutable `python3 -m agent_routines` (opcionalmente un wrapper `bin/agent-routines`).

```
agent-routines [--config PATH] agent <persona> "<task>" [--size small|medium|large]
               [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
agent-routines [--config PATH] routines list
agent-routines [--config PATH] routines run <name> [--dry-run]
agent-routines [--config PATH] routines install | uninstall
```

La configuración se busca en `--config`, después en `$AGENT_ROUTINES_CONFIG` y por último en `./agent-routines.json`. Las rutas relativas se resuelven contra la carpeta del fichero de configuración, que es la **raíz** del workspace usuario.

## Configuración (`agent-routines.json`)

```json
{
  "personas_dir": "agents",
  "logs_dir": "logs/agent-routines",
  "preamble": "Texto opcional que se antepone a todo prompt (reglas del workspace).",
  "write_instructions": "Texto opcional que se añade a las rutinas en modo write.",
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

- `tracker.type`: `file` (integrado) o `python` (`{"type": "python", "path": "tools/my_tracker.py", "options": {...}}`).
- `quota`: `null`, o bien `{"path": "tools/my_quota.py"}`.
- Una rutina indica `size` (elige de `tiers`) **o** `tool` + `model` (+ `effort`), igual que en el original.
- `project` y `assignee` son cadenas opacas: solo las interpreta el tracker.
- Valida la configuración al cargarla, con errores claros (ver `load_config` y `load_tiers` en la referencia).

## Plugins (contratos)

**Tracker.** Un módulo Python que expone `make_tracker(options: dict, root: Path)` y devuelve un objeto con:

```python
open_tasks(project: str) -> list[dict]        # cada dict: {"id": str, "title": str, "assignee": str}
create_task(project: str, title: str, notes: str, priority: str, assignee: str) -> str   # devuelve el id
publish_report(project: str, source: str, title: str, status: str, summary: str,
               body: str, findings: list[dict]) -> None
```

`priority` vale `"high"` o `"medium"`. Los errores del tracker se lanzan como `TrackerError`, que define el paquete.

El tracker `file` integrado guarda las tareas en `<dir>/tasks.json` (los ids son uuid cortos) y cada informe en `<dir>/<source>/<fecha>.md` y `.json`. Sirve para probar y para quien no tenga API.

**Quota (opcional).** Un módulo que expone `check(candidate: dict) -> str | None`. Si devuelve un texto, es el motivo para saltar ese candidato. Sin plugin, nunca se salta ninguno.

## Runners

Un runner por CLI: construye el comando según el modo `read` o `write`, y el lanzador recoge `answer.md` y `agent.log` igual que `launch()` en la referencia (siempre `stdin=DEVNULL`).

| Tool | read | write |
|---|---|---|
| `claude` | `claude -p <prompt> --model M --output-format text --permission-mode plan` | igual, con `--permission-mode acceptEdits`; si la rutina o la persona definen `allowed_tools`, se añade `--allowedTools` |
| `codex`, `agy`, `opencode` | copiar exactamente `build_command()` de `reference/agent.py` | ídem |

- En `claude`, `effort` no aplica: si llega, se ignora y se avisa en el log. La respuesta es stdout, que va a `answer.md`.
- Se conserva el **fallback**: si un candidato falla al arrancar (`is_startup_failure`: salida rápida con 429, quota, model_not_found…), se prueba el siguiente del nivel.
- Los candidatos con `paid: true` se excluyen salvo `--allow-paid`. Las rutinas nunca usan candidatos de pago.

## Comportamiento de rutinas (portar de `reference/routines.py`)

1. Candado `flock` por rutina. Si está ocupado, se publica un informe `skipped`.
2. Selección de candidatos (nivel o tool fijo + plugin de cupo). Si no queda ninguno, informe `skipped`.
3. `collect` opcional, ejecutado en la raíz con timeout que mata el grupo de procesos. La salida va a `collect.txt`; si supera unos 60 KB, se pasa como fichero adjunto o por ruta.
4. Prompt = preamble + fichero de la rutina + tareas abiertas del proyecto (`tracker.open_tasks`) + datos recogidos + instrucción de modo (`write_instructions` en write).
5. La respuesta debe terminar en un bloque JSON `{status, summary, findings:[{severity, title, evidence, proposal}], notify?}`, con `status` en `ok|issues|error|skipped`. Se valida como hace `parse_report`.
6. Los hallazgos `high` y `medium` se convierten en tareas, deduplicadas contra las abiertas por (título, asignado). Cada finding guarda el id de su tarea, existente o nueva.
7. **Exactamente un informe por ejecución**, también en error y skipped: el error lleva el final de `agent.log`, `answer.md` y `collect.txt`. Los datos recogidos van en un `<details>` de hasta unos 50 KB. `notify` se queda como línea en el cuerpo y no envía nada.
8. Logs en `<logs_dir>/<rutina>/<YYYYmmdd-HHMM>[-n]/`: `prompt.txt`, `agent.log`, `answer.md`, `collect.txt` y `status.json`.
9. `--dry-run` lee tareas para simular la deduplicación, imprime el informe y las tareas previstas, y no escribe nada.
10. `install` crea un `.service` y un `.timer` de usuario por rutina activa, con `OnCalendar` = `schedule`, y retira los de rutinas desactivadas o borradas. `uninstall` los quita todos. El nombre de las unidades lleva un prefijo configurable (`unit_prefix`, por defecto `agent-routines-`).

## Personas

Formato de `reference/dani.md`: front matter con `name`, `size`, `skills` (rutas de ficheros que se añaden al prompt), `dir` y, opcionalmente, `allowed_tools`, seguido del cuerpo con las instrucciones. `build_prompt` usa `preamble` de la configuración en lugar del texto fijo del original.

## Orden de trabajo

1. Núcleo: configuración, personas, runner `claude`, tracker `file`, comando `agent` y tests.
2. Rutinas: `run`, `list`, `install`, `uninstall` y tests, portados de `reference/test_routines.py`.
3. Runners `codex`, `agy` y `opencode`, plugin de cupo y fallback, con los tests de `reference/test_agent.py`.
4. Tracker del trabajo: como plugin `python` en el workspace del trabajo. Si es un gestor común con API pública (Jira, Linear, GitHub Issues…), puede entrar como tracker integrado, configurable por URL y token desde variables de entorno.
5. README breve con un ejemplo de punta a punta usando el tracker `file`.

## Adopción en Devetty (después; no se hace aquí)

En el workspace de Devetty, con este repo en `proyectos/agent-routines/`:
- `tools/tack_tracker.py`: plugin tracker sobre `tools/tack.py`, equivalente a `report_to_tack()`, `add_task` y `add_report`.
- `tools/quota_usage.py`: plugin de cupo sobre `tools/usage.py`, equivalente a `quota_status()`.
- `config/agent-routines.json`: fusión de `config/routines.json` y `config/agent_tiers.json`, con el preamble del CEO.
- Retirar `tools/agent.py` y `tools/routines.py`, actualizar `tools/blog_weekly.py` (hoy invoca `tools/agent.py` por CLI) y los docs, y reinstalar los timers.
