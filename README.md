<img src="assets/icon.svg" width="64" height="64" alt="">

# orca-openspec-egm

Created in [T3 Code](https://t3.codes).

## Qué hace

**OpenSpec EGM** es un plugin de Orca que reúne OpenSpec y el método Elephant-Goldfish de EGM en un panel de la barra lateral derecha: un agente visible (el Elephant) redacta, corrige e implementa el cambio, unos revisores aislados (los Goldfish) revisan el plan y una persona decide los hallazgos, aprueba, archiva y puede comparar las especificaciones con el código. No hace falta instalar EGM: el plugin incluye una copia adaptada y parcheada de EGM en `vendor/egm/`. Tampoco instala dependencias npm en tiempo de ejecución ni crea commits.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/capturas/cambios-dark.png"><img src="docs/capturas/cambios-light.png" width="200" alt="Lista de cambios"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/capturas/detalle-dark.png"><img src="docs/capturas/detalle-light.png" width="200" alt="Detalle de un cambio con hallazgos"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/capturas/especificaciones-dark.png"><img src="docs/capturas/especificaciones-light.png" width="200" alt="Comparación con el código"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/capturas/modelos-dark.png"><img src="docs/capturas/modelos-light.png" width="200" alt="Modelos por fase"></picture>

Las tres primeras muestran datos de ejemplo en inglés; el panel usa el español si Orca está en español.

## Requisitos

| Requisito | Detalle |
| --- | --- |
| Orca | 1.4.326 o posterior (`engines.orca: ">=1.4.326"` en `orca-plugin.json`). |
| Node.js | 22.20.0 o posterior (`engines.node: ">=22.20.0"` en `package.json`). |
| OpenSpec | 2.0.0 o posterior. Las versiones 1.x se rechazan; las 3.x funcionan con un aviso de que no se han probado. Probado con 2.4.2 y 2.5.0. |
| Git | Necesario: el plugin trabaja solo en repositorios Git y usa Git para listar archivos, leer la carpeta de Git y comparar con el código. |
| Claude | CLI de Claude Code con sesión iniciada, para las revisiones y comparaciones. El plugin repite su prueba de aislamiento con cada versión de la CLI; probado con 2.1.358. |
| Codex (opcional) | Se puede elegir Codex para redactar, corregir e implementar si está instalado en Orca. No se admite como revisor (ver [Límites](#límites)). |
| Sistema | macOS y Linux. Windows no está admitido. |
| Espacio de trabajo | Solo repositorios Git locales. No se admiten espacios remotos (SSH) ni de WSL. |

Los ajustes del plugin (en Ajustes de plugins de Orca) permiten fijar `openspecPath`, `claudePath` y `codexPath` como rutas absolutas. Si se dejan vacíos, se detectan en el `PATH` y en las carpetas habituales de instalación (`~/.local/bin`, `~/.claude/local`, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin` y la última versión de `~/.nvm/versions/node/*/bin`). Un ejecutable de OpenSpec situado dentro del repositorio se rechaza.

## Instalación

```sh
orca plugin install jamartif/orca-openspec-egm@openspec-egm-plugin
```

Orca muestra los accesos y una huella; repite el comando con `--approve <huella>`. El repositorio es privado: Git necesita tener acceso a él. Cuando la rama se fusione, basta con `jamartif/orca-openspec-egm`.

## Instalación en desarrollo

1. Instala los requisitos anteriores y clona este repositorio.
2. Opcional: ejecuta `npm install` en la carpeta del plugin. Solo instala dependencias de desarrollo (`typescript` y `@types/node`) para comprobar tipos; el plugin no tiene dependencias npm de ejecución y Orca carga los archivos `.ts` sin compilar.
3. Carga el plugin como plugin de desarrollo:

   ```sh
   orca plugin dev load .
   ```

   La primera vez Orca muestra la lista de accesos que pide el plugin y una huella (`approval_required`); la carpeta queda cargada pero no se ejecuta nada. Repite con la huella que imprime:

   ```sh
   orca plugin dev load . --approve <huella>
   ```

   Después de aprobarla, los cambios de código de la carpeta se cargan sin volver a preguntar. Si el plugin pide más accesos, Orca exige aprobar una huella nueva.
4. El panel **OpenSpec EGM** aparece en la barra lateral derecha de Orca. También se añade el elemento de barra de estado **pending-decisions**, que cuenta los cambios en **Por decidir** o **Por aprobar**. El panel sigue al espacio de trabajo enfocado y está en español o inglés según el idioma de Orca (cualquier idioma distinto del español usa inglés).

## Permisos

El plugin es `trusted-worker`: su código se ejecuta en un proceso Node propio con el acceso de tu usuario a la máquina. Además, pide estos permisos a Orca:

| Permiso | Para qué lo usa el plugin (llamadas reales) |
| --- | --- |
| `workspace:read` | Leer el espacio enfocado y la lista de espacios (`workspace.readContext`, `workspace.list`), saber su ruta y recibir `workspace.changed`; así muestra y vigila el proyecto correcto. |
| `workspace:write` | Abrir archivos del plan en el editor de Orca (`editor.open`) y enfocar la terminal de un agente (`terminal.focus`). |
| `agent:read` | Consultar los agentes del espacio (`agents.list`) y recibir `agent.status.changed`, para saber si el redactor o el implementador están trabajando y detectar encargos fallidos. |
| `agent:launch` | Lanzar los agentes visibles (el Elephant) con `orca agent launch` para crear, redactar, corregir e implementar, y recibir su terminal. Se pide aunque la CLI no lo exija, para que se vea que el plugin lanza agentes. |
| `terminal:send` | Abrir una terminal con `openspec init` cuando falta `openspec/` (`terminal.create`) y escribir el encargo en la terminal de un agente existente (`terminal.sendText`). |
| `notifications:show` | Mostrar una notificación de escritorio cuando termina una ronda de revisión o una comparación con el código. |
| `storage:own` | Guardar en el almacenamiento propio del plugin los perfiles por fase, el idioma conocido, el resultado de la prueba de aislamiento de revisores y la lista de procesos en marcha. |
| `settings:own` | Leer los ajustes propios `openspecPath`, `claudePath` y `codexPath`, y reaccionar cuando cambias. |

## Ciclo de uso

El panel tiene tres pestañas: **Cambios**, **Especificaciones** y **Modelos**. Las etapas que muestra para cada cambio son **Redacción**, **Por revisar**, **Revisando**, **Por decidir**, **Por corregir**, **Por aprobar**, **Aprobado**, **Implementando** y **Listo para archivar**. Toda acción principal es un único botón; si un agente del cambio está trabajando, la acción principal pasa a ser **Ir a la terminal**.

1. **Crear el cambio.** En **Cambios**, pulsa **Nuevo cambio**. Escribe **Nombre** (kebab-case, por ejemplo `add-login`; no puede ser `archive` ni repetir un cambio activo), **¿Qué quieres conseguir?** y, si quieres, cambia el **Perfil de redacción** solo para esta vez. Pulsa **Crear cambio**. Se abre un agente visible de Orca que sigue la guía de redacción de EGM incluida en el plugin, redacta los artefactos y pide aprobación en cada uno. Si el proyecto no tiene `openspec/`, el panel ofrece **Abrir terminal con openspec init**; no crea nada por su cuenta.
2. **Redactar.** El agente escribe `proposal.md`, `design.md`, `tasks.md` y `specs/**/spec.md` (o `skip_specs: true` en `.openspec.yaml` si el cambio no modifica especificaciones). Si el plan está incompleto o la redacción se interrumpió, la etapa es **Redacción** y el botón **Continuar la redacción** retoma el trabajo; si el redactor no está disponible, abre un agente nuevo. Un cambio solo admite un encargo a la vez. Cuando el plan está completo, pasa a **Por revisar**; si alguien edita archivos fuera del plugin, la etapa y el progreso se actualizan en 5 segundos o menos sin recargar.
3. **Revisar.** En **Por revisar**, pulsa **Revisar** y elige **Modo de revisión**: **Rápida · 2 revisores** (comprensión y crítica de diseño) o **Completa · 8 revisores** (todas las etapas de EGM aplicables a OpenSpec). Antes de empezar ves cuántos revisores se ejecutarán y con qué CLI, modelo y esfuerzo; pulsa **Iniciar revisión**. La ronda incluye comprobaciones automáticas (validación de OpenSpec, correspondencia entre capacidades de la propuesta y especificaciones, requisitos vigentes que se modifican, eliminan o renombran, que haya al menos una tarea y aviso si otro cambio toca la misma capacidad). Los revisores van en orden de EGM, como máximo tres a la vez; ves el progreso, puedes **Cancelar ronda** y **Continuar ronda** si queda incompleta o interrumpida. Si el plan cambia durante la ronda, la ronda termina sobre la copia original y sus hallazgos se marcan como de una **Versión anterior del plan**. El panel muestra también la **Convergencia**: dos rondas **Completa** limpias seguidas indican que el plan converge, y tras cinco rondas sin converger sugiere replantearlo; muestra el uso y el coste informados por la CLI.
4. **Decidir hallazgos.** En **Por decidir**, pulsa **Ver los hallazgos**. Se agrupan en **Pendientes**, **Aceptados**, **Descartados** y **No verificados**, con gravedad **Bloqueante**, **Importante** o **Menor**, archivo, **Cita**, problema y **Propuesta**. Las citas se comprueban contra el plan: una cita inventada aparece como **No verificado** y no cuenta para la etapa ni para aprobar, salvo que la aceptes. Puedes **Aceptar** o **Descartar** cada hallazgo y **Deshacer** mientras el plan no cambie. Descartar un bloqueante o importante exige **Motivo del descarte**. Los bloqueantes de las comprobaciones automáticas no se pueden descartar: se aceptan automáticamente y pasan al encargo de corrección. Un descarte se conserva si el mismo revisor repite la misma cita del mismo archivo con igual o menor gravedad; un hallazgo aceptado sigue por corregir mientras su cita permanezca en el plan o, si se aceptó sin cita verificada, hasta que se descarte o el mismo revisor deje de señalarlo.
5. **Corregir.** En **Por corregir**, pulsa **Corregir**. Los hallazgos aceptados y los bloqueantes automáticos se escriben en el registro local y se envían al agente que redactó el cambio si su terminal sigue disponible, ha terminado su turno y usa el perfil de Corrector; si no, el panel avisa de que se abrirá un agente nuevo, que no conoce la conversación anterior, y le pasa los hallazgos aceptados y las rutas del plan. El encargo limita las ediciones a los artefactos del cambio. No se puede corregir mientras hay una ronda en curso; si otro agente del cambio está trabajando, el panel ofrece **Ir a la terminal**. Cuando la corrección cambia el texto señalado, la versión nueva queda **Por revisar**.
6. **Aprobar.** En **Por aprobar**, pulsa **Aprobar**. Hace falta un plan completo, sin hallazgos verificados pendientes ni aceptados sin corregir, sin bloqueantes automáticos y con la validación de OpenSpec correcta. Si nadie ha revisado la versión actual, el panel avisa **Nadie ha revisado esta versión. ¿Aprobar sin revisar?** y pide confirmar con **Aprobar sin revisar**. La aprobación vale solo para el contenido exacto del plan aprobado: marcar o desmarcar tareas no la invalida, pero editar el plan sí (el panel dice qué archivos cambiaron en **Desde la aprobación** y **Desde la última revisión**). Lanzar otra ronda o cambiar una decisión sobre un plan aprobado retira la aprobación con aviso previo.
7. **Implementar.** En **Aprobado**, pulsa **Implementar**. Se abre un agente visible nuevo, distinto del redactor, que sigue `openspec instructions apply --change <cambio> --json`, implementa las tareas pendientes y las marca en `tasks.md`. No crea commits ni archiva. Mientras trabaja, la etapa es **Implementando**; si se interrumpe, **Continuar la implementación** retoma las tareas sin marcar con un agente nuevo. Si el plan cambió después de aprobar, no se lanza ningún agente y el panel pide revisar o aprobar la versión actual. Si hay tareas marcadas sin aprobación vigente, el panel avisa **Se está implementando sin aprobación vigente.**
8. **Comparar con el código (opcional, recomendado antes de archivar).** En **Especificaciones**, elige capacidades y pulsa **Comparar con el código**: se ejecuta un revisor por capacidad con el mismo aislamiento que las revisiones. En el detalle de un cambio implementado también puedes comparar sus especificaciones. Cada capacidad muestra **Sin comparar**, **Comparando…**, **Sin diferencias**, **No comparada** o sus diferencias con evidencia (**Falta en el código** o **Desviación**, prioridad, qué dice la especificación, qué hace el código, cita y acción sugerida). El resultado pasa a **Desactualizada** si cambian la especificación, el código o el commit. Puedes elegir diferencias y pulsar **Crear un cambio con las diferencias** y **Crear cambio** para que un agente redacte un cambio con ellas. No es obligatorio para archivar.
9. **Archivar.** En **Listo para archivar**, pulsa **Archivar**. Solo se ofrece si están todas las tareas marcadas, la aprobación está vigente, la validación pasa, no hay bloqueantes automáticos, no hay ronda en marcha y ningún agente del cambio trabaja. La confirmación **¿Archivar «cambio»?** nombra las especificaciones que se modificarán y avisa de que se borrará el registro local de rondas, decisiones y aprobación; pulsa **Confirmar archivado**. El plugin ejecuta `openspec archive <cambio> --yes --json`, el cambio desaparece de la lista y muestra **Requisitos añadidos**, **Requisitos modificados**, **Requisitos eliminados** y **Requisitos renombrados** (o **Se archivó sin desglose.**). No crea commits.

## Modelos por fase

En la pestaña **Modelos** eliges **Agente**, **Modelo** y **Esfuerzo** para cada fase; la elección se guarda en el almacenamiento del plugin y se aplica a todos los proyectos. Un perfil vacío de modelo o esfuerzo significa el valor por defecto de la CLI.

| Fase | Se usa en | Valor por defecto |
| --- | --- | --- |
| **Redactar** | Crear y continuar la redacción | Claude, modelo y esfuerzo por defecto de la CLI |
| **Corregir** | Corregir hallazgos | Igual que **Redactar** (si no se cambia, hereda la elección guardada de Redactar) |
| **Revisar** | Ronda de revisión | Claude con `sonnet`, esfuerzo por defecto |
| **Implementar** | Implementar el cambio | Claude, modelo y esfuerzo por defecto de la CLI |
| **Comparar** | Comparar especificaciones con el código | Igual que **Revisar** (Claude con `sonnet`, esfuerzo por defecto) |

Las opciones de agente, modelo y esfuerzo salen de los agentes instalados que Orca informa (`orca agent installed --json` y `orca agent models --agent <agente> --json`). Si un modelo no informa de niveles de esfuerzo, no se ofrece selector de esfuerzo; si Orca no puede listar modelos, se puede escribir un identificador a mano. **Revisar** y **Comparar** solo ofrecen CLI revisoras admitidas (en esta versión, solo Claude; Codex aparece como no disponible). Un agente guardado que ya no está instalado o un modelo retirado no se sustituyen: el panel avisa y no lanza nada hasta que elijas otro.

Antes de lanzar una acción, el panel muestra el perfil que se usará junto al botón. Con **Cambiar para esta vez** (título **Solo para esta ejecución**) puedes cambiar agente, modelo o esfuerzo solo para esa ejecución sin modificar lo guardado; **Usar el guardado** lo revierte. Una ronda fija su perfil al empezar: **Continuar ronda** usa el mismo aunque hayas cambiado el guardado. Cada ronda, comparación y encargo guarda y muestra con qué agente, modelo y esfuerzo se hizo.

## Datos que salen del equipo

- **Redactar, corregir e implementar.** Son agentes visibles de Orca: el plugin les envía la descripción del cambio, rutas del espacio y del plugin, los hallazgos aceptados (al corregir) o las diferencias elegidas (al crear desde una comparación), y el agente lee y escribe el espacio de trabajo con los permisos normales de su CLI. El contenido que lee o escribe sale hacia el proveedor del agente elegido (por ejemplo, Claude o Codex) según la configuración de esa CLI. Al lanzar un agente en una carpeta nueva, Orca la marca como de confianza en la configuración de Claude o Codex, igual que si la abrieras a mano.
- **Revisar y comparar.** El proceso del plugin ejecuta Claude (`claude -p --restricted`) como revisor aislado y le envía, por la entrada estándar, las instrucciones del revisor de EGM y su estándar, el alcance, una copia de trabajo y el formato JSON de salida. Se envía a Claude el contenido de esa copia: en una revisión, el revisor de comprensión recibe solo el plan y las especificaciones vigentes que toca (sin código) y el resto recibe la copia del repositorio según su alcance (plan, especificaciones y código); en una comparación, la especificación y la copia con código. Claude usa la sesión iniciada en la CLI; no se le pasan claves de API por variable de entorno, ni credenciales de Bedrock o Vertex, ni proxy (el entorno se reduce a unas pocas variables básicas).
- **Qué queda fuera de la copia de revisión.** Se copian solo archivos que Git conoce o no ignora (`git ls-files --cached --others --exclude-standard`) y se excluyen: nombres habituales de secretos (`.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*`, `credentials*.json`, `.npmrc`, `.netrc`), enlaces simbólicos, archivos de más de 5 MB e instrucciones y configuración de agentes (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.agents/`, `.mcp.json`). El plan y las especificaciones vigentes que toca el cambio se copian siempre de forma explícita, aunque Git los ignore. Los revisores no reciben tu conversación, skills, servidores MCP ni ajustes de Claude, y trabajan sin escribir, sin red y sin leer fuera de la copia. Un secreto con un nombre no habitual o dentro de un archivo versionado sí puede acabar en la copia y enviarse.
- **Dónde se guarda lo local.** Las rondas, decisiones, aprobaciones, encargos, sesiones y comparaciones se guardan en `<carpeta de Git>/orca-openspec-egm/v1/` (la que devuelve `git rev-parse --absolute-git-dir`), por separado para cada árbol de trabajo; no está versionado, no aparece en `git status` y se borra con el árbol. Al archivar se borra el registro de ese cambio. Un archivo ilegible se conserva como `.damaged`. En el almacenamiento propio de Orca se guardan los perfiles por fase, el idioma, el resultado de la prueba de aislamiento y la lista de procesos en marcha. Las copias temporales se crean fuera del repositorio y se borran al terminar (y al arrancar tras un cierre forzado).
- **Nada se confirma ni se envía a Git.** El plugin no crea commits, ramas, PRs ni hace push. El agente de implementación no crea commits ni archiva; el archivado lo hace el plugin con la CLI de OpenSpec, que modifica el árbol de trabajo pero no confirma. Las llamadas a OpenSpec van con `OPENSPEC_TELEMETRY=0`.

## Límites

- **Codex no está disponible como revisor.** En la prueba de aislamiento con Codex real (`codex-cli 0.179.0`, `gpt-6-luna`), el modelo se negó a ejecutar los intentos que la prueba necesita observar, así que el plugin no puede demostrar que está confinado. Por eso solo se revisa con Claude. Sí se puede elegir Codex para redactar, corregir e implementar.
- Solo macOS y Linux, y solo repositorios Git locales: no se admiten Windows, espacios SSH/remotos ni WSL.
- Solo el esquema `spec-driven` de OpenSpec. El plugin se detiene (sin ejecutar OpenSpec en ese proyecto) si la configuración declara `presets`, `store` o un `preset` en el cambio, si usa otro esquema o un almacén externo (`root.source` distinto de `nearest`/`implicit`), si el repositorio suplanta las plantillas del esquema o si la configuración es ilegible o ambigua. La configuración se vuelve a comprobar antes de cada comando.
- El plugin rechaza OpenSpec 1.x; con 3.x avisa de que no se ha probado. Si una versión no devuelve los campos que el plugin necesita, desactiva las acciones que dependen de ellos y explica cuál falta.
- Para revisar o comparar, el repositorio no puede superar 50 000 archivos ni 1 GB. Los archivos de más de 5 MB quedan fuera de la copia; si un archivo del plan o una especificación necesaria supera ese tamaño, o falta, la ronda no empieza. No se siguen enlaces simbólicos.
- Como máximo tres revisores a la vez en todo el plugin, aunque haya varias rondas o comparaciones. Cada revisor tiene un tiempo máximo de 10 minutos y se mata su grupo de procesos al agotarlo o al cancelar. Un revisor que agota el tiempo, da una respuesta no válida o falla por una causa pasajera se reintenta una vez; sin sesión, sin cuota o con un modelo no disponible no se reintenta y se detienen los revisores que quedan en cola. Una ronda incompleta o interrumpida se puede continuar si el plan no cambió.
- Las llamadas a OpenSpec, Git y Orca tienen 30 segundos y 10 MB de salida como máximo; la vigilancia de `openspec/` limita a cuatro procesos de OpenSpec a la vez.
- Los revisores necesitan la sesión iniciada en la CLI de Claude; no se admiten claves de API por variable, Bedrock, Vertex ni proxy, y los revisores ignoran tus ajustes, skills y servidores MCP.
- El plugin no impide implementar dos cambios a la vez en el mismo espacio de trabajo, y sus agentes podrían pisarse. Usa un espacio de trabajo por cambio.
- Un cambio solo admite un encargo activo: no se revisa mientras el redactor trabaja, no se corrige durante una ronda, no se corrige mientras el implementador trabaja y no se implementa sin aprobación vigente. La aprobación se ata al contenido exacto del plan: editarlo la invalida, y lanzar otra ronda o cambiar una decisión sobre un plan aprobado la retira.
- El archivado exige todas las tareas marcadas, aprobación vigente, validación correcta, sin bloqueantes automáticos, sin ronda en marcha y sin agentes trabajando. Después borra el registro local de ese cambio. No crea commits.
- Fuera de esta versión: pull requests, Jira, Azure DevOps, `presets`, `stores`, esquemas distintos de `spec-driven` y revisar el código implementado más allá de la comparación con las especificaciones (drift). El plugin no instala EGM ni dependencias npm.

## Duración y uso

Medido el 29 de diciembre de 2026 con Claude Code 2.1.358 y `sonnet`, sobre el plan de este mismo plugin (un plan largo). El coste es el que informa la CLI; con una suscripción se descuenta de tu cuota.

| Prueba | Revisores | Duración | Tokens de entrada | Tokens de salida | Coste informado |
| --- | --- | --- | --- | --- | --- |
| Revisión **Rápida** | 2 | 1 min 11 s | 135 699 | 21 155 | 0,61 USD |
| Revisión **Completa** | 8 | 2 min 19 s | 714 665 | 58 778 | 2,01 USD |

Es una sola ejecución de cada modo: un plan más corto o un repositorio mayor darán otros valores. La prueba de aislamiento tardó 6 segundos, y comparar tres capacidades de un repositorio muy pequeño, 7 segundos.

## Desarrollo

No hay paso de compilación: Orca transpila TypeScript al cargar y `src/core/` usa TypeScript que Node 22 ejecuta directamente. `npm install` solo hace falta para los tipos y las dependencias de desarrollo (`typescript` y `@types/node`).

| Comando | Qué hace |
| --- | --- |
| `npm test` | Ejecuta las pruebas de `src/core/` con `node --test "test/core/**/*.test.ts"`. La prueba de CLI real de OpenSpec usa `OPENSPEC_BIN` o la CLI del `PATH`. |
| `npm run typecheck` | Comprueba `src/core/` y `test/core/` sin Orca (`tsc --noEmit -p tsconfig.core.json`). |
| `npm run typecheck:orca` | Genera los tipos de Orca (`orca plugin types .`) y comprueba todo el plugin con `tsc --noEmit -p tsconfig.json`; necesita Orca instalado. |
| `orca plugin validate .` | Valida el manifiesto `orca-plugin.json` y muestra los accesos que pide. |
| `orca plugin test .` | Ejecuta las pruebas del plugin que usan Orca (`test/orca/**/*.test.{ts,tsx}`), además de las de `test/core/`. |
| `orca plugin check .` | Valida el plugin y renderiza los escenarios del panel de `src/panel.check.ts` para comprobar que dibujan. |

Si cambias el código del proceso del plugin (`src/worker.ts` y lo que importa) con el plugin cargado, ejecuta `orca plugin restart local.openspec-egm`: en las pruebas, la recarga automática dejó en marcha el código anterior.

También se puede comprobar que la copia incluida de EGM coincide con su parche:

```sh
node scripts/vendor-egm.mjs --check
```

## Licencia y atribución de EGM

El plugin está bajo licencia Apache-2.0 (ver `LICENSE`). Incluye una copia adaptada de **Elephant-Goldfish Model (EGM)** de Google (`https://github.com/google/elephant-goldfish-model`), en el commit `b3f67f34b64fa86fee6fb5998915a2f1fb5cb496`, también bajo Apache-2.0 (`vendor/egm/LICENSE`). Los archivos de EGM incluidos en `vendor/egm/` están modificados por `vendor/egm.patch`; el origen, el commit y los archivos modificados constan en `vendor/egm/NOTICE`. `prompts/drift.md` está adaptado de `skills/egm-drift-report/SKILL.md` del mismo commit. `scripts/vendor-egm.mjs` copia y parchea esa copia.
