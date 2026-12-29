# Proposal

## Why

El catálogo de Orca ya tiene seis plugins que muestran o lanzan cambios de OpenSpec, pero ninguno revisa el plan antes de programarlo. EGM (Elephant-Goldfish Model, de Google) hace esa revisión con agentes sin contexto previo, pero su versión publicada (0.2.0) se detiene con OpenSpec 2.x solo porque fija un tope de versión (`< 2.0.0`). Este plugin une las dos cosas dentro de Orca: el plan se redacta, se revisa con revisores frescos, lo aprueba una persona y después se implementa, se archiva y se compara con el código.

La incompatibilidad es solo ese tope. Con el tope ampliado a `< 3.0.0`, los 11 tests de formato de EGM, que ejecutan la CLI real, pasan con OpenSpec 2.4.2 y 2.5.0.

## What Changes

- Nuevo plugin de Orca con un panel en la barra lateral derecha y un elemento en la barra de estado. El panel sigue al espacio de trabajo enfocado, y está en español o inglés según el idioma de Orca.
- Comprobación de OpenSpec por comportamiento y no por número de versión: el plugin funciona con cualquier 2.x que responda como espera, y con versiones mayores avisa en vez de bloquear.
- Creación de cambios con un agente visible de Orca (el «Elephant») que sigue la guía de redacción de EGM, incluida en el plugin y adaptada a OpenSpec 2.x. No hace falta instalar EGM.
- Revisión Goldfish ejecutada por el propio plugin: procesos sin terminal y de solo lectura que devuelven hallazgos con cita literal comprobada.
- Elección de agente, modelo y esfuerzo para cada fase (redactar, corregir, revisar, implementar y comparar), con la opción de cambiarlos en una ejecución concreta.
- Decisión humana de cada hallazgo y aprobación ligada al contenido exacto del plan: si el plan cambia, la aprobación deja de valer.
- Implementación con un agente visible, archivado con la CLI de OpenSpec y comparación entre especificaciones y código (drift).

Fuera de esta versión: pull requests, tareas de Jira o Azure DevOps, Windows, espacios de trabajo por SSH o WSL, esquemas de OpenSpec distintos de `spec-driven`, `presets` y `stores`, y revisión del código implementado más allá del drift.

## Capabilities

### New Capabilities

- `openspec-compat`: detección de OpenSpec, comprobación de que responde como el plugin espera y protecciones ante configuraciones no admitidas.
- `change-tracking`: lista de cambios del espacio de trabajo, su etapa y su siguiente acción.
- `elephant-sessions`: agentes visibles que redactan, corrigen e implementan un cambio.
- `model-selection`: agente, modelo y esfuerzo de cada fase.
- `goldfish-review`: rondas de revisión con revisores aislados, comprobaciones automáticas y hallazgos verificables.
- `plan-approval`: decisión sobre los hallazgos y aprobación del plan ligada a su contenido.
- `change-archiving`: archivado de un cambio terminado.
- `spec-drift`: comparación entre las especificaciones y el código.

### Modified Capabilities

Ninguna. El repositorio no tiene especificaciones previas.

## Impact

- **Repositorio**: hoy solo tiene un README y un icono. Se añaden el manifiesto `orca-plugin.json`, el código en `src/`, los textos de EGM en `vendor/egm/` y la integración continua.
- **Dependencias en ejecución**: Orca 1.4.326 o posterior, Git, OpenSpec 2.x y Claude Code con sesión iniciada. Codex es opcional y se activa solo si supera la prueba de aislamiento.
- **Permisos que pedirá a la persona**: leer y abrir espacios de trabajo, leer el estado de los agentes, lanzar agentes, escribir en terminales, mostrar notificaciones, y almacenamiento y ajustes propios. Al ser `trusted-worker`, el plugin se ejecuta con el acceso de su usuario.
- **Datos y coste**: cada fase usa el proveedor y la cuota del agente elegido para ella. Las revisiones envían el plan y, en algunos casos, código del proyecto a ese proveedor.
- **Licencias**: EGM es Apache-2.0. Se incluyen su licencia y un aviso de los archivos modificados.
