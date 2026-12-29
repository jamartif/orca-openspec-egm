# Spec Delta

## Purpose

Puts a change's plan before reviewers with no prior context and read-only access, and delivers checkable findings for a person to decide on.

## ADDED Requirements

### Requirement: Review modes
The person SHALL be able to start a Quick review (comprehension and design) or a Full one (every EGM stage that applies to OpenSpec). Before starting, the panel SHALL say how many reviewers will run and with which CLI, model and effort.

#### Scenario: Full review
- **WHEN** the person starts a Full review
- **THEN** the reviewers start in EGM order: overview, comprehension, critique and implementation readiness

#### Scenario: Incomplete plan
- **WHEN** the change is in the Drafting stage
- **THEN** a review cannot be started and the panel says which artifact is missing

### Requirement: Reviewer isolation
Each reviewer SHALL run in a new process, without the person's conversation, the repository's agent instructions, skills or MCP servers. It SHALL work on a read-only copy, unable to write to it, use the network or read outside it. If the CLI needs to run commands to read, those commands SHALL have the same limits.

#### Scenario: Repository instructions
- **WHEN** the repository has a `CLAUDE.md` with instructions for agents
- **THEN** no reviewer receives them

#### Scenario: Environment files
- **WHEN** the repository contains `.env` files, private keys or credential files with common names
- **THEN** they are not in the copy the reviewers read

#### Scenario: Comprehension test
- **WHEN** the comprehension reviewer runs
- **THEN** it only has the plan and the current specs it modifies, without the code

### Requirement: Admitting a reviewer CLI
The plugin SHALL offer a CLI as a reviewer only if, with the installed version, it passes a test that checks that it reads the copy, that it cannot read outside it, write to it or use the network, and that it does not receive the repository's instructions.

#### Scenario: The CLI fails the test
- **WHEN** the installed Codex version does not pass the test
- **THEN** Codex cannot be used as a reviewer and the panel says which check failed

#### Scenario: Inconclusive test
- **WHEN** there is no record that the CLI tried to read outside the copy and was denied, or that it cannot write or use the network
- **THEN** the CLI is not admitted and the panel lets the person repeat the test

#### Scenario: The CLI is updated
- **WHEN** the version of the chosen CLI changes
- **THEN** the test is repeated before the next round

### Requirement: Verifiable findings
Each reviewer finding SHALL include severity (blocker, major or minor), reviewer, file, literal quote, problem and suggestion. The plugin SHALL check that the quote exists in the plan and SHALL mark as not verified any finding whose quote does not appear.

#### Scenario: Invented quote
- **WHEN** a reviewer reports a blocker with a quote that is not in the plan
- **THEN** the finding appears as not verified and does not prevent approval, unless the person accepts it

#### Scenario: Quote with different line breaks
- **WHEN** the quote matches the plan except for spaces and line breaks
- **THEN** the finding is considered verified

### Requirement: Automatic checks
Each round SHALL include OpenSpec validation, the match between the proposal's capabilities and its specs, the existence of the current requirements the change modifies, removes or renames, and that there is at least one task.

#### Scenario: Modified requirement that does not exist
- **WHEN** the change modifies a requirement that is not in the current spec
- **THEN** the round includes an automatic blocker finding

#### Scenario: Another change touches the same capability
- **WHEN** another active change has a spec for the same capability
- **THEN** the round includes a minor finding that names that change

### Requirement: Reviewers that fail
A reviewer that exceeds its time, responds in an invalid format or fails for a transient cause SHALL be retried once. A reviewer without a result SHALL be listed as not run, never as a reviewer without findings.

#### Scenario: Invalid response twice
- **WHEN** a reviewer responds twice in an invalid format
- **THEN** the round ends as incomplete, keeps the others' findings and lets the person repeat only that reviewer

#### Scenario: Quota exhausted
- **WHEN** a reviewer fails because the account has no session or has run out of quota
- **THEN** it is not retried and no more reviewers are launched, and the panel explains the cause and lets the person resume later

### Requirement: Large repositories
If the repository exceeds the size the plugin can copy, the plugin SHALL NOT start reviews or comparisons with the code, and the panel SHALL explain the limit.

#### Scenario: Repository over the limit
- **WHEN** the person starts a review in a repository with more files than supported
- **THEN** no reviewer runs and the panel says which limit was exceeded

### Requirement: Interruption and resumption
The person SHALL be able to cancel a round. If the plugin or Orca closes during a round, the plugin SHALL keep the results already obtained and SHALL allow running only the missing reviewers, if the plan has not changed.

#### Scenario: Orca closes midway
- **WHEN** Orca closes with two of eight reviewers finished and is reopened
- **THEN** the round appears as interrupted and Resume runs the remaining six, with the same model it started with

#### Scenario: Orphan processes
- **WHEN** Orca is force-closed with reviewers running and is reopened
- **THEN** the plugin ends those processes before allowing the round to be resumed

#### Scenario: Cancel
- **WHEN** the person cancels a round
- **THEN** no reviewer process is left running

#### Scenario: The plan changes during the round
- **WHEN** the plan is modified while a round is running
- **THEN** the round finishes on the original copy and its findings are shown as from an earlier version

### Requirement: Convergence
The panel SHALL indicate whether a round is clean, that is, with all its reviewers finished and no verified blocker or major findings that are not dismissed. It SHALL indicate that the plan converges after two clean rounds in a row in Full mode, and SHALL suggest rethinking it after five rounds in that mode without converging.

#### Scenario: One clean round
- **WHEN** the last Full round is clean and the previous one was not
- **THEN** the panel shows one of two clean rounds and still allows approval
