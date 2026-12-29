# Proposal

## Why

Orca's catalog already has six plugins that show or launch OpenSpec changes, but none reviews the plan before it is coded. EGM (Google's Elephant-Goldfish Model) does that review with agents that have no prior context, but its published version (0.2.0) stops with OpenSpec 2.x only because it sets a version cap (`< 2.0.0`). This plugin joins the two inside Orca: the plan is drafted, reviewed by fresh reviewers and approved by a person, and then implemented, archived and compared with the code.

The incompatibility is only that cap. With the cap raised to `< 3.0.0`, EGM's 11 format tests, which run the real CLI, pass with OpenSpec 2.4.2 and 2.5.0.

## What Changes

- New Orca plugin with a panel in the right sidebar and a status bar item. The panel follows the focused workspace and is in Spanish or English depending on Orca's language.
- OpenSpec is checked by behavior, not by version number: the plugin works with any 2.x that responds as expected, and with later major versions it warns instead of blocking.
- Changes are created with a visible Orca agent (the "Elephant") that follows EGM's drafting guide, bundled with the plugin and adapted to OpenSpec 2.x. EGM does not need to be installed.
- Goldfish review run by the plugin itself: processes without a terminal and with read-only access that return findings with a checked literal quote.
- Choice of agent, model and effort for each phase (draft, fix, review, implement and compare), with the option to change them for a single run.
- Human decision on each finding, and an approval tied to the exact content of the plan: if the plan changes, the approval is no longer valid.
- Implementation with a visible agent, archiving with the OpenSpec CLI and comparison between specs and code (drift).

Out of scope for this version: pull requests, Jira or Azure DevOps tasks, Windows, SSH or WSL workspaces, OpenSpec schemas other than `spec-driven`, `presets` and `stores`, and reviewing the implemented code beyond drift.

## Capabilities

### New Capabilities

- `openspec-compat`: detecting OpenSpec, checking that it responds as the plugin expects, and guarding against unsupported configurations.
- `change-tracking`: list of the workspace's changes, their stage and their next action.
- `elephant-sessions`: visible agents that draft, fix and implement a change.
- `model-selection`: agent, model and effort for each phase.
- `goldfish-review`: review rounds with isolated reviewers, automatic checks and verifiable findings.
- `plan-approval`: decisions on findings and plan approval tied to its content.
- `change-archiving`: archiving a finished change.
- `spec-drift`: comparison between the specs and the code.

### Modified Capabilities

None. The repository has no previous specs.

## Impact

- **Repository**: today it only has a README and an icon. This adds the `orca-plugin.json` manifest, the code in `src/`, EGM's texts in `vendor/egm/` and continuous integration.
- **Runtime dependencies**: Orca 1.4.326 or later, Git, OpenSpec 2.x and a signed-in Claude Code. Codex is optional and only enabled if it passes the isolation test.
- **Permissions requested from the person**: read and open workspaces, read agent status, launch agents, write to terminals, show notifications, and its own storage and settings. As a `trusted-worker`, the plugin runs with its user's access.
- **Data and cost**: each phase uses the provider and quota of the agent chosen for it. Reviews send the plan and, in some cases, project code to that provider.
- **Licenses**: EGM is Apache-2.0. Its license and a notice of the modified files are included.
