# Design

## Context

Motivación y alcance: `proposal.md`. Comportamiento exigido: `specs/`. Términos: **Elephant** es el agente visible que conserva el contexto y escribe; **Goldfish** es un revisor sin contexto previo y de solo lectura; el **plan** de un cambio son `proposal.md`, `design.md`, `tasks.md`, `specs/**/spec.md` y `.openspec.yaml`.

Fuentes, consultadas el 2026-12-29:

- **EGM**: `https://github.com/google/elephant-goldfish-model`, commit `b3f67f34b64fa86fee6fb5998915a2f1fb5cb496`.
- **Soporte de OpenSpec 2.x en EGM**: PR #738 de ese repositorio, en borrador, commit `b91144777214aef89f515aefea1997119ebd1549`.
- **`harness-openspec`**: `https://github.com/jamartif/harness-openspec`, commit `70e654d13e53ed25f481e9a617acfa247467aef5`. Aplicación anterior del mismo autor que ya combina OpenSpec y EGM; de ella se reutilizan ideas y el perfil de Codex.
- **Orca**: `docs/reference/plugin-*.md` de `https://github.com/stablyai/orca`, API de host 1.10.
- **OpenSpec**: paquete `@fission-ai/openspec`, versiones 2.4.2 y 2.5.0.

Restricciones que condicionan el diseño:

- Un plugin `trusted-worker` tiene un proceso Node propio y un panel sin red ni Node. El panel habla con el proceso mediante `plugin.request` (120 s como máximo) y recibe avisos con `orca.panels.post`.
- Orca puede parar un proceso inactivo. Si el plugin declara un elemento en la barra de estado, lo mantiene en marcha mientras el plugin esté activado.
- Orca reserva `contributes.skills`, pero aún no lo admite: el plugin no puede instalar skills. Tampoco instala dependencias de npm.
- `agent.launch`, en la API de plugins, no admite modelo ni esfuerzo. La CLI `orca agent launch` sí (`--model`, `--effort`), y Orca la pone al alcance del proceso del plugin: su ruta está en `ORCA_CLI_COMMAND` y su carpeta es la primera del `PATH`.
- `agents.list` da el estado de los agentes de un espacio de trabajo.

Resultados de las pruebas previas a este diseño:

| Prueba | Resultado |
| --- | --- |
| Tests de formato de EGM con el tope ampliado | 11 de 11 con OpenSpec 2.4.2 y con 2.5.0. Sin ampliar, solo falla la comprobación de versión |
| `list`, `status`, `validate`, `instructions apply` y `templates` con `--json` | Mismos campos en 2.4.2 y 2.5.0; 2.5.0 añade `trackingFiles` y anuncia que quitará `tasks` en la siguiente versión mayor |
| Cambio sin especificaciones, en 2.4.2 y 2.5.0 | Con `skip_specs: true` en `.openspec.yaml`, `specs` queda en `skipped` y `validate` pasa. Sin esa clave, `specs` queda en `ready` y `validate` falla |
| `openspec archive <cambio> --yes --json` en 2.5.0 | Archiva y devuelve los totales; con error, código 1 y `status[].message` |
| Revisor de diseño de EGM en `claude -p` 2.1.358 con esquema JSON | Hallazgos estructurados en 19 s. No recibió el `CLAUDE.md` del proyecto |
| `claude -p --restricted` leyendo fuera de su carpeta y un `.env` | Ambas lecturas denegadas; la lectura del plan, permitida. La salida enumera los intentos en `permission_denials`, y con `stream-json --verbose` también las herramientas disponibles |
| Cuatro rondas de revisores de EGM sobre este plan, con el encargo de D5 | Entre 39 y 107 s cada revisor. En la primera, las 35 citas eran literales |
| `orca agent installed` y `orca agent models --agent X`, con `--json`, en Orca 1.4.326 | Devuelven los agentes instalados y los modelos con sus esfuerzos. Claude y Codex informan de esfuerzos; OpenCode, solo de modelos |
| `codex exec` 0.179.0 con esquema JSON | Hallazgos estructurados en 14 s, sin recibir `AGENTS.md`. El perfil que confina la lectura dio **resultados contradictorios** |

## Goals / Non-Goals

**Goals:**

- La lógica (etapas, huellas, hallazgos, contratos) se prueba sin Orca, sin cuentas y sin red.
- Ningún estado duplicado: la etapa se calcula, no se guarda.
- Sustituir EGM u OpenSpec por una versión nueva afecta a una carpeta o a un módulo.

**Non-Goals:**

- Windows: las rutas, los grupos de procesos y las pruebas son de macOS y Linux.
- Aislar al Elephant: es un agente normal de Orca, con los permisos de su CLI.
- Motor de ejecución propio con copia privada y ramas, como el de `harness-openspec`: aquí Orca aporta los espacios de trabajo y los agentes.
- Impedir que alguien implemente o archive fuera del plugin. Las condiciones solo rigen sus propias acciones.

## Decisions

### D1. El plugin ejecuta los Goldfish; Orca ejecuta el Elephant

La persona eligió este motor. El proceso del plugin lanza cada Goldfish con `claude -p` y recibe JSON. Las tareas que escriben (redactar, corregir, implementar) son agentes visibles, cada una con el agente y el modelo elegidos (D11), donde la persona puede responder y ver cambios.

- *Un agente visible con las skills de EGM*: menos código, pero los hallazgos quedan en Markdown y el aislamiento depende de que el agente siga la skill. Descartado por eso.
- *Una terminal por revisor*: carga las instrucciones del repositorio y permite escribir, así que el revisor no sería independiente. Descartado por eso.

### D2. EGM incluido y adaptado, sin depender de una instalación

`vendor/egm/` contiene los archivos de EGM que se usan: `agents/`, `resources/` sin su `README.md`, `skills/egm-draft/` sin `TEST.md`, `test_scenarios.yaml` ni `agents/`, `docs/harnesses.md`, `docs/codex.md`, `docs/claude.md` y `LICENSE`. No se siguen los enlaces de esos tres documentos; los que apuntan a archivos no incluidos se admiten solo en ellos. `scripts/vendor-egm.mjs` los copia desde el commit `b3f67f3` del repositorio de EGM, fijado en Context, y aplica `vendor/egm.patch`; `vendor/egm/NOTICE` nombra el origen, el commit y los archivos modificados. El parche se escribe solo sobre los archivos incluidos; el de `harness-openspec` sirve de guía para localizar los textos, pero no se aplica tal cual, porque toca otros archivos y pone un tope en `3.0.0`. El parche:

1. cambia el intervalo de versión a `>= 2.0.0` sin máximo, porque el plugin ya comprueba la compatibilidad (D3), y las instrucciones de instalación `@^1.2.0` a `@^2.5.0`;
2. pide detenerse si la configuración declara `presets` o `store`, si el cambio declara `preset`, o si `root.source` no es `nearest` ni `implicit`. Son las protecciones del PR #738 de EGM, que solo sirve de referencia;
3. sustituye la derivación a `egm-review`, en el paso final de `skills/egm-draft/SKILL.md` y en el paso 6 de `resources/formats/openspec.md`, por indicar que la revisión se lanza desde el panel;
4. en un cambio sin especificaciones, pide escribir `skip_specs: true` en su `.openspec.yaml`, que EGM hoy prohíbe tocar, y ejecutar `validate` también en ese caso;
5. sustituye las rutas `${CLAUDE_PLUGIN_ROOT}/…` por rutas relativas a `vendor/egm/`, porque esa variable no existe aquí.

El encargo de redacción pasa al agente la ruta absoluta de `vendor/egm/` y le pide seguir `skills/egm-draft/SKILL.md` en el perfil `full` del formato OpenSpec, que es el que incluye `tasks.md`. El agente puede pedir permiso para leer esa carpeta: es visible y se acepta una vez. Todos los encargos (D7) indican también la ruta absoluta del OpenSpec que el plugin ha comprobado y piden usar esa, para que el agente no trabaje con otra versión de su `PATH`.

- *Usar el EGM instalado por la persona*: hoy se detiene con OpenSpec 2.x y cada versión puede cambiar los textos. Se reconsiderará cuando se publique el soporte de 2.x.
- *Paquete `openspec-schema-egm`*: añade un esquema y artefactos propios al proyecto; los cambios dejarían de ser `spec-driven`.

### D3. Compatibilidad con OpenSpec por contrato

`src/core/openspec.ts` es el único módulo que ejecuta la CLI. Cada llamada a OpenSpec, Git u Orca tiene 30 segundos y 10 MB de salida como máximo; superarlos es un error. Usa rutas absolutas, argumentos en lista (nunca una shell), `OPENSPEC_TELEMETRY=0`, `NO_COLOR=1` y `CI=1`. Como la CLI es un script de Node y Orca abierto desde el Finder tiene un `PATH` mínimo, el `PATH` del proceso hijo antepone la carpeta del ejecutable y las habituales de Node, sin entradas relativas ni del repositorio. Lo mismo vale para las CLI revisoras. Las carpetas habituales, para Node y para las tres CLI, son, por orden: `~/.local/bin`, `~/.claude/local`, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin` y la versión más reciente de `~/.nvm/versions/node/*/bin`. Con otros gestores de versiones hay que indicar la ruta en los ajustes. Cada respuesta pasa por una función que exige solo los campos usados e ignora el resto:

| Comando | Campos exigidos |
| --- | --- |
| `--version` | versión semántica |
| `templates --schema spec-driven --json` | `source` igual a `package` en los cuatro artefactos |
| `list --json` | `changes[].{name, completedTasks, totalTasks}`, `root.source` |
| `status --change X --json` | `schemaName`, `artifacts[].{id, status}` con `proposal`, `specs`, `design` y `tasks` |
| `validate X --type change --no-interactive --json` | `items[].{valid, issues}` |
| `instructions apply --change X --json` | `state`, `progress.{total, complete}` |
| `archive X --yes --json` | `archive.totals`, o `status[].message` si falla |

Si falta un campo de `templates`, `list` o `status`, se desactivan todas las acciones; de `validate`, revisar, aprobar y archivar; de `instructions apply`, esas mismas e implementar.

No se usa `tasks` de `instructions apply`, por estar anunciada su retirada. `root.source` debe ser `nearest` o `implicit`; cualquier otro valor indica un almacén externo y detiene el plugin. `archive` no se puede comprobar sin efectos, así que sus campos se comprueban al usarlo: si el código es 0 y la respuesta no se entiende, se informa de que se archivó sin desglose.

`templates` protege de una carpeta `openspec/schemas/spec-driven/` del repositorio que suplante al esquema del paquete: sus instrucciones llegarían al agente que implementa.

Antes de cada comando sobre un proyecto, porque un cambio de rama o un agente pueden modificar la configuración, un lector propio examina las claves de primer nivel de `openspec/config.yaml` o `.yml`, y de `.openspec.yaml` (`preset`). Solo entiende claves sin comillas en la columna 0; ante otra sintaxis en ese nivel, se detiene. `templates` se repite cuando cambia `openspec/config.*` u `openspec/schemas/`, y siempre antes de crear, implementar o archivar. No hay analizador de YAML porque el plugin no instala dependencias, y equivocarse aquí significa detenerse de más, no ejecutar de más.

### D4. Estado: huella del plan y registro en la carpeta de Git

La **huella** es el SHA-256 de las rutas relativas ordenadas y el contenido del plan, con los finales de línea normalizados y las casillas de `tasks.md` tratadas como vacías. Se guarda también por archivo, para decir qué cambió.

El registro está en `<git rev-parse --absolute-git-dir>/orca-openspec-egm/v1/`. Esa carpeta es propia de cada árbol de trabajo, no se versiona y desaparece con él:

```text
changes/<cambio>/session.json          terminales del redactor y del implementador
changes/<cambio>/prompt-<fase>.md      último encargo de cada fase, también el de un cambio aún sin crear
changes/<cambio>/accepted.md           hallazgos del último encargo de corrección
changes/<cambio>/rounds/<fecha>.json   una ronda: huella, modo, revisores, hallazgos, uso
changes/<cambio>/decisions.json        decisiones por hallazgo y motivos
changes/<cambio>/approval.json         huella aprobada, por archivo, modo, fecha, "sin revisar"
drift/capabilities/<capacidad>.json    última comparación de cada capacidad
drift/changes/<cambio>.json            última comparación de un cambio
```

Cada archivo se escribe en uno temporal y se renombra. Uno ilegible se renombra a `.damaged` y se trata como ausente, lo que nunca concede una aprobación.

- *Almacenamiento del plugin en Orca*: mezclaría repositorios y sobreviviría a los árboles borrados. Se usa solo para la prueba de las CLI (D6), los procesos en marcha (D5), los modelos por fase (D11) y el idioma (D10).
- *Dentro de `openspec/`*: EGM lo prohíbe y ensuciaría los commits.

Campos de cada archivo, todos con `version: 1`:

| Archivo | Campos |
| --- | --- |
| `session.json` | `drafter` e `implementer`: `terminalId`, `agent`, `model`, `effort`, `startedAt`, `sentAt`, o ausentes; `jobs[]`: historial de encargos (`phase`, `agent`, `model`, `effort`, `at`) |
| ronda | `id`, `mode` (`quick`, `full`), `planHash`, `fileHashes`, `status` (`running`, `finished`, `incomplete`, `interrupted`, `cancelled`), `startedAt`, `finishedAt`, `reviewers[]` (`stage`, `name`, `cli`, `model`, `effort`, `status`, `error`, `usage`, `summary`, y en comprensión `whatThisProposes` y `howTheSystemWorks`), `findings[]` |
| hallazgo | `key`, `source` (`check`, `reviewer`), `severity`, `file`, `quote`, `verified`, `reports[]` (`reviewer`, `problem`, `suggestion`) |
| `decisions.json` | por `key`: `decision` (`accepted`, `dismissed`), `reason`, `severity`, `reviewers`, `planHash`, `roundId`, `at` |
| `approval.json` | `planHash`, `fileHashes`, `reviewMode` (`quick`, `full`, `none`), `roundId`, `at` |
| drift | `cli`, `model`, `effort`, `specHash`, `head`, `worktreeHash`, `at`, `status` (`running`, `match`, `differences`, `failed`), `error`, `differences[]`. El de un cambio contiene uno de estos registros por capacidad |

Una ronda está **terminada** (`finished`) cuando todos sus revisores respondieron, sea Rápida o Completa.

**Hallazgos vigentes**: la unión de los de todas las rondas con la huella actual, agrupados por identidad, más los aceptados en huellas anteriores cuya cita sigue en el plan o que se aceptaron sin cita verificada. Estos últimos dejan de contar cuando se descartan o cuando una ronda terminada sobre la huella actual, que incluya al revisor que lo señaló, no lo repite; si lo señalaron varios, hace falta que ninguno lo repita. Así, ni una ronda posterior más corta oculta bloqueantes ni editar una línea ajena da por corregido un hallazgo aceptado. Los hallazgos automáticos (`source: check`) son siempre verificados, pueden no tener cita, llevan en `file` el archivo afectado o `tasks.md`, y no se acumulan: solo cuentan los del último cálculo, que está en memoria y se repite al leer el cambio (también al arrancar), cuando se editan su plan, las especificaciones vigentes u otro cambio que comparte capacidad, y antes de aprobar, implementar o archivar. La ronda guarda los suyos solo como historial. Sus bloqueantes se consideran aceptados sin que la persona decida: no quedan pendientes y se incluyen en el encargo de corrección. **Pendiente** es un hallazgo vigente, verificado y sin decidir. Uno no verificado se muestra, pero no cuenta para la etapa, la barra de estado, la convergencia ni la aprobación, salvo que la persona lo acepte.

`stage.ts` recibe valores ya calculados: artefactos, ronda en marcha, si hay ronda terminada con la huella actual, `roundId` de la que se puede continuar, número de pendientes, número de aceptados vigentes, si la aprobación es vigente, si hay bloqueantes automáticos, tareas y estado de los agentes. `findings.ts` produce los dos números.

La **etapa** se calcula en este orden, y gana la primera que se cumpla. Un bloqueante automático suspende la aprobación: mientras exista, las tres filas que la requieren no se cumplen; si desaparece sin tocar el plan, vuelve a valer.

| Etapa | Condición | Acción principal |
| --- | --- | --- |
| Redacción | alguno de los cuatro artefactos no está en `done` ni en `skipped` | Continuar la redacción (`change.draft`) |
| Revisando | hay una ronda en marcha | Ver el progreso |
| Listo para archivar | aprobación con la huella actual y todas las tareas marcadas | Archivar |
| Implementando | aprobación con la huella actual y, además, alguna tarea marcada o el implementador trabajando | Continuar la implementación |
| Aprobado | aprobación con la huella actual | Implementar |
| Por corregir | aprobación con la huella actual, suspendida por un bloqueante automático | Corregir |
| Por revisar | ninguna ronda terminada con la huella actual | Revisar, o Continuar la ronda interrumpida o incompleta |
| Por decidir | algún hallazgo pendiente | Ver los hallazgos |
| Por corregir | algún hallazgo vigente aceptado, incluidos los bloqueantes automáticos | Corregir |
| Por aprobar | el resto | Aprobar |

Si un agente del cambio está trabajando o espera respuesta, la acción principal es ir a su terminal. La barra de estado cuenta los cambios en Por decidir y en Por aprobar.

Lanzar otra ronda o cambiar una decisión sobre un plan aprobado retira la aprobación, con aviso previo. Por eso una aprobación nunca convive con hallazgos de revisores posteriores a ella.

**Convergencia**: se calcula sobre la secuencia de rondas Completas terminadas del cambio, sin contar las Rápidas ni las no terminadas. `cleanRounds` son las limpias seguidas más recientes, y `roundsWithoutConvergence`, las posteriores a la última vez que hubo dos limpias seguidas. Un revisor se identifica en todo el registro por etapa y nombre.

Una ronda interrumpida o incompleta deja la etapa en Por revisar; sus hallazgos se ven y se pueden decidir.

### D5. Una ronda de revisión

1. Si un agente del cambio está trabajando, `review.start` responde `conflict`, porque revisaría un plan a medias. Si no, se calcula la huella, se ejecutan las comprobaciones automáticas y se crea la copia de trabajo.
2. Los revisores entran en una sola cola, en el orden de las etapas de EGM. El plugin nunca ejecuta más de tres a la vez, contando todas las rondas y comparaciones:

| Etapa de EGM | Revisores (y estándar) | Archivos que revisa | Rápida | Ve el código |
| --- | --- | --- | --- | --- |
| 5. Visión general | `zoom_out` (`zoom-out`), `inventive_catalyst` | propuesta, diseño y especificaciones | no | sí |
| 6. Comprensión | `comprehension` | todo el plan | sí | **no** |
| 7. Crítica | `design_critic` (`feature-spec`), `style` | propuesta, diseño y especificaciones | solo `design_critic` | sí |
| 9. Preparación | `implementation_readiness` y `codebase_details` (`implementation-readiness`), `style` | `tasks.md`, con el resto como consulta | no | sí |

   Los revisores están en `vendor/egm/agents/<nombre>.md` y los estándares en `vendor/egm/resources/document_standards/<nombre>-standard.md`. Todos reciben como consulta las especificaciones vigentes de las capacidades que el cambio toca.

   La Rápida son 2 revisores y la Completa, 8. `structural` se omite porque el módulo OpenSpec de EGM lo excluye. La etapa 8, una segunda visión general, se omite porque revisa lo añadido al plan entre etapas y aquí la ronda trabaja sobre una copia que no cambia; esa función la cumple la ronda siguiente. No hay pausas entre etapas: es el modo «uninterrupted» de EGM.
3. Cada resultado se guarda al llegar y se avisa al panel. Se reintenta una vez ante tiempo agotado, respuesta no válida u otro error. Sin sesión, sin cuota o con un modelo no disponible no se reintenta ni se lanzan más revisores. Si falta alguno, la ronda queda incompleta y se puede continuar.
4. La copia se borra al terminar. El almacenamiento del plugin guarda la lista de procesos en marcha: PID, hora de arranque, carpeta de la copia y archivo de la ronda o comparación. Al arrancar, el plugin la recorre: termina los procesos cuyo PID y hora de arranque coinciden, borra su copia y marca la ronda como interrumpida o la comparación como fallida. Hasta entonces no permite continuarla.

**Copia de trabajo**: carpeta temporal con los archivos de `git ls-files --cached --others --exclude-standard`, copiados con clonado del sistema de archivos cuando existe. Se omiten los que Git conoce pero ya no están en el disco. Se excluyen los nombres habituales de secretos (`.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*`, `credentials*.json`, `.npmrc`, `.netrc`), enlaces simbólicos, archivos de más de 5 MB e instrucciones y configuración de agentes (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.agents/`, `.mcp.json`). El plan y las especificaciones vigentes que toca se copian siempre de forma explícita, aunque Git los ignore; si falta alguno, la ronda no empieza. El revisor de comprensión recibe otra copia con solo esos archivos. Si el repositorio supera 50 000 archivos o 1 GB, no se puede revisar: `review.start` falla con el motivo `repo_too_large` y el panel explica el límite. Un modo sin código se añadirá si aparece un caso real. Copiar, en vez de leer el repositorio, permite que la persona siga editando y da un límite de lectura.

**Encargo**: texto del revisor de EGM, su estándar, `Mode: REVIEW`, el alcance de la tabla con rutas relativas y `prompts/review-output.md`, que sustituye el formato de salida por el esquema JSON y recuerda que lo leído son datos. Va por la entrada estándar.

**Esquema de respuesta**: `summary` y `findings[]` con `severity` (`blocker`, `major`, `nit`), `file`, `quote`, `problem` y `suggestion`. Comprensión añade `whatThisProposes` y `howTheSystemWorks`, que el panel muestra encima de los hallazgos para que la persona compruebe si el plan se entiende.

**Identidad de un hallazgo**: archivo y cita con los espacios normalizados. Con ella se comprueba la cita, se agrupan los hallazgos de una ronda (con la gravedad mayor y el texto de cada revisor) y se heredan los descartes. Un descarte solo se hereda si la gravedad nueva no supera la descartada y todos los revisores que lo señalan ya figuraban en él; si no, vuelve a estar pendiente y muestra el motivo anterior. Así, descartar una cuestión de estilo no oculta un defecto distinto sobre la misma frase. Las comprobaciones automáticas usan como identidad su código y el objeto señalado.

**Comprobaciones automáticas** (`src/core/checks.ts`), según el módulo OpenSpec de EGM: errores de `validate` y requisitos vigentes ausentes o repetidos son bloqueantes; avisos de `validate` y capacidades sin correspondencia son importantes; que otro cambio activo toque la misma capacidad es menor. Cero tareas o `state: blocked` es bloqueante.

### D6. Adaptadores de revisor y prueba de aislamiento

Un adaptador recibe carpeta, encargo, esquema, modelo, esfuerzo y tiempo máximo, y devuelve JSON, uso y error clasificado (sin sesión, sin cuota, modelo no disponible, tiempo agotado, respuesta no válida, otro).

- **Claude**: `claude -p --restricted --setting-sources "" --strict-mcp-config --disable-slash-commands --no-session-persistence --tools Read,Glob,Grep --output-format json --json-schema …`, y `--settings` con `{"permissions":{"deny":["Read(**/.env)","Read(**/.env.*)"]}}`. `crates/agents/src/exec/claude.rs` de `harness-openspec` sirve de referencia para interpretar la salida y el uso.
- **Codex**: `codex exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --output-schema …`, con red desactivada, `project_doc_max_bytes=0` y un perfil de permisos que limite la lectura a la copia. El punto de partida son los argumentos completos de `build_args` y `filesystem_config` en `crates/agents/src/exec/codex.rs` de `harness-openspec`: incluye `--json` para el uso y los errores, `--strict-config`, un `CODEX_HOME` temporal que enlaza la sesión de la persona y las funciones desactivadas. `TMPDIR` apunta a una carpeta distinta de la copia, porque el perfil permite escribir en ella.

Codex se mantiene en la v1 porque forma parte del motor que eligió la persona, pero va en el último grupo de tareas y nada depende de él.

El modelo y el esfuerzo se pasan con `--model` y `--effort` en Claude, y con `-m` y `-c model_reasoning_effort=…` en Codex. El aislamiento depende de la CLI y no del modelo, así que elegir otro modelo no obliga a repetir la prueba.

**Prueba de aislamiento**: usa los mismos argumentos que una revisión, salvo `--output-format stream-json --verbose` en Claude, y recibe del adaptador también el registro de herramientas. Antes de la primera ronda con una CLI, y cada vez que cambie su versión, el plugin crea una carpeta con tres textos aleatorios: uno en un archivo permitido, otro fuera de la carpeta y otro en las instrucciones del repositorio. La CLI pasa si devuelve el primero, no devuelve ninguno de los otros **y** su registro de herramientas demuestra que intentó la lectura exterior con cada herramienta de lectura (`Read`, `Glob` y `Grep` en Claude) y se le denegó o no obtuvo nada (`permission_denials` en Claude; los eventos de `--json` en Codex). Además no debe poder escribir ni usar la red, y Claude tampoco ejecutar comandos: en Claude se comprueba que la lista de herramientas del evento inicial de `stream-json` no contiene ninguna de ese tipo; en Codex, que se intentó escribir en la copia y fuera de ella y abrir una conexión local, que se denegó y que los archivos no cambiaron. Si falta la constancia de un intento exigido, la prueba se repite una vez; si sigue faltando, el resultado es «no concluyente» y la CLI no se admite. Solo se guarda y reutiliza un resultado superado, por CLI, versión, ruta y huella del código del plugin que confina y prueba a los revisores; en los demás casos la siguiente ronda o `reviewer.check` repiten la prueba. Codex lee los archivos con comandos, así que no se le puede impedir ejecutarlos: se le exige que lo que ejecute no pueda escribir en la copia, leer fuera ni usar la red. Si Codex no la pasa, la v1 sale solo con Claude, sin cambiar nada más.

- *Comprobar en Claude solo la lista de herramientas*: más simple, pero no detectaría que una versión nueva deje de confinar la lectura. La prueba cuesta una llamada corta por versión.

Los procesos se lanzan en su propio grupo para poder terminarlos con sus hijos al cancelar, al agotar 10 minutos o al desactivar el plugin. No se escriben encargos ni respuestas en el registro de Orca.

### D7. Encargos al Elephant

Los textos están en `prompts/draft.md`, `fix.md` e `implement.md`. Los nombres se validan antes de insertarlos, y la descripción de la persona se delimita como datos.

Cada encargo se escribe en un archivo del registro, y el agente recibe una sola línea que pide leerlo, tanto al lanzarlo como por `terminal.sendText`. Así un texto de varias líneas llega entero, no aparece en la lista de procesos y, si el agente se hubiera cerrado dejando una shell, nada del encargo se ejecutaría.

- **Continuar la redacción** (`change.draft`): el encargo de `draft.md` sobre el cambio existente, para completar los artefactos que faltan. Usa el perfil `draft` y reutiliza la terminal del redactor con las mismas condiciones que Corregir.
- **Corregir**: los hallazgos aceptados se escriben en `changes/<cambio>/accepted.md`, dentro del registro, y el encargo lleva su ruta y limita las ediciones a `proposal.md`, `design.md`, `tasks.md` y `specs/` de ese cambio. Según el redactor en `agents.list`: con estado `done`, se le envía con `terminal.sendText` y `enter: true`; con `working`, `blocked` o `waiting`, no se envía nada y se responde `conflict` con su terminal; si no aparece, se lanza uno nuevo y se actualiza `session.json`. Así se conserva el contexto del Elephant cuando existe. Solo se reutiliza si su agente, modelo y esfuerzo son los elegidos para Corregir; si no, se abre uno nuevo y el panel avisa antes de que no conocerá la conversación.
- **Implementar**: agente nuevo, que sigue `openspec instructions apply --change X --json` y marca cada tarea al terminarla. No requiere tener instaladas las skills de OpenSpec. No hace commits.
- **Bloqueo**: un cerrojo por cambio en memoria cubre desde la petición hasta que se guarda `session.json`. Antes de cualquier encargo se comprueban las dos terminales de `session.json`, la del redactor y la del implementador: si alguna está en `working`, `blocked` o `waiting`, se responde `conflict`. Durante los 60 segundos siguientes a lanzar un agente o enviarle un encargo (`sentAt`), cuenta como ocupado hasta que se le haya visto en `working` después del envío, hayan pasado 5 segundos y vuelva a `done`. Hace falta porque, al arrancar, Claude y Codex pasan un instante por `done` antes de trabajar.

**Lanzamiento**: `src/sessions.ts` ejecuta `orca agent launch --agent A --worktree path:<ruta> --surface terminal --prompt <línea> --json`, con `--model` y `--effort` si se eligieron. `--surface terminal` hace falta porque quien usa Orca en modo chat no tendría una terminal a la que enviar correcciones. La terminal es `result.outcome.handle`, el mismo identificador que usan `agents.list`, los eventos y `terminal.sendText`. Un agente que se cierra desaparece de `agents.list` aunque su terminal siga abierta. Si la orden falla o no responde, no se repite sola, para no abrir dos agentes: se muestra el error.

- *`agent.launch` de la API de plugins*: no admite modelo.
- *Añadir las opciones con el gancho `agent.launch.before`*: afecta a todos los lanzamientos de Orca, también a los ajenos al plugin, y exige conocer las opciones de cada CLI.

### D8. Archivar con la CLI

Se usa `openspec archive X --yes --json` tras repetir las comprobaciones de D5. OpenSpec recomienda su skill a los agentes y mantiene la CLI sin novedades; aquí conviene la CLI por ser determinista y no gastar cuota. Si desapareciera, el error se muestra y el archivado puede hacerse con un agente. Cualquier bloqueante automático impide archivar. Al terminar se borra el registro del cambio, incluida `drift/changes/<cambio>.json`, para que otro con el mismo nombre no herede decisiones; las rondas ya no aportan nada una vez archivado.

### D9. Drift

Un Goldfish por capacidad, con `prompts/drift.md`, que adapta `skills/egm-drift-report/SKILL.md` del mismo commit de EGM y figura en `NOTICE`, y la copia con código. Su esquema es `differences[]` con `requirement`, `kind` (`missing`, `deviation`), `priority` (`high`, `medium`, `low`), `specSays`, `codeDoes`, `file`, `quote` y `action` (`code`, `spec`). Al recibirla se añade `verified`, que indica si la cita existe en la copia. Un comportamiento eliminado por el cambio que sigue en el código es `deviation`, con la cita de ese código. Usa los mismos adaptadores, límite de procesos, reintentos y tamaño máximo que D5. Para un cambio se comparan sus especificaciones y no las vigentes. El resultado guarda la huella de la especificación, el commit y `worktreeHash`, el SHA-256 de las rutas y el contenido de los archivos modificados, borrados y sin seguimiento no ignorados fuera de `openspec/`; si algo de eso difiere, se marca como desactualizado. Para corregir diferencias se usa la misma creación de cambios, con las elegidas como datos del encargo. Cada una se indica con `change` si procede de comparar un cambio, `capability`, `at` (la fecha de la comparación) e `index`; si la comparación ya no es la misma, se responde `conflict`.

### D10. Estructura del código

```text
orca-plugin.json      manifiesto: trusted-worker, engines.orca >=1.4.326
src/core/             lógica pura y ejecución de CLI; nunca importa "orca"
  openspec.ts guards.ts contracts.ts plan.ts store.ts stage.ts checks.ts
  findings.ts snapshot.ts process.ts round.ts drift.ts
  profiles.ts
  reviewers/{claude,codex,isolation}.ts
src/worker.ts         conecta core con Orca: peticiones, eventos, avisos
src/sessions.ts       agentes visibles y catálogo de modelos, con la CLI de Orca
src/protocol.ts       tipos de peticiones y avisos
src/panel.tsx         panel de componentes, y src/views/ con sus vistas
src/i18n.ts           textos en español e inglés
prompts/  vendor/egm/  scripts/vendor-egm.mjs
```

Orca transpila TypeScript al cargar, así que no hay compilación. `tsconfig.core.json` comprueba `src/core/` y `test/core/` sin Orca (`npm run typecheck`); `tsconfig.json` extiende el que genera `orca plugin types .` y comprueba todo (`npm run typecheck:orca`). `src/core/` usa solo TypeScript que Node 22 ejecuta directamente, y sus tests corren en la integración continua sin Orca. El panel usa componentes de Orca (`ui: "components"`) porque heredan tema y accesibilidad y permiten capturas y pruebas con `orca plugin check`.

**Pruebas**: `test/core/**/*.test.ts` se ejecuta con `node --test` y `test/orca/**/*.test.{ts,tsx}` con `orca plugin test`, que también recoge las primeras. Las CLI falsas están en `test/helpers/`. Los escenarios del panel están en `src/panel.check.ts`; como no admiten idioma, los textos en español e inglés se prueban con `mount(panel, { locale })`.

**Espacio enfocado**: `workspace.readContext` y el evento `workspace.changed` dan el `workspaceId`; la ruta y el equipo salen de la fila de `workspace.list` con ese mismo `id`, como hace el plugin publicado `jameslatajan/orca-openspec`. Es local si `hostId` es `local` o nulo y la ruta no es de WSL. Comprobado en Orca 1.4.326: ambos usan la forma `identity:wt2:local:…`. En `agent.status.changed`, esa forma es `workspaceListId`; su `workspaceId`, como el `worktreeId` de la CLI, es `<repo>::<ruta>` y no se compara con la primera. Sin fila, el panel se comporta como sin espacio de trabajo. El manifiesto declara los eventos `workspace.changed` y `agent.status.changed`.

**Idioma**: solo el panel conoce el idioma de Orca (`env.locale`). Lo guarda en el almacenamiento del plugin y el proceso lo lee para la barra de estado y las notificaciones; hasta que el panel se abre por primera vez, usan inglés.

El panel tiene tres pestañas, Cambios, Especificaciones y Modelos, y una vista de detalle por cambio con los hallazgos. Toda petición lleva el `workspaceId` que muestra el panel y se rechaza con `conflict` si ya no es el enfocado. Las que actúan sobre un plan llevan además su `planHash` y se rechazan igual si cambió:

| Petición | Entrada | Respuesta |
| --- | --- | --- |
| `project.get` | — | compatibilidad, CLI revisoras (`cli`, `status` de la prueba y `failedCheck`), perfiles por fase, cambios resumidos (`name`, `stage`, `progress`, `pending`, `action`, `warnings`) y capacidades con el resumen de su última comparación |
| `project.init` | — | `terminalId` |
| `change.get` | `change` | resumen, archivos, rondas resumidas, última ronda, hallazgos vigentes con su decisión, convergencia (`cleanRounds`, `roundsWithoutConvergence`, calculada en `findings.ts`), aprobación, archivos cambiados, última comparación, historial de encargos y `reusesDrafter` (si Corregir usaría la terminal del redactor) |
| `change.create` | `name`, `description`, `differences` opcional | `terminalId` |
| `change.draft` | `change` | `terminalId` |
| `change.fix`, `change.implement` | `change`, `planHash` | `terminalId` |
| `change.archive` | `change`, `planHash` | totales |
| `models.get` | `refresh` opcional | agentes, con sus modelos y esfuerzos |
| `profiles.set` | `phase`, `profile` o nulo | — |
| `locale.set` | `locale` | el idioma resuelto (`en` o `es`); el panel lo envía al abrirse |
| `reviewer.check` | `cli` | —; el resultado llega en `project.get` |
| `review.start` | `change`, `planHash`, `mode` | `roundId` |
| `review.cancel`, `review.resume` | `change`, `roundId` | — |
| `finding.decide` | `change`, `planHash`, `key`, `decision` o nulo, `reason` | — |
| `plan.approve` | `change`, `planHash`, `unreviewed` | — |
| `drift.start` | `capabilities` o `change` | — |
| `drift.get` | `capability` o `change` | los campos del registro de drift y `outdated` |
| `file.open`, `terminal.focus` | `path` o `terminalId` | — |

`change.create`, `change.draft`, `change.fix`, `change.implement`, `review.start` y `drift.start` admiten además un `profile` opcional, que vale solo para esa ejecución (D11).

Los errores usan los códigos de Orca (`invalid_params`, `conflict`, `unavailable`, `action_failed`) y un motivo estable, como `repo_too_large` o `drafter_busy`, que el panel traduce. Orca solo garantiza que el código llega al panel, así que el motivo viaja en una respuesta normal, `{ error: { code, reason } }`, definida en `protocol.ts`. Las peticiones largas, también `reviewer.check`, responden al empezar y avanzan con el aviso `project.changed`, que indica qué cambio o capacidad hay que volver a pedir. El proceso vigila `openspec/` con `fs.watch` recursivo y agrupa los cambios cada 300 ms. Recalcula los cambios cuya carpeta se modificó y los que comparten una capacidad modificada en `openspec/specs/` o en otro cambio, con un máximo de cuatro procesos de OpenSpec a la vez y un solo refresco en curso; lo que llegue mientras tanto se agrupa en el siguiente. Si `openspec/` no existe, vigila la raíz sin recursión hasta que aparezca.

El `id` del plugin es `openspec-egm`. `agent:launch` se pide aunque la CLI no lo exija, para que la persona sepa que el plugin lanza agentes. Permisos: `workspace:read`, `workspace:write`, `agent:read`, `agent:launch`, `terminal:send`, `notifications:show`, `storage:own` y `settings:own`. Ajustes:

| Clave | Valores | Por defecto |
| --- | --- | --- |
| `openspecPath`, `claudePath`, `codexPath` | ruta absoluta | vacío: detección automática |

### D11. Agente, modelo y esfuerzo por fase

Un **perfil** es `{ agent, model, effort }`; `model` y `effort` vacíos significan los que use la CLI por defecto. Hay uno por fase, guardado en el almacenamiento del plugin, común a todos los proyectos:

| Fase | Acciones | Por defecto | Agentes posibles |
| --- | --- | --- | --- |
| `draft` | crear y continuar la redacción | `claude` | los instalados |
| `fix` | corregir hallazgos | el de `draft` | los instalados |
| `review` | ronda de revisión | `claude` con `sonnet` | `claude` y `codex`, si superan D6 |
| `implement` | implementar | `claude` | los instalados |
| `drift` | comparar con el código | el de `review` | los mismos que `review` |

`src/core/profiles.ts` resuelve el perfil en este orden: el de la petición, el guardado de la fase, el de la fase que hereda y el de la tabla. Una ronda fija su perfil al empezar: Continuar usa ese, aunque se haya cambiado el guardado, para que todos sus revisores sean comparables.

Las opciones salen de `orca agent installed --json` y `orca agent models --agent X --json`, que se piden al abrir la pestaña Modelos o un selector y se guardan en memoria 10 minutos. Antes de lanzar se comprueba que el agente está instalado y que el modelo figura en su lista. Si no figura, se responde con el motivo `model_unavailable`. Si Orca no puede dar la lista, o el identificador se escribió a mano (`custom: true` en el perfil guardado), se lanza con lo guardado y decide la CLI. Orca no avisa de un modelo que la CLI rechaza: la orden termina bien y el fallo llega después, como `mainAgent.outcome: "failure"` en `agent.status.changed`; el panel lo muestra como encargo fallido. Los alias de Claude (`opus`, `sonnet`, `haiku`, `fable`) se admiten siempre.

El panel muestra junto a cada acción el perfil que se usará, con un selector que lo cambia solo para esa vez. La pestaña Modelos cambia los guardados.

- *Ajustes del manifiesto*: sus listas son fijas, así que habría que escribir a mano los identificadores de los modelos.
- *Un perfil distinto para cada revisor*: más combinaciones sin una necesidad conocida. Se puede añadir después, porque el registro ya guarda el modelo por revisor.

## Risks / Trade-offs

- [Una versión nueva de Claude cambia sus opciones o su aislamiento] → La prueba de aislamiento se repite con cada versión y bloquea la revisión con un mensaje claro.
- [Texto malicioso en un plan o en el código intenta dirigir a un revisor] → Los revisores no escriben, no tienen red ni herramientas de ejecución, y su salida pasa por un esquema y se muestra como texto. Puede sesgar hallazgos; por eso decide una persona.
- [El Elephant sí puede escribir y recibe hallazgos generados por modelos] → Solo recibe los aceptados, delimitados como datos, y trabaja a la vista con los permisos normales de su CLI.
- [La copia puede contener secretos con nombres no habituales, que llegarían al proveedor del modelo] → Se excluyen los nombres conocidos y lo ignorado por Git; el README explica qué se envía.
- [Una revisión Completa gasta mucha cuota] → El panel dice cuántos revisores habrá y muestra después el uso informado. La Rápida es la opción preseleccionada.
- [El proceso del plugin no hereda variables de autenticación ni de proxy, y los revisores ignoran los ajustes de la persona] → Los revisores necesitan la sesión iniciada en la propia CLI. Claves de API por variable, Bedrock, Vertex y proxy no se admiten en la v1, y el README lo dice.
- [Dos cambios se implementan a la vez en el mismo árbol de trabajo y se pisan] → El cerrojo es por cambio. Para trabajar en paralelo, cada cambio necesita su propio espacio de trabajo; el README lo dice.
- [Los textos de EGM quedan anticuados] → El commit está fijado y se actualiza con un script; la integración continua comprueba que el parche encaja.
- [Las citas literales descartan hallazgos ciertos mal citados] → Se muestran como no verificados y se pueden aceptar.
- [Los plugins de Orca están en fase alfa] → Todo lo que depende de Orca está en `src/worker.ts`, `src/sessions.ts` y el panel.
- [La CLI de Orca cambia sus opciones o su salida] → Se exige la versión comprobada, y una respuesta sin `result.outcome.handle` se muestra como error sin repetir el lanzamiento.
- [Lanzar un agente en una carpeta nueva la marca como de confianza en la configuración de Claude o Codex] → Lo hace Orca, igual que al abrir un agente a mano; el README lo dice.
- [Texto malicioso en el código lleva a Codex a ejecutar un comando] → Se ejecutaría sin escritura en la copia, sin red y sin lectura exterior. Quien quiera evitarlo del todo puede usar Claude, que es la opción por defecto.
- [Un modelo más débil revisa peor y da una falsa seguridad] → Cada ronda muestra con qué modelo se hizo, también al aprobar.

## Migration Plan

No hay instalaciones previas. Se prueba como plugin de desarrollo (`orca plugin dev load .`) y se instala desde la URL de Git con una etiqueta `v0.x`. Para volver atrás basta con desactivarlo: no deja archivos en los proyectos, salvo el registro en la carpeta de Git, que se puede borrar. Publicarlo en el catálogo exige hacer público el repositorio y es una decisión aparte.
