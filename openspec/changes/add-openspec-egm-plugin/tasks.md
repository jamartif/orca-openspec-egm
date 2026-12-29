# Tasks

Cada grupo deja el plugin utilizable hasta ese punto. Los tests de `src/core/` van en `test/core/` y se ejecutan con `npm test`, sin Orca; los que usan Orca van en `test/orca/` y se ejecutan con `orca plugin test .` (design.md, D10). Además de los archivos que nombra, cada tarea puede tocar `test/**`, `src/views/*.tsx`, `src/panel.check.ts`, `src/i18n.ts` y `package-lock.json`. Desde la tarea 2.4 hace falta tener instalado Orca 1.4.326 o posterior.

## 1. Base y compatibilidad con OpenSpec

- [x] 1.1 Crear `package.json` (privado, `type: module`, Node >= 22.20, solo dependencias de desarrollo: `typescript` y `@types/node`), `tsconfig.core.json`, `.gitignore`, `LICENSE` (Apache-2.0) y los scripts `test` (`node --test "test/core/**/*.test.ts"`) y `typecheck` (`tsc --noEmit -p tsconfig.core.json`); verificar que `npm ci` termina bien.
- [x] 1.2 Crear `src/core/process.ts`: ejecución sin shell, entrada estándar, límite de tiempo y de salida, cancelación del grupo de procesos e identificación por PID y hora de arranque; verificar con `npm test` que un proceso con hijos termina al cancelar y al agotar el tiempo y que no se termina un PID reutilizado, y que `npm run typecheck` pasa.
- [x] 1.3 Crear `src/core/guards.ts`: lectura de claves de primer nivel de la configuración según D3; verificar con tests `presets`, `store`, esquema distinto, `preset` en `.openspec.yaml`, sintaxis dudosa, `.yml`, configuración ausente, sistema Windows y configuración modificada tras una primera comprobación correcta. El origen del esquema se comprueba en 1.4.
- [x] 1.4 Crear `src/core/contracts.ts` y `src/core/openspec.ts`: localización, versión y comandos de D3; verificar con respuestas guardadas de 2.4.2 y 2.5.0 en `test/fixtures/openspec/`, un campo ausente, una versión 1.x, una 3.x, un esquema `spec-driven` suplantado, un ejecutable dentro del repositorio y un `PATH` mínimo sin Node.
- [x] 1.5 Añadir `test/core/openspec-real.test.ts`, que recorre crear, validar, consultar y archivar un cambio, y otro con `skip_specs: true`, en un repositorio temporal con la CLI real de `OPENSPEC_BIN` o, si está vacía, la del `PATH`. Sin CLI se omite con un aviso, salvo en la integración continua, donde falla; verificar que pasa con 2.4.2 y con 2.5.0.
- [x] 1.6 Crear `.github/workflows/ci.yml` con tipos, tests y la prueba real en paralelo para 2.4.2 y la última 2.x, en macOS y Linux; verificar que termina bien en una rama.

## 2. Panel con los cambios y sus etapas

- [x] 2.1 Crear `src/core/plan.ts`: huella total y por archivo según D4; verificar con tests que marcar una tarea o cambiar los finales de línea no la altera, y que editar, añadir o borrar un archivo del plan sí.
- [x] 2.2 Crear `src/core/store.ts`: registro en la carpeta de Git, escritura por renombrado y archivos dañados; verificar con tests en un repositorio y en un árbol de trabajo enlazado, y que `git status` queda limpio.
- [x] 2.3 Crear `src/core/stage.ts`: tabla de etapas y acciones de D4 (incluida la aprobación sin revisar que suspende un bloqueante automático), cambios que cuenta la barra de estado y aviso de implementación sin aprobación; verificar con un test por fila, pasando los valores ya calculados que define D4, y por cada escenario de `change-tracking`.
- [x] 2.4 Comprobar en Orca con un plugin mínimo que `workspace.readContext`, `workspace.list`, `agents.list` y `orca agent launch --json`, ejecutado desde el proceso del plugin, usan los mismos identificadores de espacio de trabajo y de terminal, que `--model` y `--effort` se aplican en Claude y en Codex, y qué devuelve `agents.list` al salir de un agente sin cerrar su terminal; anotar el resultado en D10 y, si un agente cerrado sigue apareciendo, lanzar siempre uno nuevo en D7. Después, crear `orca-plugin.json`, `src/protocol.ts` y `src/worker.ts` con los ajustes y eventos de D10, `project.get`, `change.get`, `project.init`, `file.open`, `terminal.focus`, la vigilancia de `openspec/` y el cambio de espacio de trabajo. Añadir `tsconfig.json` y `typecheck:orca`. Verificar con `orca plugin validate .`, `npm run typecheck:orca` y tests de ajustes por defecto, ruta configurada, espacio remoto, sin Git, sin OpenSpec, archivo modificado, tarea marcada y `openspec/` creado con el panel abierto. Medir que, con 20 cambios activos, una edición se refleja en 5 segundos o menos.
- [x] 2.5 Crear `src/panel.tsx`, `src/views/` y `src/i18n.ts` con la lista, el detalle, los estados vacíos y los errores de compatibilidad; verificar con `orca plugin check .` un escenario por etapa, con tests de `mount` los textos en español e inglés, y con capturas el aspecto en claro y oscuro.
- [x] 2.6 Añadir el elemento de la barra de estado con el número de cambios que esperan una decisión, en el idioma guardado por el panel; verificar con tests que se actualiza, que no muestra número a cero y que usa inglés si el panel no se ha abierto.
- [x] 2.7 Crear `src/core/profiles.ts` y el catálogo de modelos de `src/sessions.ts` según D11, con `models.get` y `profiles.set`; verificar con una CLI de Orca falsa el orden de resolución, la herencia, un agente sin lista de modelos, un modelo sin esfuerzos, un modelo retirado, un alias y la lista no disponible.
- [x] 2.8 Añadir la pestaña Modelos y el selector de perfil que acompañará a cada acción; verificar con tests del panel que cambiar una ejecución no altera lo guardado, que lo guardado se conserva al recargar y que Revisar y Comparar solo ofrecen CLI admitidas.
- [x] 2.9 Escribir en `README.md` los requisitos, la instalación en desarrollo y los permisos que pide el plugin y por qué; verificar los comandos ejecutándolos.

## 3. Redacción con el Elephant

- [x] 3.1 Crear `scripts/vendor-egm.mjs`, `vendor/egm.patch` y `vendor/egm/` con `LICENSE` y `NOTICE` según D2, con el commit indicado en D2; verificar que `node scripts/vendor-egm.mjs --check` no encuentra diferencias, que en `vendor/egm/` no queda ningún máximo de versión de OpenSpec (`< 2.0.0`, `(2, 0, 0)` como límite ni rechazos de `2.x`), que ni `egm-draft` ni el módulo de formato derivan a `egm-review` o recomiendan instalar 1.x, y que los enlaces y las rutas entre comillas a archivos de EGM existen, con la excepción de D2.
- [x] 3.2 Añadir la comprobación de 3.1 a la integración continua; verificar que falla si se edita un archivo de `vendor/egm/` a mano.
- [x] 3.3 Crear `src/sessions.ts` y `prompts/draft.md` con `change.create`, `change.draft`, la validación del nombre, el bloqueo de D7 y `session.json`; verificar con tests de nombre no válido o repetido, doble pulsación, agente recién lanzado que aún no aparece en la lista, encargo recién enviado a una terminal abierta, redacción retomada, perfil con y sin modelo, fallo de `orca agent launch` sin reintento, reinicio con el agente trabajando y encargo con la ruta de `openspecPath`.
- [x] 3.4 Añadir al panel el formulario de cambio nuevo y el acceso a la terminal del agente; verificar con tests del panel y creando un cambio real en un repositorio de prueba con OpenSpec 2.5.0 y sin EGM instalado.

## 4. Revisión Goldfish

- [x] 4.1 Crear `src/core/snapshot.ts` con las dos copias, las exclusiones y los límites de D5; verificar con tests de `.env` y otros secretos, enlaces simbólicos, archivos ignorados y sin confirmar, instrucciones de agentes, plan ignorado por Git, archivos borrados sin confirmar, límites superados y limpieza.
- [x] 4.2 Crear `src/core/findings.ts`: esquemas, comprobación de citas, agrupación y descartes heredados; verificar con tests de cita inventada, espacios distintos, hallazgo repetido por dos revisores, misma cita con más gravedad o de otro revisor, hallazgo automático sin cita, contadores de convergencia con rondas Rápidas y sin terminar intercaladas, hallazgo aceptado que sigue tras una edición ajena y texto modificado.
- [x] 4.3 Crear `src/core/checks.ts` con las comprobaciones automáticas de D5; verificar con un plan de ejemplo por cada regla, incluidos los requisitos renombrados.
- [x] 4.4 Crear `src/core/reviewers/claude.ts` y `prompts/review-output.md`; verificar con una CLI falsa los argumentos, la entrada, el uso y cada tipo de error. Las respuestas sin sesión y con modelo no disponible se capturan de la CLI real; la de cuota agotada, de su documentación o de un caso real cuando ocurra.
- [x] 4.5 Crear `src/core/reviewers/isolation.ts` según D6; verificar con CLI falsas que leen fuera, que reciben las instrucciones, que no leen lo permitido, que pueden escribir y que ni siquiera intentan lo prohibido; comprobar que solo se reutiliza un resultado superado, y ejecutarla una vez con Claude real.
- [x] 4.6 Crear `src/core/round.ts`: cola en el orden de EGM, paralelismo, reintento, cancelación, guardado parcial y reanudación; verificar con revisores falsos el orden de EGM, el máximo de tres a la vez, un revisor fallido, la cuota agotada sin reintento, el cierre a mitad, la continuación con el perfil original aunque cambie el guardado, el inicio con un agente trabajando y el plan modificado durante la ronda.
- [x] 4.7 Conectar `reviewer.check`, `review.start`, `review.cancel` y `review.resume` con el proceso del plugin, incluidas la notificación final, la limpieza al desactivar y la recuperación al arrancar de D5; verificar con tests que la petición responde al empezar, que no quedan procesos al desactivar y que, tras matar el proceso del plugin, el siguiente arranque termina los revisores huérfanos.
- [x] 4.8 Añadir al panel la elección de modo con el número de revisores, el perfil de la ronda, el resultado de la prueba de aislamiento, el progreso, el resumen de comprensión, los hallazgos y la convergencia; verificar con escenarios de ronda en curso, incompleta, interrumpida, limpia y de versión anterior.
- [x] 4.9 Ejecutar una revisión Rápida y una Completa reales sobre este mismo cambio; verificar que terminan, que las citas verificadas existen y anotar en el README duración y uso medidos.

## 5. Decisión, corrección y aprobación

- [x] 5.1 Implementar `finding.decide` y sus controles en el panel, con motivo obligatorio y deshacer; verificar con tests cada escenario de «Decidir hallazgos», «Descartes que se conservan» y «Hallazgos aceptados sin corregir».
- [x] 5.2 Crear `prompts/fix.md` e implementar `change.fix` con `accepted.md`; verificar con tests los casos de redactor disponible (con `enter: true`), ocupado en cada uno de sus tres estados y cerrado, implementador trabajando, un perfil distinto del redactor, los bloqueantes automáticos incluidos en el encargo, las ediciones limitadas a los artefactos del cambio, el envío en una sola línea y el bloqueo durante una ronda.
- [x] 5.3 Implementar `plan.approve` con la repetición de las comprobaciones y la confirmación de versión sin revisar; verificar con tests cada escenario de «Aprobar el plan» y «Aprobación ligada al contenido».
- [x] 5.4 Mostrar qué archivos cambiaron desde la aprobación y desde la última ronda; verificar con un escenario del panel.

## 6. Implementación y archivado

- [x] 6.1 Crear `prompts/implement.md` e implementar `change.implement`; verificar con tests que se niega sin aprobación vigente, que se niega si el redactor está trabajando, que retoma tareas pendientes que no reutiliza la terminal del redactor y que usa el perfil de Implementar.
- [x] 6.2 Implementar `change.archive` con sus condiciones, la confirmación y los totales; verificar con tests cada escenario de `change-archiving` que un cambio nuevo con el mismo nombre no hereda registro, y con la CLI real en un repositorio temporal.
- [x] 6.3 Recorrer el ciclo completo en un repositorio de prueba dentro de Orca, de crear a archivar, redactando con Claude e implementando con Codex; verificar que el código cumple el plan, que la especificación vigente se actualiza y que el plugin no crea commits.

## 7. Drift

- [x] 7.1 Crear `prompts/drift.md` y `src/core/drift.ts` con el esquema, la comprobación de citas del código, el fallo de revisores y la caducidad de D9; verificar con tests que `vendor-egm.mjs` añade a `NOTICE` la mención de `prompts/drift.md` y cada escenario de «Diferencias con evidencia» y «Resultados que caducan».
- [x] 7.2 Implementar `drift.start`, `drift.get`, la notificación final y la pestaña Especificaciones, con selección de capacidades resultados por capacidad y el perfil de Comparar; verificar con un test de la notificación en el idioma guardado y con escenarios del panel sin diferencias, con diferencias, no comparada y desactualizada.
- [x] 7.3 Añadir la comparación de un cambio implementado y su recomendación antes de archivar; verificar con tests que usa las especificaciones del cambio y que no impide archivar.
- [x] 7.4 Admitir `differences` en `change.create` y su selección en el panel; verificar con tests que el encargo contiene solo las diferencias elegidas y sus evidencias.
- [x] 7.5 Comparar un repositorio de prueba con una desviación y una función ausente introducidas a propósito; verificar que se detectan ambas y que la capacidad correcta queda sin diferencias.

## 8. Codex y versión instalable

- [x] 8.1 Crear `src/core/reviewers/codex.ts` a partir del perfil de `harness-openspec`; verificar con una CLI falsa y ejecutando cinco veces la prueba de aislamiento con Codex real. Si alguna falla, dejar Codex desactivado, documentarlo en el README y dar la tarea por terminada.
- [x] 8.2 Completar el README con el ciclo de uso, los datos que salen del equipo, los límites y las capturas; verificar que cada afirmación corresponde a un escenario de las especificaciones.
- [x] 8.3 Ejecutar juntos `npm test`, `npm run typecheck`, `npm run typecheck:orca`, `orca plugin validate .`, `orca plugin test .` y `orca plugin check .`, e instalar el plugin desde la URL de Git en un perfil de Orca sin el plugin; verificar que carga y muestra los cambios de este repositorio.

## Workflow follow-up

- Decidir si se publica en el catálogo de Orca: exige repositorio público, el tema `orca-plugin` y una etiqueta de versión.
- Retirar la parte del parche que sobre cuando EGM publique su soporte de OpenSpec 2.x.
