# Spec Delta

## Purpose

Leaves the decision on each finding and on the plan to a person, and ensures that what is implemented is exactly what was approved.

## ADDED Requirements

### Requirement: Decide on findings
The person SHALL be able to accept or dismiss each finding, and undo the decision while the plan does not change. Dismissing a blocker or major finding SHALL require a reason.

#### Scenario: Dismiss a blocker
- **WHEN** the person dismisses a reviewer's blocker without writing a reason
- **THEN** the panel asks for the reason and does not save the decision

#### Scenario: Automatic blocker
- **WHEN** the finding is a blocker from the automatic checks
- **THEN** it cannot be dismissed and is included in the next fix job

#### Scenario: Shorter later round
- **WHEN** a Full round leaves a blocker undecided and then a Quick one finishes on the same version without raising it
- **THEN** the blocker is still pending

### Requirement: Dismissals that persist
A dismissed finding SHALL remain dismissed in later rounds when it is repeated on the same quote from the same file, with equal or lower severity and raised by the same reviewers or some of them.

#### Scenario: Repeated finding
- **WHEN** in a later round the same reviewer repeats a dismissed finding, with the same quote and severity
- **THEN** it appears as already dismissed, with its reason, and does not count as pending

#### Scenario: Same quote with higher severity
- **WHEN** a later round raises as a blocker a quote previously dismissed as minor
- **THEN** the finding is pending and shows the previous dismissal reason

#### Scenario: Another reviewer raises the same quote
- **WHEN** a different reviewer raises a previously dismissed quote
- **THEN** the finding is pending and shows the previous dismissal reason

#### Scenario: The quoted text changed
- **WHEN** the quoted text was modified and a reviewer raises the new text
- **THEN** the finding appears as new

### Requirement: Accepted findings not yet fixed
An accepted finding SHALL remain to be fixed while its quote stays in the plan, even if other parts change, until the person dismisses it or the same reviewer, in a finished round on the current version, stops raising it.

#### Scenario: Unrelated edit
- **WHEN** the plan changes on a line other than the one quoted by an accepted finding
- **THEN** the finding remains to be fixed and prevents approval

#### Scenario: Finding accepted without a verified quote
- **WHEN** the person accepts a finding that is not verified and then changes the plan
- **THEN** the finding remains to be fixed until it is dismissed or the same reviewer stops raising it

#### Scenario: Fixed text
- **WHEN** the text quoted by an accepted finding is no longer in the plan
- **THEN** the finding no longer needs fixing and the new version is to be reviewed

### Requirement: Approve the plan
The person SHALL be able to approve a complete plan when there are no undecided verified findings or accepted findings left to fix, and the automatic checks, repeated at that moment, give no blockers. No agent SHALL be able to approve through the plugin.

#### Scenario: Reviewed plan
- **WHEN** all verified findings of the current round are dismissed and the person approves
- **THEN** the stage becomes Approved and the review mode and date are recorded

#### Scenario: Unreviewed version
- **WHEN** the current version has no finished round and the person chooses to approve
- **THEN** the panel warns that nobody has reviewed that version, asks for confirmation and records it

#### Scenario: Failed validation
- **WHEN** OpenSpec validation fails when approving
- **THEN** the plan is not approved and the panel shows the error

### Requirement: Approval tied to the content
The approval SHALL be valid only for the exact content of the approved plan. Checking or unchecking tasks SHALL NOT invalidate it.

#### Scenario: A requirement changes
- **WHEN** someone edits a spec of the change after approving it
- **THEN** the stage is no longer Approved and the panel says which files changed

#### Scenario: New review of an approved plan
- **WHEN** the person starts another round or changes a decision on an approved plan, and confirms the warning
- **THEN** the approval is withdrawn and must be given again

#### Scenario: The current spec changes after approval
- **WHEN** a requirement the approved plan modifies is removed from the current spec
- **THEN** the stage becomes To fix, the change cannot be implemented or archived, and the panel shows the reason

#### Scenario: A task is completed
- **WHEN** the agent checks a task as done
- **THEN** the approval is still current

### Requirement: Local registry
The plugin SHALL store rounds, decisions and approvals outside versioned files and `openspec/`, separately for each worktree.

#### Scenario: Git status
- **WHEN** a round finishes and the person runs `git status`
- **THEN** no file created by the plugin appears

#### Scenario: Damaged registry
- **WHEN** a registry file cannot be read
- **THEN** the change is treated as neither reviewed nor approved, the panel says so and the damaged file is kept
