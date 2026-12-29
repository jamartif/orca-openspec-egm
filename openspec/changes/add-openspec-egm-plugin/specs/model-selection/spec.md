# Spec Delta

## Purpose

Lets the person choose which agent, model and effort level does each phase of the cycle, so they can draft with one, review with another and develop with a third.

## ADDED Requirements

### Requirement: Model per phase
The person SHALL be able to choose an agent, model and effort for each phase: Draft, Fix, Review, Implement and Compare. The choice SHALL persist across all projects and sessions.

#### Scenario: Draft with one and develop with another
- **WHEN** the person chooses Claude with Opus for Draft and Codex with high effort for Implement
- **THEN** each phase opens its agent with the chosen model and effort

#### Scenario: Nothing chosen
- **WHEN** the person has not changed any phase
- **THEN** Draft and Implement use Claude with its default model, Review uses Claude with Sonnet, Fix uses the same as Draft and Compare the same as Review

#### Scenario: Restart
- **WHEN** Orca is closed and reopened
- **THEN** each phase keeps its choice

### Requirement: Available options
The panel SHALL offer the installed agents and the models and efforts Orca reports for each one. In Review and Compare it SHALL offer only the admitted reviewer CLIs.

#### Scenario: Agent without a model list
- **WHEN** Orca cannot list an agent's models
- **THEN** the panel offers its default model and typing another one's id

#### Scenario: Model without effort levels
- **WHEN** the chosen model reports no effort levels
- **THEN** the panel does not offer an effort choice

#### Scenario: Review with an agent that is not admitted
- **WHEN** the person configures Review and has OpenCode installed
- **THEN** OpenCode does not appear and the panel explains that reviewers need a CLI with verified isolation

### Requirement: Change for a single run
Before launching a phase, the panel SHALL show the agent, model and effort that will be used, and SHALL allow changing them for that run only.

#### Scenario: Implement once with another model
- **WHEN** the person changes the model next to the Implement button and presses it
- **THEN** that agent uses the given model and the saved choice does not change

### Requirement: Model that no longer exists
The plugin SHALL NOT replace on its own a chosen agent or model that is no longer available.

#### Scenario: Retired model
- **WHEN** the model saved for Implement is no longer among those Orca reports
- **THEN** the agent is not launched and the panel asks to choose another

### Requirement: Record of the model used
The plugin SHALL store and show which agent, model and effort each round, comparison and job was done with.

#### Scenario: Look at an earlier round
- **WHEN** the person opens a round done with another model
- **THEN** the panel shows that round's model and not the one chosen now
