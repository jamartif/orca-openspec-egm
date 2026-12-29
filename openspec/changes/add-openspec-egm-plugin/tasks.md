# Tasks

Each group leaves the plugin usable up to that point. The `src/core/` tests go in `test/core/` and run with `npm test`, without Orca; those that use Orca go in `test/orca/` and run with `orca plugin test .` (design.md, D10). Besides the files it names, each task may touch `test/**`, `src/views/*.tsx`, `src/panel.check.ts`, `src/i18n.ts` and `package-lock.json`. From task 2.4 on, Orca 1.4.326 or later must be installed.

## 1. Foundation and OpenSpec compatibility

- [x] 1.1 Create `package.json` (private, `type: module`, Node >= 22.20, development dependencies only: `typescript` and `@types/node`), `tsconfig.core.json`, `.gitignore`, `LICENSE` (Apache-2.0) and the `test` (`node --test "test/core/**/*.test.ts"`) and `typecheck` (`tsc --noEmit -p tsconfig.core.json`) scripts; verify that `npm ci` succeeds.
- [x] 1.2 Create `src/core/process.ts`: execution without a shell, standard input, time and output limits, process group cancellation and identification by PID and start time; verify with `npm test` that a process with children ends on cancellation and on timeout and that a reused PID is not killed, and that `npm run typecheck` passes.
- [x] 1.3 Create `src/core/guards.ts`: reading the configuration's top-level keys as per D3; verify with tests for `presets`, `store`, a different schema, `preset` in `.openspec.yaml`, doubtful syntax, `.yml`, missing configuration, Windows, and configuration modified after a first successful check. The schema origin is checked in 1.4.
- [x] 1.4 Create `src/core/contracts.ts` and `src/core/openspec.ts`: location, version and commands of D3; verify with saved responses from 2.4.2 and 2.5.0 in `test/fixtures/openspec/`, a missing field, a 1.x version, a 3.x version, an overridden `spec-driven` schema, an executable inside the repository and a minimal `PATH` without Node.
- [x] 1.5 Add `test/core/openspec-real.test.ts`, which goes through creating, validating, querying and archiving a change, and another with `skip_specs: true`, in a temporary repository with the real CLI from `OPENSPEC_BIN` or, if empty, the one in the `PATH`. Without a CLI it is skipped with a notice, except in continuous integration, where it fails; verify that it passes with 2.4.2 and with 2.5.0.
- [x] 1.6 Create `.github/workflows/ci.yml` with types, tests and the real test in parallel for 2.4.2 and the latest 2.x, on macOS and Linux; verify that it succeeds on a branch.

## 2. Panel with the changes and their stages

- [x] 2.1 Create `src/core/plan.ts`: total and per-file fingerprint as per D4; verify with tests that checking a task or changing line endings does not alter it, and that editing, adding or deleting a plan file does.
- [x] 2.2 Create `src/core/store.ts`: registry in the Git directory, writes by rename and damaged files; verify with tests in a repository and in a linked worktree, and that `git status` stays clean.
- [x] 2.3 Create `src/core/stage.ts`: D4's table of stages and actions (including the unreviewed approval suspended by an automatic blocker), changes counted by the status bar and the warning about implementing without approval; verify with one test per row, passing the already computed values D4 defines, and for each `change-tracking` scenario.
- [x] 2.4 Check in Orca with a minimal plugin that `workspace.readContext`, `workspace.list`, `agents.list` and `orca agent launch --json`, run from the plugin's process, use the same workspace and terminal identifiers, that `--model` and `--effort` apply in Claude and in Codex, and what `agents.list` returns after quitting an agent without closing its terminal; note the result in D10 and, if a closed agent still appears, always launch a new one in D7. Then create `orca-plugin.json`, `src/protocol.ts` and `src/worker.ts` with D10's settings and events, `project.get`, `change.get`, `project.init`, `file.open`, `terminal.focus`, watching `openspec/` and workspace switching. Add `tsconfig.json` and `typecheck:orca`. Verify with `orca plugin validate .`, `npm run typecheck:orca` and tests for default settings, configured path, remote workspace, no Git, no OpenSpec, modified file, checked task and `openspec/` created with the panel open. Measure that, with 20 active changes, an edit shows within 5 seconds.
- [x] 2.5 Create `src/panel.tsx`, `src/views/` and `src/i18n.ts` with the list, the detail, the empty states and the compatibility errors; verify one scenario per stage with `orca plugin check .`, the Spanish and English texts with `mount` tests, and the light and dark appearance with screenshots.
- [x] 2.6 Add the status bar item with the number of changes awaiting a decision, in the language saved by the panel; verify with tests that it updates, that it shows no number at zero and that it uses English if the panel has not been opened.
- [x] 2.7 Create `src/core/profiles.ts` and the model catalog in `src/sessions.ts` as per D11, with `models.get` and `profiles.set`; verify with a fake Orca CLI the resolution order, inheritance, an agent without a model list, a model without efforts, a retired model, an alias and the list being unavailable.
- [x] 2.8 Add the Models tab and the profile selector that will accompany each action; verify with panel tests that changing one run does not alter what is saved, that what is saved survives a reload and that Review and Compare only offer admitted CLIs.
- [x] 2.9 Write in `README.md` the requirements, the development install and the permissions the plugin asks for and why; verify the commands by running them.

## 3. Drafting with the Elephant

- [x] 3.1 Create `scripts/vendor-egm.mjs`, `vendor/egm.patch` and `vendor/egm/` with `LICENSE` and `NOTICE` as per D2, at the commit given in D2; verify that `node scripts/vendor-egm.mjs --check` finds no differences, that no maximum OpenSpec version remains in `vendor/egm/` (`< 2.0.0`, `(2, 0, 0)` as a limit, or rejections of `2.x`), that neither `egm-draft` nor the format module hands over to `egm-review` or recommends installing 1.x, and that the links and quoted paths to EGM files exist, with D2's exception.
- [x] 3.2 Add the check from 3.1 to continuous integration; verify that it fails if a file in `vendor/egm/` is edited by hand.
- [x] 3.3 Create `src/sessions.ts` and `prompts/draft.md` with `change.create`, `change.draft`, name validation, D7's locking and `session.json`; verify with tests for an invalid or repeated name, a double click, a just-launched agent not yet in the list, a job just sent to an open terminal, resumed drafting, a profile with and without a model, an `orca agent launch` failure without retry, a restart with the agent working and a job with the path from `openspecPath`.
- [x] 3.4 Add to the panel the new change form and access to the agent's terminal; verify with panel tests and by creating a real change in a test repository with OpenSpec 2.5.0 and without EGM installed.

## 4. Goldfish review

- [x] 4.1 Create `src/core/snapshot.ts` with D5's two copies, exclusions and limits; verify with tests for `.env` and other secrets, symlinks, ignored and uncommitted files, agent instructions, a plan ignored by Git, files deleted without committing, exceeded limits and cleanup.
- [x] 4.2 Create `src/core/findings.ts`: schemas, quote checking, grouping and inherited dismissals; verify with tests for an invented quote, different spacing, a finding repeated by two reviewers, the same quote with higher severity or from another reviewer, an automatic finding without a quote, convergence counters with Quick and unfinished rounds in between, an accepted finding that survives an unrelated edit, and modified text.
- [x] 4.3 Create `src/core/checks.ts` with D5's automatic checks; verify with a sample plan for each rule, including renamed requirements.
- [x] 4.4 Create `src/core/reviewers/claude.ts` and `prompts/review-output.md`; verify with a fake CLI the arguments, input, usage and each type of error. The no-session and unavailable-model responses are captured from the real CLI; the quota-exhausted one from its documentation or from a real case when it happens.
- [x] 4.5 Create `src/core/reviewers/isolation.ts` as per D6; verify with fake CLIs that read outside, that receive the instructions, that do not read what is allowed, that can write and that do not even attempt what is forbidden; check that only a passed result is reused, and run it once with real Claude.
- [x] 4.6 Create `src/core/round.ts`: queue in EGM order, parallelism, retry, cancellation, partial saving and resumption; verify with fake reviewers the EGM order, the maximum of three at a time, a failed reviewer, exhausted quota without retry, closing midway, resuming with the original profile even if the saved one changes, starting with an agent working and the plan modified during the round.
- [x] 4.7 Connect `reviewer.check`, `review.start`, `review.cancel` and `review.resume` to the plugin's process, including D5's final notification, cleanup on deactivation and recovery at startup; verify with tests that the request responds at the start, that no processes remain after deactivation and that, after killing the plugin's process, the next startup ends the orphan reviewers.
- [x] 4.8 Add to the panel the mode choice with the number of reviewers, the round's profile, the isolation test result, the progress, the comprehension summary, the findings and the convergence; verify with scenarios for a running, incomplete, interrupted, clean and earlier-version round.
- [x] 4.9 Run a real Quick review and a real Full one on this very change; verify that they finish and that the verified quotes exist, and note the measured duration and usage in the README.

## 5. Decision, fixing and approval

- [x] 5.1 Implement `finding.decide` and its controls in the panel, with a mandatory reason and undo; verify with tests each scenario of "Decide on findings", "Dismissals that persist" and "Accepted findings not yet fixed".
- [x] 5.2 Create `prompts/fix.md` and implement `change.fix` with `accepted.md`; verify with tests the cases of a drafter that is available (with `enter: true`), busy in each of its three states and closed, an implementer working, a profile different from the drafter's, the automatic blockers included in the job, edits limited to the change's artifacts, sending in a single line and locking during a round.
- [x] 5.3 Implement `plan.approve` with the repeated checks and the confirmation for an unreviewed version; verify with tests each scenario of "Approve the plan" and "Approval tied to the content".
- [x] 5.4 Show which files changed since the approval and since the last round; verify with a panel scenario.

## 6. Implementation and archiving

- [x] 6.1 Create `prompts/implement.md` and implement `change.implement`; verify with tests that it refuses without a current approval, that it refuses if the drafter is working, that it resumes pending tasks, that it does not reuse the drafter's terminal and that it uses the Implement profile.
- [x] 6.2 Implement `change.archive` with its conditions, the confirmation and the totals; verify with tests each `change-archiving` scenario, that a new change with the same name does not inherit a record, and with the real CLI in a temporary repository.
- [x] 6.3 Go through the full cycle in a test repository inside Orca, from creating to archiving, drafting with Claude and implementing with Codex; verify that the code follows the plan, that the current spec is updated and that the plugin creates no commits.

## 7. Drift

- [x] 7.1 Create `prompts/drift.md` and `src/core/drift.ts` with D9's schema, code quote checking, reviewer failure and expiry; verify with tests that `vendor-egm.mjs` adds the mention of `prompts/drift.md` to `NOTICE`, and each scenario of "Differences with evidence" and "Results that expire".
- [x] 7.2 Implement `drift.start`, `drift.get`, the final notification and the Specs tab, with capability selection, results per capability and the Compare profile; verify with a test of the notification in the saved language and with panel scenarios without differences, with differences, not compared and outdated.
- [x] 7.3 Add the comparison of an implemented change and its recommendation before archiving; verify with tests that it uses the change's specs and does not prevent archiving.
- [x] 7.4 Support `differences` in `change.create` and their selection in the panel; verify with tests that the job contains only the selected differences and their evidence.
- [x] 7.5 Compare a test repository with a deviation and a missing function introduced on purpose; verify that both are detected and that the correct capability has no differences.

## 8. Codex and installable version

- [x] 8.1 Create `src/core/reviewers/codex.ts` from `harness-openspec`'s profile; verify with a fake CLI and by running the isolation test five times with real Codex. If any fails, leave Codex disabled, document it in the README and consider the task done.
- [x] 8.2 Complete the README with the workflow, the data that leaves the machine, the limits and the screenshots; verify that each statement matches a scenario in the specs.
- [x] 8.3 Run `npm test`, `npm run typecheck`, `npm run typecheck:orca`, `orca plugin validate .`, `orca plugin test .` and `orca plugin check .` together, and install the plugin from the Git URL in an Orca profile without the plugin; verify that it loads and shows this repository's changes.

## Workflow follow-up

- Decide whether to publish in Orca's catalog: it requires a public repository, the `orca-plugin` topic and a version tag.
- Remove the part of the patch that is no longer needed when EGM publishes its OpenSpec 2.x support.
