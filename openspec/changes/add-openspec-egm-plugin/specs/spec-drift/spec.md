# Spec Delta

## Purpose

Detecta diferencias entre lo que dicen las especificaciones y lo que hace el código, para corregir uno u otras de forma deliberada.

## ADDED Requirements

### Requirement: Comparar con el código
La persona SHALL poder comparar con el código las especificaciones vigentes que elija, o las de un cambio implementado antes de archivarlo. La comparación SHALL usar revisores con el mismo aislamiento que las revisiones del plan y SHALL NOT modificar ningún archivo.

#### Scenario: Varias capacidades
- **WHEN** la persona elige tres capacidades
- **THEN** el panel indica que se ejecutarán tres revisores antes de empezar y muestra el resultado de cada una según termina

#### Scenario: Cambio implementado
- **WHEN** la persona compara un cambio listo para archivar
- **THEN** se comprueban los requisitos que ese cambio añade o modifica, y que los eliminados ya no estén en el código

### Requirement: Diferencias con evidencia
Cada diferencia SHALL indicar el requisito, si falta o se desvía, su prioridad, qué dice la especificación, qué hace el código y si conviene corregir el código o la especificación. Una desviación SHALL incluir una cita del código, que el plugin comprueba.

#### Scenario: Cita que no existe
- **WHEN** la cita de una desviación no está en el archivo indicado
- **THEN** la diferencia aparece como no verificada

#### Scenario: Sin diferencias
- **WHEN** el código cumple todos los requisitos de una capacidad
- **THEN** el panel lo indica con la fecha y el commit comparado

#### Scenario: Comparación fallida
- **WHEN** el revisor de una capacidad falla dos veces
- **THEN** la capacidad figura como no comparada, nunca como sin diferencias

### Requirement: Resultados que caducan
El panel SHALL marcar una comparación como desactualizada cuando cambian la especificación o el código después de hacerla.

#### Scenario: Commit posterior
- **WHEN** se crea un commit después de la comparación
- **THEN** el resultado sigue visible y marcado como desactualizado

### Requirement: Preparar la corrección
La persona SHALL poder elegir diferencias y crear con ellas un cambio nuevo, que sigue el ciclo normal de redacción, revisión y aprobación.

#### Scenario: Corregir la especificación
- **WHEN** la persona elige dos diferencias, un nombre de cambio y confirma
- **THEN** se abre un agente que redacta ese cambio con las diferencias y sus evidencias
