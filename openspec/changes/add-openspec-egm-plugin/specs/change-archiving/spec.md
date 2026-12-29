# Spec Delta

## Purpose

Closes a finished change by merging its specs into the current ones, only when the approved work is complete.

## ADDED Requirements

### Requirement: Conditions for archiving
The plugin SHALL offer archiving when all tasks are checked, the approval is current and the automatic checks, repeated at that moment, give no blockers.

#### Scenario: Pending tasks
- **WHEN** a task is still unchecked
- **THEN** the change cannot be archived from the plugin and the panel says how many are left

#### Scenario: Not compared with the code
- **WHEN** the change meets the conditions and has not been compared with the code
- **THEN** the panel recommends doing so first, without preventing archiving

### Requirement: Archive with confirmation
The plugin SHALL ask for confirmation naming the change and the specs that will be modified, and SHALL archive with the OpenSpec CLI. It SHALL NOT create commits. After archiving, it SHALL delete that change's local record of rounds, decisions and approval, and SHALL say so in the confirmation.

#### Scenario: Successful archive
- **WHEN** the person confirms
- **THEN** the change leaves the list and the panel shows how many requirements were added, modified, removed and renamed

#### Scenario: OpenSpec rejects the archive
- **WHEN** the CLI returns an error
- **THEN** the panel shows its message and the change stays active

#### Scenario: Agent working
- **WHEN** an agent launched by the plugin is still working on the change
- **THEN** the change cannot be archived until it finishes
