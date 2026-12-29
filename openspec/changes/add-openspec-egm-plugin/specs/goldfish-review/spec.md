# Spec Delta

## Purpose

Somete el plan de un cambio a revisores sin contexto previo y de solo lectura, y entrega hallazgos comprobables para que una persona decida.

## ADDED Requirements

### Requirement: Modos de revisión
La persona SHALL poder lanzar una revisión Rápida (comprensión y diseño) o Completa (todas las etapas de EGM aplicables a OpenSpec). Antes de empezar, el panel SHALL indicar cuántos revisores se ejecutarán y con qué CLI, modelo y esfuerzo.

#### Scenario: Revisión completa
- **WHEN** la persona lanza una revisión Completa
- **THEN** los revisores empiezan en el orden de EGM: visión general, comprensión, crítica y preparación para implementar

#### Scenario: Plan incompleto
- **WHEN** el cambio está en etapa Redacción
- **THEN** no se puede lanzar una revisión y el panel indica qué artefacto falta

### Requirement: Aislamiento de los revisores
Cada revisor SHALL ejecutarse en un proceso nuevo, sin la conversación, las instrucciones de agente del repositorio, las skills ni los servidores MCP de la persona. SHALL trabajar sobre una copia de solo lectura, sin poder escribir en ella, usar la red ni leer fuera. Si la CLI necesita ejecutar comandos para leer, esos comandos SHALL tener los mismos límites.

#### Scenario: Instrucciones del repositorio
- **WHEN** el repositorio tiene un `CLAUDE.md` con instrucciones para los agentes
- **THEN** ningún revisor las recibe

#### Scenario: Archivos de entorno
- **WHEN** el repositorio contiene archivos `.env`, claves privadas o archivos de credenciales con nombres habituales
- **THEN** no están en la copia que leen los revisores

#### Scenario: Prueba de comprensión
- **WHEN** se ejecuta el revisor de comprensión
- **THEN** solo dispone del plan y de las especificaciones vigentes que modifica, sin el código

### Requirement: Admisión de una CLI revisora
El plugin SHALL ofrecer una CLI como revisora solo si, con la versión instalada, supera una prueba que comprueba que lee la copia, que no puede leer fuera de ella, escribir en ella ni usar la red, y que no recibe las instrucciones del repositorio.

#### Scenario: La CLI no supera la prueba
- **WHEN** la versión instalada de Codex no supera la prueba
- **THEN** Codex no se puede usar como revisor y el panel indica qué comprobación falló

#### Scenario: Prueba no concluyente
- **WHEN** no consta que la CLI intentara leer fuera de la copia y se le denegara, o que no pueda escribir ni usar la red
- **THEN** la CLI no se admite y el panel permite repetir la prueba

#### Scenario: Se actualiza la CLI
- **WHEN** cambia la versión de la CLI elegida
- **THEN** la prueba se repite antes de la siguiente ronda

### Requirement: Hallazgos verificables
Cada hallazgo de un revisor SHALL incluir gravedad (bloqueante, importante o menor), revisor, archivo, cita literal, problema y propuesta. El plugin SHALL comprobar que la cita existe en el plan y SHALL marcar como no verificado el hallazgo cuya cita no aparezca.

#### Scenario: Cita inventada
- **WHEN** un revisor informa de un bloqueante con una cita que no está en el plan
- **THEN** el hallazgo aparece como no verificado y no impide aprobar, salvo que la persona lo acepte

#### Scenario: Cita con distintos saltos de línea
- **WHEN** la cita coincide con el plan salvo en espacios y saltos de línea
- **THEN** el hallazgo se considera verificado

### Requirement: Comprobaciones automáticas
Cada ronda SHALL incluir la validación de OpenSpec, la correspondencia entre las capacidades de la propuesta y sus especificaciones, la existencia de los requisitos vigentes que el cambio modifica, elimina o renombra, y que haya al menos una tarea.

#### Scenario: Requisito modificado que no existe
- **WHEN** el cambio modifica un requisito que no está en la especificación vigente
- **THEN** la ronda incluye un hallazgo bloqueante automático

#### Scenario: Otro cambio toca la misma capacidad
- **WHEN** otro cambio activo tiene una especificación para la misma capacidad
- **THEN** la ronda incluye un hallazgo menor que nombra ese cambio

### Requirement: Revisores que fallan
Un revisor que supere su tiempo, responda con un formato no válido o falle por una causa pasajera SHALL reintentarse una vez. Un revisor sin resultado SHALL figurar como no ejecutado, nunca como revisor sin hallazgos.

#### Scenario: Respuesta no válida dos veces
- **WHEN** un revisor responde dos veces con un formato no válido
- **THEN** la ronda termina como incompleta, conserva los hallazgos de los demás y permite repetir solo ese revisor

#### Scenario: Cuota agotada
- **WHEN** un revisor falla porque la cuenta no tiene sesión o agotó su cuota
- **THEN** no se reintenta ni se lanzan más revisores, y el panel explica la causa y permite continuar después

### Requirement: Repositorios grandes
Si el repositorio supera el tamaño que el plugin puede copiar, el plugin SHALL NOT iniciar revisiones ni comparaciones con el código, y el panel SHALL explicar el límite.

#### Scenario: Repositorio por encima del límite
- **WHEN** la persona lanza una revisión en un repositorio con más archivos de los admitidos
- **THEN** no se ejecuta ningún revisor y el panel indica el límite superado

### Requirement: Interrupción y reanudación
La persona SHALL poder cancelar una ronda. Si el plugin o Orca se cierran durante una ronda, el plugin SHALL conservar los resultados ya obtenidos y SHALL permitir ejecutar solo los revisores que faltan, si el plan no ha cambiado.

#### Scenario: Orca se cierra a mitad
- **WHEN** Orca se cierra con dos de ocho revisores terminados y se vuelve a abrir
- **THEN** la ronda aparece como interrumpida y Continuar ejecuta los seis restantes, con el mismo modelo con el que empezó

#### Scenario: Procesos huérfanos
- **WHEN** Orca se cierra a la fuerza con revisores en marcha y se vuelve a abrir
- **THEN** el plugin termina esos procesos antes de permitir continuar la ronda

#### Scenario: Cancelar
- **WHEN** la persona cancela una ronda
- **THEN** no queda ningún proceso revisor en marcha

#### Scenario: El plan cambia durante la ronda
- **WHEN** el plan se modifica con una ronda en curso
- **THEN** la ronda termina sobre la copia original y sus hallazgos se muestran como de una versión anterior

### Requirement: Convergencia
El panel SHALL indicar si una ronda es limpia, es decir, con todos sus revisores terminados y sin bloqueantes ni importantes verificados que no estén descartados. SHALL indicar que el plan converge tras dos rondas limpias seguidas en modo Completa, y SHALL sugerir replantearlo tras cinco rondas en ese modo sin converger.

#### Scenario: Una ronda limpia
- **WHEN** la última ronda Completa es limpia y la anterior no lo era
- **THEN** el panel muestra una de dos rondas limpias y permite aprobar igualmente
