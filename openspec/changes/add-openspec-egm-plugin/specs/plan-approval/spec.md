# Spec Delta

## Purpose

Deja en manos de una persona la decisión sobre cada hallazgo y sobre el plan, y asegura que lo que se implementa es exactamente lo aprobado.

## ADDED Requirements

### Requirement: Decidir hallazgos
La persona SHALL poder aceptar o descartar cada hallazgo, y deshacer la decisión mientras el plan no cambie. Descartar un hallazgo bloqueante o importante SHALL exigir un motivo.

#### Scenario: Descartar un bloqueante
- **WHEN** la persona descarta un bloqueante de un revisor sin escribir un motivo
- **THEN** el panel pide el motivo y no guarda la decisión

#### Scenario: Bloqueante automático
- **WHEN** el hallazgo es un bloqueante de las comprobaciones automáticas
- **THEN** no se puede descartar y se incluye en el siguiente encargo de corrección

#### Scenario: Ronda posterior más corta
- **WHEN** una ronda Completa deja un bloqueante sin decidir y después termina una Rápida sobre la misma versión sin señalarlo
- **THEN** el bloqueante sigue pendiente

### Requirement: Descartes que se conservan
Un hallazgo descartado SHALL seguir descartado en rondas posteriores cuando se repita sobre la misma cita del mismo archivo, con una gravedad igual o menor y señalado por los mismos revisores o por parte de ellos.

#### Scenario: Hallazgo repetido
- **WHEN** en una ronda posterior el mismo revisor repite un hallazgo descartado, con la misma cita y gravedad
- **THEN** aparece como ya descartado, con su motivo, y no cuenta como pendiente

#### Scenario: Misma cita con más gravedad
- **WHEN** una ronda posterior señala como bloqueante una cita descartada antes como menor
- **THEN** el hallazgo queda pendiente y muestra el motivo del descarte anterior

#### Scenario: Otro revisor señala la misma cita
- **WHEN** un revisor distinto señala una cita descartada antes
- **THEN** el hallazgo queda pendiente y muestra el motivo del descarte anterior

#### Scenario: El texto citado cambió
- **WHEN** el texto citado se modificó y un revisor señala el texto nuevo
- **THEN** el hallazgo aparece como nuevo

### Requirement: Hallazgos aceptados sin corregir
Un hallazgo aceptado SHALL seguir por corregir mientras su cita permanezca en el plan, aunque cambien otras partes, hasta que la persona lo descarte o el mismo revisor, en una ronda terminada sobre la versión actual, deje de señalarlo.

#### Scenario: Edición ajena
- **WHEN** el plan cambia en una línea distinta de la citada por un hallazgo aceptado
- **THEN** el hallazgo sigue por corregir e impide aprobar

#### Scenario: Hallazgo aceptado sin cita verificada
- **WHEN** la persona acepta un hallazgo no verificado y después cambia el plan
- **THEN** el hallazgo sigue por corregir hasta que se descarte o el mismo revisor deje de señalarlo

#### Scenario: Texto corregido
- **WHEN** el texto citado por un hallazgo aceptado ya no está en el plan
- **THEN** el hallazgo deja de estar por corregir y la versión nueva queda por revisar

### Requirement: Aprobar el plan
La persona SHALL poder aprobar un plan completo cuando no quedan hallazgos verificados sin decidir ni hallazgos aceptados sin corregir, y las comprobaciones automáticas, repetidas en ese momento, no dan bloqueantes. Ningún agente SHALL poder aprobar mediante el plugin.

#### Scenario: Plan revisado
- **WHEN** todos los hallazgos verificados de la ronda vigente están descartados y la persona aprueba
- **THEN** la etapa pasa a Aprobado y queda registrado el modo de revisión y la fecha

#### Scenario: Versión sin revisar
- **WHEN** la versión actual no tiene ninguna ronda terminada y la persona elige aprobar
- **THEN** el panel avisa de que nadie ha revisado esa versión, pide confirmación y lo deja registrado

#### Scenario: Validación fallida
- **WHEN** la validación de OpenSpec falla al aprobar
- **THEN** el plan no se aprueba y el panel muestra el error

### Requirement: Aprobación ligada al contenido
La aprobación SHALL valer solo para el contenido exacto del plan aprobado. Marcar o desmarcar tareas SHALL NOT invalidarla.

#### Scenario: Cambia un requisito
- **WHEN** alguien edita una especificación del cambio después de aprobarlo
- **THEN** la etapa deja de ser Aprobado y el panel indica qué archivos cambiaron

#### Scenario: Nueva revisión de un plan aprobado
- **WHEN** la persona lanza otra ronda o cambia una decisión sobre un plan aprobado, y confirma el aviso
- **THEN** la aprobación se retira y hay que aprobar de nuevo

#### Scenario: La especificación vigente cambia después de aprobar
- **WHEN** se elimina de la especificación vigente un requisito que el plan aprobado modifica
- **THEN** la etapa pasa a Por corregir, no se puede implementar ni archivar, y el panel muestra el motivo

#### Scenario: Se completa una tarea
- **WHEN** el agente marca una tarea como hecha
- **THEN** la aprobación sigue vigente

### Requirement: Registro local
El plugin SHALL guardar rondas, decisiones y aprobaciones fuera de los archivos versionados y de `openspec/`, por separado para cada árbol de trabajo.

#### Scenario: Estado de Git
- **WHEN** termina una ronda y la persona consulta `git status`
- **THEN** no aparece ningún archivo creado por el plugin

#### Scenario: Registro dañado
- **WHEN** un archivo del registro no se puede leer
- **THEN** el cambio se trata como no revisado ni aprobado, el panel lo avisa y el archivo dañado se conserva
