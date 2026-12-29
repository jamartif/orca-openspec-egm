# Spec Delta

## Purpose

Permite elegir con qué agente, modelo y nivel de esfuerzo se hace cada fase del ciclo, para poder redactar con uno, revisar con otro y desarrollar con un tercero.

## ADDED Requirements

### Requirement: Modelo por fase
La persona SHALL poder elegir agente, modelo y esfuerzo para cada fase: Redactar, Corregir, Revisar, Implementar y Comparar. La elección SHALL conservarse para todos los proyectos y sesiones.

#### Scenario: Redactar con uno y desarrollar con otro
- **WHEN** la persona elige Claude con Opus para Redactar y Codex con esfuerzo alto para Implementar
- **THEN** cada fase abre su agente con el modelo y el esfuerzo elegidos

#### Scenario: Sin elegir nada
- **WHEN** la persona no ha cambiado ninguna fase
- **THEN** Redactar e Implementar usan Claude con su modelo por defecto, Revisar usa Claude con Sonnet, Corregir usa lo mismo que Redactar y Comparar lo mismo que Revisar

#### Scenario: Reinicio
- **WHEN** Orca se cierra y se vuelve a abrir
- **THEN** cada fase conserva su elección

### Requirement: Opciones disponibles
El panel SHALL ofrecer los agentes instalados y los modelos y esfuerzos que Orca informa para cada uno. En Revisar y Comparar SHALL ofrecer solo las CLI revisoras admitidas.

#### Scenario: Agente sin lista de modelos
- **WHEN** Orca no puede listar los modelos de un agente
- **THEN** el panel ofrece su modelo por defecto y escribir el identificador de otro

#### Scenario: Modelo sin niveles de esfuerzo
- **WHEN** el modelo elegido no informa de niveles de esfuerzo
- **THEN** el panel no ofrece elegir esfuerzo

#### Scenario: Revisar con un agente no admitido
- **WHEN** la persona configura Revisar y tiene instalado OpenCode
- **THEN** OpenCode no aparece y el panel explica que los revisores necesitan una CLI con aislamiento comprobado

### Requirement: Cambio para una sola ejecución
Antes de lanzar una fase, el panel SHALL mostrar el agente, el modelo y el esfuerzo que se usarán, y SHALL permitir cambiarlos solo para esa ejecución.

#### Scenario: Implementar una vez con otro modelo
- **WHEN** la persona cambia el modelo junto al botón Implementar y lo pulsa
- **THEN** ese agente usa el modelo indicado y la elección guardada no cambia

### Requirement: Modelo que ya no existe
El plugin SHALL NOT sustituir por su cuenta un agente o modelo elegido que ya no está disponible.

#### Scenario: Modelo retirado
- **WHEN** el modelo guardado para Implementar ya no figura entre los que informa Orca
- **THEN** no se lanza el agente y el panel pide elegir otro

### Requirement: Constancia del modelo usado
El plugin SHALL guardar y mostrar con qué agente, modelo y esfuerzo se hizo cada ronda, cada comparación y cada encargo.

#### Scenario: Consultar una ronda anterior
- **WHEN** la persona abre una ronda hecha con otro modelo
- **THEN** el panel muestra el modelo de esa ronda y no el elegido ahora
