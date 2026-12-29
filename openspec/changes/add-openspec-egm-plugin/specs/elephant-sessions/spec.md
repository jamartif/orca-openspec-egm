# Spec Delta

## Purpose

Defines how Orca's visible agents (the Elephant, which keeps the context) draft, fix and implement a change following EGM and OpenSpec.

## ADDED Requirements

### Requirement: Create a change
The person SHALL be able to create a change by giving a name and what they want to achieve. The plugin SHALL open an agent in the focused workspace, with the job of drafting the artifacts following the EGM guide bundled with the plugin.

#### Scenario: Creation
- **WHEN** the person types `add-login` and a description, and confirms
- **THEN** a visible agent opens, drafts the `add-login` change and asks for approval on each artifact

#### Scenario: Invalid or repeated name
- **WHEN** the name is not kebab-case, is `archive` or already exists as an active change
- **THEN** the panel explains it and launches no agent

#### Scenario: OpenSpec 2.x without EGM installed
- **WHEN** the person has OpenSpec 2.5.0 and does not have EGM installed
- **THEN** the agent drafts the change without stopping because of the OpenSpec version

### Requirement: Fix accepted findings
The person SHALL be able to send the accepted findings to the agent that drafted the change. If that agent is no longer available, the plugin SHALL open a new one. The job SHALL limit edits to that change's artifacts.

#### Scenario: The drafter is still available
- **WHEN** the drafter's terminal is still open, its agent has finished its turn and it uses the model chosen for Fix
- **THEN** the job is sent to that terminal

#### Scenario: Fix with another model
- **WHEN** the agent, model or effort chosen for Fix is not the drafter's
- **THEN** the panel warns that the new agent will not know the earlier conversation and, on confirmation, opens it with the accepted findings and the plan paths

#### Scenario: The drafter is busy
- **WHEN** the agent is working or waiting for an answer from the person
- **THEN** nothing is sent and the panel offers to go to its terminal

#### Scenario: The drafter no longer exists
- **WHEN** the drafter's terminal was closed
- **THEN** a new agent opens with the accepted findings and the plan paths

### Requirement: Implement an approved change
The plugin SHALL offer implementation only when the approval matches the current content of the plan. It SHALL open a new agent in the same workspace, separate from the drafter.

#### Scenario: Plan modified after approval
- **WHEN** the plan changes after being approved and the person tries to implement it
- **THEN** no agent is launched and the panel asks to review or approve the current version

#### Scenario: Resume an implementation
- **WHEN** there are pending tasks and the implementing agent is no longer available
- **THEN** the person can launch another one that continues with the unchecked tasks

### Requirement: One job at a time
The plugin SHALL prevent two jobs it launched from working on the same change at once, and SHALL prevent launching a drafting or fixing job while that change is being reviewed.

#### Scenario: Double click
- **WHEN** the person presses Implement twice in a row
- **THEN** only one agent opens

#### Scenario: Review while drafting
- **WHEN** the drafter is working and the person asks to review the change
- **THEN** no round starts and the panel offers to go to its terminal

#### Scenario: Another agent of the change working
- **WHEN** the implementer is working and the person asks to fix the plan
- **THEN** no job is launched or sent and the panel offers to go to the implementer's terminal

#### Scenario: Fix during a round
- **WHEN** a round is running on the change
- **THEN** the fix action is disabled and the panel says why
