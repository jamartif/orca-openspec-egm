# Spec Delta

## Purpose

Ensures that the plugin works with the installed OpenSpec version as long as it responds as expected, and that it stops with a useful explanation when it does not.

## ADDED Requirements

### Requirement: Locate OpenSpec
The plugin SHALL use the OpenSpec path given in the settings and, if empty, the first one it finds in the `PATH` and in the usual install folders. It SHALL reject an executable located inside the repository.

#### Scenario: OpenSpec installed outside Orca's PATH
- **WHEN** Orca is opened from the Finder and `openspec` is in `/opt/homebrew/bin`
- **THEN** the plugin finds it without the person configuring anything

#### Scenario: OpenSpec not installed
- **WHEN** no valid executable is found
- **THEN** the panel says how to install it and offers to check again

#### Scenario: Executable inside the repository
- **WHEN** the only `openspec` available, once symlinks are resolved, is inside the repository
- **THEN** the plugin does not run it and explains why

### Requirement: Compatibility by behavior
The plugin SHALL decide whether it supports an OpenSpec version `2.0.0` or later by checking that its responses contain the fields it uses, and not by a version cap. It SHALL reject versions earlier than `2.0.0`.

#### Scenario: 2.x version newer than those tested
- **WHEN** a 2.x version later than the last tested one is installed and its responses have the expected fields
- **THEN** all actions work, without warnings

#### Scenario: New major version that responds the same
- **WHEN** version 3.0.0 is installed and its responses have the expected fields
- **THEN** the actions work and the panel warns that this version has not been tested

#### Scenario: Incompatible response
- **WHEN** a field the plugin needs is missing
- **THEN** the actions that depend on it are disabled and the panel shows the version, the command and the missing field

#### Scenario: 1.x version
- **WHEN** version 1.6.0 is installed
- **THEN** the panel asks to update OpenSpec and shows the command

### Requirement: Unsupported configurations
Before running any OpenSpec command on a project, the plugin SHALL check its configuration and SHALL stop if it declares `presets`, `store` or a schema other than the `spec-driven` one OpenSpec ships, or if it cannot interpret it safely.

#### Scenario: Project with presets
- **WHEN** `openspec/config.yaml` declares `presets`
- **THEN** the plugin does not run OpenSpec in that project and explains that presets can download remote content and are not supported

#### Scenario: Configuration modified later
- **WHEN** a branch switch adds `presets` to a project the plugin had already admitted
- **THEN** the plugin runs no other OpenSpec command in it

#### Scenario: Overridden schema
- **WHEN** the repository defines its own `openspec/schemas/spec-driven`
- **THEN** the plugin disables its actions in that project and explains why

#### Scenario: Unreadable configuration
- **WHEN** `openspec/config.yaml` uses a syntax the plugin cannot interpret safely
- **THEN** the plugin does not run OpenSpec and names the file and the line

### Requirement: Changes without specs
The plugin SHALL support changes that declare they do not modify specs with `skip_specs: true`.

#### Scenario: Refactoring without behavior changes
- **WHEN** a change declares `skip_specs: true` and has a proposal, design and tasks
- **THEN** it can be reviewed, approved, implemented and archived like the others

### Requirement: Supported workspaces
The plugin SHALL offer actions only in local Git repositories, on macOS and Linux, and SHALL explain in the panel why it does not offer them elsewhere.

#### Scenario: SSH workspace
- **WHEN** the focused workspace is on an SSH server
- **THEN** the panel says that only local workspaces are supported and runs no command

#### Scenario: Windows
- **WHEN** Orca runs on Windows
- **THEN** the panel says that only macOS and Linux are supported and runs no command

#### Scenario: Repository without OpenSpec
- **WHEN** the local repository has no `openspec/` folder
- **THEN** the panel offers to open a terminal with `openspec init` and creates nothing on its own
