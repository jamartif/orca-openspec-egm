# Spec Delta

## Purpose

Cierra un cambio terminado incorporando sus especificaciones a las vigentes, solo cuando el trabajo aprobado está completo.

## ADDED Requirements

### Requirement: Condiciones para archivar
El plugin SHALL ofrecer archivar cuando todas las tareas están marcadas, la aprobación está vigente y las comprobaciones automáticas, repetidas en ese momento, no dan bloqueantes.

#### Scenario: Tareas pendientes
- **WHEN** queda una tarea sin marcar
- **THEN** no se puede archivar desde el plugin y el panel indica cuántas quedan

#### Scenario: Sin comparación con el código
- **WHEN** el cambio cumple las condiciones y no se ha comparado con el código
- **THEN** el panel recomienda hacerlo antes, sin impedir archivar

### Requirement: Archivar con confirmación
El plugin SHALL pedir confirmación nombrando el cambio y las especificaciones que se modificarán, y SHALL archivar con la CLI de OpenSpec. SHALL NOT crear commits. Tras archivar, SHALL borrar el registro local de rondas, decisiones y aprobación de ese cambio, y SHALL decirlo en la confirmación.

#### Scenario: Archivado correcto
- **WHEN** la persona confirma
- **THEN** el cambio desaparece de la lista y el panel muestra cuántos requisitos se añadieron, modificaron, eliminaron y renombraron

#### Scenario: OpenSpec rechaza el archivado
- **WHEN** la CLI devuelve un error
- **THEN** el panel muestra su mensaje y el cambio sigue activo

#### Scenario: Agente trabajando
- **WHEN** un agente lanzado por el plugin sigue trabajando en el cambio
- **THEN** no se puede archivar hasta que termine
