# Spec Delta

## Purpose

Muestra de un vistazo en qué punto está cada cambio de OpenSpec del espacio de trabajo enfocado y cuál es el siguiente paso.

## ADDED Requirements

### Requirement: Lista de cambios
El panel SHALL mostrar los cambios activos del espacio de trabajo enfocado con su nombre, su etapa, el progreso de sus tareas y los hallazgos pendientes de decidir.

#### Scenario: Cambiar de espacio de trabajo
- **WHEN** la persona enfoca otro espacio de trabajo local
- **THEN** el panel muestra los cambios de ese espacio y ninguno del anterior

#### Scenario: Sin cambios activos
- **WHEN** el proyecto no tiene cambios activos
- **THEN** el panel ofrece crear uno

#### Scenario: Archivo modificado fuera del plugin
- **WHEN** un agente o la persona modifica un archivo de un cambio con el panel abierto
- **THEN** la etapa y el progreso se actualizan en 5 segundos o menos, sin recargar el panel

### Requirement: Etapa deducida
El plugin SHALL deducir la etapa de cada cambio de los archivos, las rondas de revisión y la aprobación vigentes. Las etapas son: Redacción, Por revisar, Revisando, Por decidir, Por corregir, Por aprobar, Aprobado, Implementando y Listo para archivar.

#### Scenario: Plan incompleto
- **WHEN** falta alguno de los artefactos que OpenSpec exige para implementar
- **THEN** la etapa es Redacción

#### Scenario: Plan completo sin revisar
- **WHEN** el plan está completo y ninguna ronda corresponde a su contenido actual
- **THEN** la etapa es Por revisar

#### Scenario: Hallazgos aceptados
- **WHEN** todos los hallazgos verificados de la ronda vigente tienen decisión y al menos uno está aceptado
- **THEN** la etapa es Por corregir

#### Scenario: Tareas marcadas sin aprobación vigente
- **WHEN** hay tareas marcadas y el contenido del plan no coincide con el aprobado
- **THEN** la etapa es la que corresponde a su revisión y el panel avisa de que se está implementando sin aprobación vigente

### Requirement: Siguiente acción
El panel SHALL destacar como máximo una acción principal por cambio, la que corresponde a su etapa, y SHALL permitir abrir cualquiera de sus archivos en el editor de Orca.

#### Scenario: Cambio aprobado
- **WHEN** la etapa es Aprobado
- **THEN** la acción principal es Implementar

#### Scenario: Redacción interrumpida
- **WHEN** la etapa es Redacción y ningún agente del cambio está trabajando
- **THEN** la acción principal es continuar la redacción sobre los archivos existentes

#### Scenario: Acción en curso
- **WHEN** un agente del cambio está trabajando
- **THEN** la acción principal es ir a su terminal

### Requirement: Aviso de decisiones pendientes
La barra de estado SHALL mostrar cuántos cambios del espacio de trabajo enfocado esperan una decisión de la persona, es decir, los que están en Por decidir o Por aprobar. El plugin SHALL notificar cuando termine una ronda de revisión o una comparación con el código.

#### Scenario: Termina una ronda
- **WHEN** acaba una ronda con hallazgos sin decidir
- **THEN** la persona recibe una notificación con el nombre del cambio y el número de hallazgos, y la barra de estado lo cuenta

#### Scenario: Nada pendiente
- **WHEN** ningún cambio espera una decisión
- **THEN** el elemento de la barra de estado no muestra número

### Requirement: Idioma
La interfaz SHALL mostrarse en español cuando Orca está en español y en inglés en cualquier otro idioma. La barra de estado y las notificaciones SHALL usar el último idioma conocido por el panel, e inglés hasta que el panel se abra por primera vez.

#### Scenario: Orca en francés
- **WHEN** el idioma de Orca es francés
- **THEN** el panel se muestra en inglés
