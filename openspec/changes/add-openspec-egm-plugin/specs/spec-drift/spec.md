# Spec Delta

## Purpose

Detects differences between what the specs say and what the code does, so that either can be corrected deliberately.

## ADDED Requirements

### Requirement: Compare with the code
The person SHALL be able to compare with the code the current specs they choose, or those of an implemented change before archiving it. The comparison SHALL use reviewers with the same isolation as plan reviews and SHALL NOT modify any file.

#### Scenario: Several capabilities
- **WHEN** the person chooses three capabilities
- **THEN** the panel says that three reviewers will run before starting and shows each result as it finishes

#### Scenario: Implemented change
- **WHEN** the person compares a change that is ready to archive
- **THEN** the requirements that change adds or modifies are checked, and that the removed ones are no longer in the code

### Requirement: Differences with evidence
Each difference SHALL state the requirement, whether it is missing or deviates, its priority, what the spec says, what the code does and whether the code or the spec should be corrected. A deviation SHALL include a quote from the code, which the plugin checks.

#### Scenario: Quote that does not exist
- **WHEN** a deviation's quote is not in the given file
- **THEN** the difference appears as not verified

#### Scenario: No differences
- **WHEN** the code meets all the requirements of a capability
- **THEN** the panel says so with the date and the commit compared

#### Scenario: Failed comparison
- **WHEN** a capability's reviewer fails twice
- **THEN** the capability is listed as not compared, never as without differences

### Requirement: Results that expire
The panel SHALL mark a comparison as outdated when the spec or the code changes after it was made.

#### Scenario: Later commit
- **WHEN** a commit is created after the comparison
- **THEN** the result stays visible and marked as outdated

### Requirement: Prepare the correction
The person SHALL be able to select differences and create a new change with them, which follows the normal drafting, review and approval cycle.

#### Scenario: Correct the spec
- **WHEN** the person selects two differences, gives a change name and confirms
- **THEN** an agent opens and drafts that change with the differences and their evidence
