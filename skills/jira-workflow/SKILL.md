---
name: jira-workflow
description: Cómo se trabaja con las tareas de Jira a través de task-pilot - tarea principal con subtareas estimadas, horas solo en subtareas (salvo bugs sin subtareas, que llevan estimación y horas en la propia tarea), estados (Developing, En progreso, Listo, Ready for test, PQA Test), ramas con el nombre de la tarea principal, reglas de horario de los worklogs (sin solapes, 15 min entre registros, descanso de 14:00 a 15:00) y Jira en solo lectura salvo que el usuario pida migrar horas o cambiar algo. Usar siempre, antes de cualquier tool jira_*, que el usuario mencione una tarea o ticket de Jira (STORE-XXXX, RDSDB-XXXX...), diga "empezamos la tarea ...", "crea la tarea de la STORE-...", "importa de Jira", "ponle/registra/imputa X horas", "sube/migra las horas", "ponla lista / pásala a listo", "pasa la tarea a ready for test / pqa", "qué rama uso", o cuando se vaya a crear, retomar o cerrar en task-pilot una tarea que venga de Jira.
---

# Flujo de trabajo Jira + task-pilot

task-pilot es donde se trabaja; Jira es la fuente de información. Todo cambio pasa primero por task-pilot. Jira **solo se lee** (con `jira_issue` / `jira_search`) para sacar la información con la que crear las tareas en task-pilot.

## Regla de oro: Jira no se toca sin que el usuario lo pida

Nada de `jira_transition`, `jira_comment`, `jira_update`, `jira_worklog_add`, `jira_worklog_delete` ni `jira_sync_time` con `confirm: true` por iniciativa propia. Solo cuando el usuario lo pida explícitamente en el chat, y aun así confirmando antes la acción concreta (qué issue, qué estado, qué horas). Los estados descritos abajo son el flujo del equipo: sirven para saber qué toca y sugerirlo, no para aplicarlos solos.

## Estructura de las tareas

- **Tarea principal**: lleva la descripción completa de todo lo que hay que hacer. Si tiene subtareas, **nunca** se le registran horas.
- **Subtareas**: por norma la tarea principal se divide en subtareas. Son las que llevan la **estimación** y donde se **registran las horas**.
- **Excepción, bugs** (tipo *Error* / *Bug* en Jira): no tienen por qué tener subtareas. Si un bug no tiene subtareas, la tarea principal hace de todo: lleva la estimación, el plan y las horas se registran en ella.

En task-pilot se replica igual:

1. Leer la tarea principal con `jira_issue` (descripción, estimación) y **buscar sus subtareas siempre con `jira_search`** usando la JQL `parent = <KEY>` (p. ej. `parent = STORE-6482`). `jira_issue` **no muestra las subtareas**: que su salida no las liste no significa que no existan. Después, leer cada subtarea con `jira_issue` para sacar su estimación y descripción.
2. Crear la tarea principal en task-pilot con `task_create`: `externalRef` = key de Jira, `description` con la información completa, **`start: false`** (para que no acumule tiempo) y sin estimación propia (las estimaciones van en las subtareas).
3. Crear cada subtarea con `task_create`: `externalRef` = su key de Jira, `parentId` = key de la principal, `estimateMin` = la estimación de Jira (si en Jira no tiene, proponer una y que la confirme el usuario), y un plan de pasos. Si se usa `jira_import` para la subtarea, después hay que colgarla de la principal con `task_update` y `parentId`.
4. Si la búsqueda `parent = <KEY>` no devuelve nada, la tarea aún no tiene subtareas en Jira:
   - **Bug**: no hace falta dividirla. Se crea como tarea única con `task_create`: `externalRef` = key, `description` completa, `estimateMin` (la de Jira o una propuesta que confirme el usuario), plan de pasos y **`start: true`**, porque el tiempo va en ella.
   - **Cualquier otro tipo**: preguntar al usuario cómo dividirla antes de seguir; no inventar keys de Jira.

El tiempo se trackea siempre sobre la subtarea activa (`task_start` / `task_resume` de la subtarea, nunca de la principal). Si en algún momento la tarea principal queda como activa, cambiar a la subtarea correspondiente. La excepción es un bug sin subtareas: ahí el tiempo se trackea en la propia tarea.

## Estados

| Momento | Tarea principal | Subtarea |
|---|---|---|
| Se empieza a desarrollar | **Developing** | — |
| Se empieza una subtarea | — | **En progreso** |
| Se acaba una subtarea | — | se registran las horas dedicadas y pasa a **Listo** |
| Todas las subtareas en Listo | **Ready for test**: se crean los entornos y entornos de test necesarios para probar | — |
| Entornos listos | **PQA Test**: último paso nuestro; a partir de aquí lo revisan otras personas | — |

En task-pilot: la subtarea en curso queda `in_progress`; al acabarla, `task_checkpoint` y cerrarla. La principal se cierra cuando pasa a PQA Test.

Bug sin subtareas: no hay columna de subtarea. La tarea pasa de **Developing** a **Ready for test** cuando el desarrollo está acabado (registrando antes sus horas si el usuario lo pide), y después a **PQA Test**.

Cuando un paso del flujo implique cambiar el estado en Jira, recordárselo al usuario y ofrecerlo; solo hacer el `jira_transition` si dice que sí.

Para la fase Ready for test:
- Entornos de test de los frontends de store (ES/PT) → skill `create-test-env`.
- Entornos de deckhand de backend/API/CRM → skill `create-deckhand-entorno`.

## Ramas

La rama de trabajo en **cada** proyecto que se toque se llama igual que la **tarea principal**, nunca como una subtarea. Ejemplo: tarea principal `X` con subtareas `Y` y `C`; si se tocan `store-frontend-v2-es` y `store-backend`, en ambos la rama es `X`.

Las ramas y los commits los gestiona el usuario: no crear, cambiar ni pushear ramas por iniciativa propia. Si la rama actual de un repo no coincide con la tarea principal, avisar.

## Horas

- Se registran en las subtareas, nunca en una tarea principal que tenga subtareas. En un **bug sin subtareas** se registran en la propia tarea principal.
- Se migran de task-pilot a Jira **solo cuando el usuario lo pida**. `jira_sync_time` sin `confirm` (filtrando por `taskId` / fechas si hace falta) sirve para saber **cuántos minutos** faltan por subir de cada tarea y día; enseñar el plan de horarios (ver abajo) y, solo tras su visto bueno, subirlo.
- Antes de sincronizar, comprobar que el plan no incluye una tarea principal con subtareas; si la incluye, avisar y excluirla. Un bug sin subtareas sí puede entrar.
- `time_adjust` solo con cantidades que dé el usuario.

### Horario de los worklogs

**No usar `jira_sync_time` con `confirm: true`**: apila todos los registros desde las 09:00 y se solapan con lo que ya hay ese día. Los worklogs se suben uno a uno con `jira_worklog_add` (`key`, `date`, `start`, `minutes`), colocados así:

1. Para cada día, leer lo ya registrado y quedarse con la **hora de fin del último registro** (inicio + duración):
   - `jira_worklog_list` con `from` = `to` = ese día lista cada registro con su hora de inicio y fin (p. ej. `- 09:00–10:00 · STORE-6505 · 1h 00m`), ordenados por hora.
2. El nuevo registro empieza **15 min después** de ese fin. Si el día no tiene ningún registro, empieza a las **09:00**.
3. **De 14:00 a 15:00 es el descanso: no se registra nada ahí.**
   - Si el registro cruza las 14:00, se parte en dos: un tramo hasta las 14:00 y el resto **desde las 15:00 en punto** (sin los 15 min de separación, el descanso ya hace de separación).
   - Si el inicio calculado cae entre las 14:00 y las 15:00, se empieza a las 15:00.
4. Con varias subtareas el mismo día, se colocan una tras otra con la misma regla, recalculando el fin del último registro después de cada una.
5. Antes de subir, enseñar al usuario la lista de registros con día, subtarea, hora de inicio, hora de fin y duración, y subir solo tras su visto bueno.
6. Si no se puede sacar la hora de inicio de algún registro existente, no suponerla: preguntar al usuario a qué hora empezar.

Ejemplo: hay que registrar 3h y el día ya tiene 09:00–12:00 y 12:15–13:20. El último acaba a las 13:20, así que se empieza a las 13:35. Tramo 1: 13:35–14:00 (25 min). Quedan 2h 35m, que van de 15:00 a 17:35. Total: 3h.
