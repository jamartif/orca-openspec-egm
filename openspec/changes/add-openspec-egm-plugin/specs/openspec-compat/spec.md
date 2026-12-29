# Spec Delta

## Purpose

Garantiza que el plugin trabaja con la versión de OpenSpec instalada mientras responda como se espera, y que se detiene con una explicación útil cuando no es así.

## ADDED Requirements

### Requirement: Localizar OpenSpec
El plugin SHALL usar la ruta de OpenSpec indicada en los ajustes y, si está vacía, la primera que encuentre en el `PATH` y en las carpetas habituales de instalación. SHALL rechazar un ejecutable situado dentro del repositorio.

#### Scenario: OpenSpec instalado fuera del PATH de Orca
- **WHEN** Orca se abre desde el Finder y `openspec` está en `/opt/homebrew/bin`
- **THEN** el plugin lo encuentra sin que la persona configure nada

#### Scenario: OpenSpec no instalado
- **WHEN** no se encuentra ningún ejecutable válido
- **THEN** el panel indica cómo instalarlo y ofrece volver a comprobar

#### Scenario: Ejecutable dentro del repositorio
- **WHEN** el único `openspec` disponible, una vez resueltos los enlaces simbólicos, está dentro del repositorio
- **THEN** el plugin no lo ejecuta y explica el motivo

### Requirement: Compatibilidad por comportamiento
El plugin SHALL decidir si admite una versión de OpenSpec `2.0.0` o posterior comprobando que sus respuestas contienen los campos que usa, y no por un tope de versión. SHALL rechazar las versiones anteriores a `2.0.0`.

#### Scenario: Versión 2.x más nueva que las probadas
- **WHEN** está instalada una versión 2.x posterior a la última probada y sus respuestas tienen los campos esperados
- **THEN** todas las acciones funcionan, sin avisos

#### Scenario: Versión mayor nueva que responde igual
- **WHEN** está instalada la versión 3.0.0 y sus respuestas tienen los campos esperados
- **THEN** las acciones funcionan y el panel avisa de que esa versión no se ha probado

#### Scenario: Respuesta incompatible
- **WHEN** falta un campo que el plugin necesita
- **THEN** se desactivan las acciones que dependen de él y el panel muestra la versión, el comando y el campo que falta

#### Scenario: Versión 1.x
- **WHEN** está instalada la versión 1.6.0
- **THEN** el panel pide actualizar OpenSpec y muestra el comando

### Requirement: Configuraciones no admitidas
Antes de ejecutar cualquier comando de OpenSpec sobre un proyecto, el plugin SHALL comprobar su configuración y SHALL detenerse si declara `presets`, `store` o un esquema distinto del `spec-driven` que incluye OpenSpec, o si no puede interpretarla con seguridad.

#### Scenario: Proyecto con presets
- **WHEN** `openspec/config.yaml` declara `presets`
- **THEN** el plugin no ejecuta OpenSpec en ese proyecto y explica que los presets pueden descargar contenido remoto y no se admiten

#### Scenario: Configuración modificada después
- **WHEN** un cambio de rama añade `presets` a un proyecto que el plugin ya había admitido
- **THEN** el plugin no ejecuta ningún otro comando de OpenSpec en él

#### Scenario: Esquema suplantado
- **WHEN** el repositorio define su propio `openspec/schemas/spec-driven`
- **THEN** el plugin desactiva sus acciones en ese proyecto y explica el motivo

#### Scenario: Configuración ilegible
- **WHEN** `openspec/config.yaml` usa una sintaxis que el plugin no interpreta con seguridad
- **THEN** el plugin no ejecuta OpenSpec y nombra el archivo y la línea

### Requirement: Cambios sin especificaciones
El plugin SHALL admitir los cambios que declaran no modificar especificaciones con `skip_specs: true`.

#### Scenario: Refactorización sin cambios de comportamiento
- **WHEN** un cambio declara `skip_specs: true` y tiene propuesta, diseño y tareas
- **THEN** se puede revisar, aprobar, implementar y archivar como los demás

### Requirement: Espacios de trabajo admitidos
El plugin SHALL ofrecer acciones solo en repositorios Git locales, en macOS y Linux, y SHALL explicar en el panel por qué no las ofrece en los demás.

#### Scenario: Espacio de trabajo por SSH
- **WHEN** el espacio de trabajo enfocado está en un servidor SSH
- **THEN** el panel indica que solo se admiten espacios locales y no ejecuta ningún comando

#### Scenario: Windows
- **WHEN** Orca se ejecuta en Windows
- **THEN** el panel indica que solo se admiten macOS y Linux y no ejecuta ningún comando

#### Scenario: Repositorio sin OpenSpec
- **WHEN** el repositorio local no tiene carpeta `openspec/`
- **THEN** el panel ofrece abrir una terminal con `openspec init` y no crea nada por su cuenta
