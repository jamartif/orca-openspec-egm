# Spec Delta

## Purpose

Shows at a glance where each OpenSpec change of the focused workspace stands and what the next step is.

## ADDED Requirements

### Requirement: List of changes
The panel SHALL show the active changes of the focused workspace with their name, stage, task progress and findings pending a decision.

#### Scenario: Switching workspace
- **WHEN** the person focuses another local workspace
- **THEN** the panel shows that workspace's changes and none from the previous one

#### Scenario: No active changes
- **WHEN** the project has no active changes
- **THEN** the panel offers to create one

#### Scenario: File modified outside the plugin
- **WHEN** an agent or the person modifies a file of a change with the panel open
- **THEN** the stage and progress update within 5 seconds, without reloading the panel

### Requirement: Derived stage
The plugin SHALL derive each change's stage from the current files, review rounds and approval. The stages are: Drafting, To review, Reviewing, To decide, To fix, To approve, Approved, Implementing and Ready to archive.

#### Scenario: Incomplete plan
- **WHEN** any of the artifacts OpenSpec requires for implementation is missing
- **THEN** the stage is Drafting

#### Scenario: Complete plan not reviewed
- **WHEN** the plan is complete and no round matches its current content
- **THEN** the stage is To review

#### Scenario: Accepted findings
- **WHEN** all verified findings of the current round have a decision and at least one is accepted
- **THEN** the stage is To fix

#### Scenario: Checked tasks without a current approval
- **WHEN** there are checked tasks and the plan content does not match the approved one
- **THEN** the stage is the one that corresponds to its review and the panel warns that work is being implemented without a current approval

### Requirement: Next action
The panel SHALL highlight at most one main action per change, the one for its stage, and SHALL let the person open any of its files in Orca's editor.

#### Scenario: Approved change
- **WHEN** the stage is Approved
- **THEN** the main action is Implement

#### Scenario: Interrupted drafting
- **WHEN** the stage is Drafting and no agent of the change is working
- **THEN** the main action is to continue drafting on the existing files

#### Scenario: Action in progress
- **WHEN** an agent of the change is working
- **THEN** the main action is to go to its terminal

### Requirement: Pending decisions notice
The status bar SHALL show how many changes of the focused workspace await a decision from the person, that is, those in To decide or To approve. The plugin SHALL notify when a review round or a comparison with the code finishes.

#### Scenario: A round finishes
- **WHEN** a round ends with undecided findings
- **THEN** the person gets a notification with the change name and the number of findings, and the status bar counts it

#### Scenario: Nothing pending
- **WHEN** no change awaits a decision
- **THEN** the status bar item shows no number

### Requirement: Language
The interface SHALL be shown in Spanish when Orca is in Spanish and in English for any other language. The status bar and notifications SHALL use the last language known to the panel, and English until the panel is opened for the first time.

#### Scenario: Orca in French
- **WHEN** Orca's language is French
- **THEN** the panel is shown in English
