# Spec Delta

## Purpose

Define cómo los agentes visibles de Orca (el Elephant, que conserva el contexto) redactan, corrigen e implementan un cambio siguiendo EGM y OpenSpec.

## ADDED Requirements

### Requirement: Crear un cambio
La persona SHALL poder crear un cambio indicando un nombre y qué quiere conseguir. El plugin SHALL abrir un agente en el espacio de trabajo enfocado, con el encargo de redactar los artefactos según la guía de EGM incluida en el plugin.

#### Scenario: Creación
- **WHEN** la persona escribe `add-login` y una descripción, y confirma
- **THEN** se abre un agente visible que redacta el cambio `add-login` y pide aprobación en cada artefacto

#### Scenario: Nombre no válido o repetido
- **WHEN** el nombre no es kebab-case, es `archive` o ya existe como cambio activo
- **THEN** el panel lo explica y no lanza ningún agente

#### Scenario: OpenSpec 2.x sin EGM instalado
- **WHEN** la persona tiene OpenSpec 2.5.0 y no tiene EGM instalado
- **THEN** el agente redacta el cambio sin detenerse por la versión de OpenSpec

### Requirement: Corregir hallazgos aceptados
La persona SHALL poder enviar los hallazgos aceptados al agente que redactó el cambio. Si ese agente ya no está disponible, el plugin SHALL abrir uno nuevo. El encargo SHALL limitar las ediciones a los artefactos de ese cambio.

#### Scenario: El redactor sigue disponible
- **WHEN** la terminal del redactor sigue abierta, su agente ha terminado su turno y usa el modelo elegido para Corregir
- **THEN** el encargo se envía a esa terminal

#### Scenario: Corregir con otro modelo
- **WHEN** el agente, el modelo o el esfuerzo elegidos para Corregir no son los del redactor
- **THEN** el panel avisa de que el agente nuevo no conocerá la conversación anterior y, al confirmar, lo abre con los hallazgos aceptados y las rutas del plan

#### Scenario: El redactor está ocupado
- **WHEN** el agente está trabajando o espera una respuesta de la persona
- **THEN** no se envía nada y el panel ofrece ir a su terminal

#### Scenario: El redactor ya no existe
- **WHEN** la terminal del redactor se cerró
- **THEN** se abre un agente nuevo con los hallazgos aceptados y las rutas del plan

### Requirement: Implementar un cambio aprobado
El plugin SHALL ofrecer implementar solo cuando la aprobación corresponde al contenido actual del plan. SHALL abrir un agente nuevo en el mismo espacio de trabajo, distinto del redactor.

#### Scenario: Plan modificado tras aprobar
- **WHEN** el plan cambia después de aprobarse y la persona intenta implementarlo
- **THEN** no se lanza ningún agente y el panel pide revisar o aprobar la versión actual

#### Scenario: Retomar una implementación
- **WHEN** hay tareas pendientes y el agente que implementaba ya no está disponible
- **THEN** la persona puede lanzar otro que continúa con las tareas sin marcar

### Requirement: Un encargo cada vez
El plugin SHALL impedir que dos encargos lanzados por él trabajen a la vez sobre el mismo cambio, y SHALL impedir lanzar un encargo de redacción o corrección mientras se revisa ese cambio.

#### Scenario: Doble pulsación
- **WHEN** la persona pulsa dos veces seguidas Implementar
- **THEN** se abre un solo agente

#### Scenario: Revisar mientras se redacta
- **WHEN** el redactor está trabajando y la persona pide revisar el cambio
- **THEN** no empieza ninguna ronda y el panel ofrece ir a su terminal

#### Scenario: Otro agente del cambio trabajando
- **WHEN** el implementador está trabajando y la persona pide corregir el plan
- **THEN** no se lanza ni se envía ningún encargo y el panel ofrece ir a la terminal del implementador

#### Scenario: Corregir durante una ronda
- **WHEN** hay una ronda en curso sobre el cambio
- **THEN** la acción de corregir está desactivada y el panel indica el motivo
