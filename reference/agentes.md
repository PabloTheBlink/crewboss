# Agentes: el equipo y cómo delegarles trabajo

El orquestador (la sesión de Claude Code con Pablo) decide **qué** se hace y revisa el resultado. Los agentes ejecutan. `tools/agent.py` resuelve **cómo** se lanza cada encargo: qué personalidad, qué modelo, con qué reglas y dónde queda el rastro. No hay nada autónomo: cada encargo lo lanza el orquestador y nada sale a producción sin el «sí» de Pablo.

## El equipo

| Personalidad | Cuenta | Para qué | Skills que carga siempre | Tamaño por defecto |
|---|---|---|---|---|
| [Gala](../agents/gala.md) | `gala@devetty.es` (dev.to `galadev`, Gumroad) | Growth, SEO y contenido: diagnósticos SEO, posts de dev.to (inglés) y de los blogs de las webs (idioma de cada web) | [seo-webs](../agents/skills/seo-webs/SKILL.md), [devto-posts](../agents/skills/devto-posts/SKILL.md), [no-slop](../agents/skills/no-slop/SKILL.md), [programmatic-seo](../agents/skills/programmatic-seo/SKILL.md), [seo-audit](../agents/skills/seo-audit/SKILL.md), [ai-seo](../agents/skills/ai-seo/SKILL.md) | medium |
| [Dora](../agents/dora.md) | `dora@devetty.es` | Diseño y experiencia de las webs públicas (manifiestos, bloques, móvil, anuncios) | [diseno-webs](../agents/skills/diseno-webs/SKILL.md) | medium |
| [Dani](../agents/dani.md) | `dani@devetty.es` | Código en cualquier repo (productos y `tools/`) | [lanzar-agentes](../agents/skills/lanzar-agentes/SKILL.md) | medium |

Las cuentas son los usuarios que ya existen en microapps desde el 30-oct. El resto del equipo antiguo (`/home/pablo/old/agents_old/team/`, solo lectura) no se recupera hasta que haya trabajo real para él.

**Personalidad ≠ skill.** La personalidad es quién es y cómo trabaja (cabecera y cuerpo de `agents/<nombre>.md`). La skill es el conocimiento de un tipo de trabajo, con sus datos y su registro de aprendizaje (`agents/skills/<skill>/SKILL.md`). Si cambia el tipo de trabajo, se añade una skill, no otra personalidad.

## Lanzar un encargo

```bash
python3 tools/agent.py <persona> "<tarea>" [--size small|medium|large] [--model <tool>:<modelo>[@esfuerzo]] [--dir <ruta>] [--attachment <fichero>] [--allow-paid] [--dry-run]
```

Ejemplos:

```bash
# Post de dev.to con Gala (nivel medium, el más barato con cupo)
python3 tools/agent.py gala "$(cat $S/post2.txt)"

# Cambio pequeño de código: nivel small
python3 tools/agent.py dani --size small --dir proyectos/devetty-microapps "$(cat $S/p230.txt)"

# Trabajo de varios ficheros con un modelo concreto
python3 tools/agent.py dani --model codex:gpt-6-sol@high --dir proyectos/scrapper "$(cat $S/p231.txt)"

# Ver qué modelo elegiría y el prompt montado, sin lanzar
python3 tools/agent.py dora "revisar la portada de subastas" --dry-run
```

- El encargo se escribe en un fichero del scratchpad y se pasa con `"$(cat …)"`, para que quede trazable y se pueda relanzar igual.
- Se lanza en segundo plano (`run_in_background`) y el orquestador sigue atendiendo a Pablo; nunca con esperas en primer plano.
- `--dir` es relativo a la raíz del workspace; por defecto, el `dir` de la personalidad.

## Cómo elige el modelo

`config/agent_tiers.json` tiene tres niveles (`small`, `medium`, `large`). Cada uno es una lista de candidatos **de más barato a más caro**: `{"tool", "model", "effort"?, "paid"}`.

1. Nivel: `--size` o, si no, el de la personalidad. Nunca va en la personalidad un modelo concreto.
2. Recorre la lista en orden y descarta los de pago (salvo `--allow-paid`) y los que tienen alguna ventana de cupo por encima del 90 % (`tools/usage.py`; opencode no tiene cupo local).
3. Lanza el primero que queda.
4. Si ese falla **en su primer minuto** (salida distinta de 0, o `429`, `model_not_found`, `Free usage limit` o `quota` en `agent.log`), pasa al siguiente del **mismo** nivel. Nunca sube de nivel por su cuenta. Lo que diga la respuesta del agente no cuenta para esto.
5. Si no queda ninguno, sale con código 1 y explica por qué descartó cada uno.

Con `--model` se fuerza un candidato: el cupo solo se avisa y no hay reintentos.

**Cambiar los modelos:** edita `config/agent_tiers.json` (se valida al cargar). Usa solo modelos ya probados con cada CLI; la tabla de incidencias de [lanzar-agentes](../agents/skills/lanzar-agentes/SKILL.md) dice cuáles fallan.

## Qué recibe el agente

`ROLE` (es el agente que ejecuta, no el orquestador; no llama a `tools/tack.py` ni a la API de Tack) + el cuerpo de su personalidad + cada skill de su cabecera + `# Task` con el encargo. Lo que la personalidad ya dice (no commit, nada contra producción, listar tests…) no hace falta repetirlo en cada encargo; lo específico de la tarea sí.

## Rastro de cada ejecución

`logs/agents/<persona>/<fecha-hora>/`:
- `prompt.txt`: el prompt completo.
- `agent.log`: salida de la herramienta.
- `answer.md`: la respuesta final del agente.
- `choice.json`: nivel, candidato elegido, si fue forzado, candidatos descartados con su motivo, inicio, fin y código de salida.

## Después del encargo (siempre)

El resumen del agente no prueba nada. El orquestador:
1. Lee `answer.md` y el diff (`git status`, `git diff`), y comprueba que no tocó nada fuera de lo pedido.
2. Pasa los tests él mismo (en microapps, la suite completa en `dvty_core_test`).
3. Contrasta cada afirmación con los hechos en el contenido (los agentes adornan).
4. Verifica como visitante lo que llegue a producción.
5. Registra el avance en Tack (`python3 tools/tack.py comment add --task <id> --author Claude --text "…"`).

## Añadir una personalidad o una skill

Personalidad: `agents/<nombre>.md` con esta cabecera y su forma de trabajar en el cuerpo.

```markdown
---
name: <nombre>
size: small|medium|large
skills:
  - agents/skills/<skill>/SKILL.md
dir: .
---
# <Nombre>: <papel>
...
```

`name` en minúsculas y sin espacios; las skills deben existir. Un fichero de `agents/` sin cabecera (como `ceo.md`) no se puede lanzar. Comprueba con `--dry-run`.

Skill: `agents/skills/<skill>/SKILL.md` con `name` y `description` en la cabecera, las reglas con su evidencia y fecha, y un registro de aprendizaje que se actualiza con cada trabajo.

## Rutinas programadas

`tools/routines.py` usa el mismo lanzador en modo solo lectura. Una rutina puede fijar `tool` y `model`, o solo `size` para que se elija como arriba. Ver [rutinas.md](rutinas.md).
