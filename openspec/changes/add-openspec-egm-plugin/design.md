# Design

## Context

Motivation and scope: `proposal.md`. Required behavior: `specs/`. Terms: the **Elephant** is the visible agent that keeps the context and writes; a **Goldfish** is a reviewer with no prior context and read-only access; a change's **plan** is `proposal.md`, `design.md`, `tasks.md`, `specs/**/spec.md` and `.openspec.yaml`.

Sources, consulted on 2026-12-29:

- **EGM**: `https://github.com/google/elephant-goldfish-model`, commit `b3f67f34b64fa86fee6fb5998915a2f1fb5cb496`.
- **OpenSpec 2.x support in EGM**: PR #738 of that repository, a draft, commit `b91144777214aef89f515aefea1997119ebd1549`.
- **`harness-openspec`**: `https://github.com/jamartif/harness-openspec`, commit `70e654d13e53ed25f481e9a617acfa247467aef5`. An earlier application by the same author that already combines OpenSpec and EGM; ideas and the Codex profile are reused from it.
- **Orca**: `docs/reference/plugin-*.md` in `https://github.com/stablyai/orca`, host API 1.10.
- **OpenSpec**: package `@fission-ai/openspec`, versions 2.4.2 and 2.5.0.

Constraints that shape the design:

- A `trusted-worker` plugin has its own Node process and a panel without network or Node. The panel talks to the process through `plugin.request` (120 s at most) and receives notices through `orca.panels.post`.
- Orca can stop an idle process. If the plugin declares a status bar item, Orca keeps it running while the plugin is enabled.
- Orca reserves `contributes.skills` but does not support it yet: the plugin cannot install skills. Nor does it install npm dependencies.
- `agent.launch`, in the plugin API, does not accept a model or effort. The `orca agent launch` CLI does (`--model`, `--effort`), and Orca makes it available to the plugin's process: its path is in `ORCA_CLI_COMMAND` and its folder is first in the `PATH`.
- `agents.list` gives the status of a workspace's agents.

Results of the tests done before this design:

| Test | Result |
| --- | --- |
| EGM format tests with the raised cap | 11 of 11 with OpenSpec 2.4.2 and with 2.5.0. Without raising it, only the version check fails |
| `list`, `status`, `validate`, `instructions apply` and `templates` with `--json` | Same fields in 2.4.2 and 2.5.0; 2.5.0 adds `trackingFiles` and announces that it will remove `tasks` in the next major version |
| Change without specs, in 2.4.2 and 2.5.0 | With `skip_specs: true` in `.openspec.yaml`, `specs` is `skipped` and `validate` passes. Without that key, `specs` is `ready` and `validate` fails |
| `openspec archive <change> --yes --json` in 2.5.0 | Archives and returns the totals; on error, code 1 and `status[].message` |
| EGM design reviewer in `claude -p` 2.1.358 with a JSON schema | Structured findings in 19 s. It did not receive the project's `CLAUDE.md` |
| `claude -p --restricted` reading outside its folder and a `.env` | Both reads denied; reading the plan, allowed. The output lists the attempts in `permission_denials`, and with `stream-json --verbose` also the available tools |
| Four rounds of EGM reviewers on this plan, with D5's job | Between 39 and 107 s per reviewer. In the first, all 35 quotes were literal |
| `orca agent installed` and `orca agent models --agent X`, with `--json`, in Orca 1.4.326 | Return the installed agents and the models with their efforts. Claude and Codex report efforts; OpenCode, only models |
| `codex exec` 0.179.0 with a JSON schema | Structured findings in 14 s, without receiving `AGENTS.md`. The profile that confines reading gave **contradictory results** |

## Goals / Non-Goals

**Goals:**

- The logic (stages, fingerprints, findings, contracts) is tested without Orca, accounts or network.
- No duplicated state: the stage is computed, not stored.
- Replacing EGM or OpenSpec with a new version affects one folder or one module.

**Non-Goals:**

- Windows: the paths, process groups and tests are for macOS and Linux.
- Isolating the Elephant: it is a normal Orca agent, with its CLI's permissions.
- Its own execution engine with a private copy and branches, like `harness-openspec`'s: here Orca provides the workspaces and agents.
- Preventing someone from implementing or archiving outside the plugin. The conditions only govern its own actions.

## Decisions

### D1. The plugin runs the Goldfish; Orca runs the Elephant

The person chose this engine. The plugin's process launches each Goldfish with `claude -p` and receives JSON. The tasks that write (draft, fix, implement) are visible agents, each with the chosen agent and model (D11), where the person can answer and see changes.

- *A visible agent with EGM's skills*: less code, but the findings stay in Markdown and isolation depends on the agent following the skill. Rejected for that reason.
- *One terminal per reviewer*: it loads the repository's instructions and allows writing, so the reviewer would not be independent. Rejected for that reason.

### D2. EGM bundled and adapted, without depending on an installation

`vendor/egm/` contains the EGM files in use: `agents/`, `resources/` without its `README.md`, `skills/egm-draft/` without `TEST.md`, `test_scenarios.yaml` or `agents/`, `docs/harnesses.md`, `docs/codex.md`, `docs/claude.md` and `LICENSE`. The links in those three documents are not followed; links to files that are not included are allowed only in them. `scripts/vendor-egm.mjs` copies them from commit `b3f67f3` of the EGM repository, pinned in Context, and applies `vendor/egm.patch`; `vendor/egm/NOTICE` names the origin, the commit and the modified files. The patch is written only against the included files; `harness-openspec`'s serves as a guide to locate the texts, but is not applied as is, because it touches other files and sets a cap at `3.0.0`. The patch:

1. changes the version range to `>= 2.0.0` without a maximum, because the plugin already checks compatibility (D3), and the install instructions from `@^1.2.0` to `@^2.5.0`;
2. asks to stop if the configuration declares `presets` or `store`, if the change declares `preset`, or if `root.source` is not `nearest` or `implicit`. These are the guards from EGM's PR #738, which serves only as a reference;
3. replaces the handover to `egm-review`, in the final step of `skills/egm-draft/SKILL.md` and in step 6 of `resources/formats/openspec.md`, with a note that the review is started from the panel;
4. in a change without specs, asks to write `skip_specs: true` in its `.openspec.yaml`, which EGM currently forbids touching, and to run `validate` in that case too;
5. replaces the `${CLAUDE_PLUGIN_ROOT}/…` paths with paths relative to `vendor/egm/`, because that variable does not exist here.

The drafting job gives the agent the absolute path of `vendor/egm/` and asks it to follow `skills/egm-draft/SKILL.md` in the OpenSpec format's `full` profile, which is the one that includes `tasks.md`. The agent may ask for permission to read that folder: this is visible and accepted once. All jobs (D7) also give the absolute path of the OpenSpec the plugin has checked and ask to use that one, so that the agent does not work with another version from its `PATH`.

- *Using the person's installed EGM*: today it stops with OpenSpec 2.x and each version can change the texts. To be reconsidered when 2.x support is published.
- *The `openspec-schema-egm` package*: it adds its own schema and artifacts to the project; changes would no longer be `spec-driven`.

### D3. OpenSpec compatibility by contract

`src/core/openspec.ts` is the only module that runs the CLI. Each call to OpenSpec, Git or Orca has at most 30 seconds and 10 MB of output; exceeding them is an error. It uses absolute paths, arguments as a list (never a shell), `OPENSPEC_TELEMETRY=0`, `NO_COLOR=1` and `CI=1`. As the CLI is a Node script and Orca opened from the Finder has a minimal `PATH`, the child process's `PATH` is prefixed with the executable's folder and Node's usual ones, without relative or repository entries. The same applies to the reviewer CLIs. The usual folders, for Node and for the three CLIs, are, in order: `~/.local/bin`, `~/.claude/local`, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin` and the most recent version in `~/.nvm/versions/node/*/bin`. With other version managers the path must be given in the settings. Each response goes through a function that requires only the fields in use and ignores the rest:

| Command | Required fields |
| --- | --- |
| `--version` | semantic version |
| `templates --schema spec-driven --json` | `source` equal to `package` in the four artifacts |
| `list --json` | `changes[].{name, completedTasks, totalTasks}`, `root.source` |
| `status --change X --json` | `schemaName`, `artifacts[].{id, status}` with `proposal`, `specs`, `design` and `tasks` |
| `validate X --type change --no-interactive --json` | `items[].{valid, issues}` |
| `instructions apply --change X --json` | `state`, `progress.{total, complete}` |
| `archive X --yes --json` | `archive.totals`, or `status[].message` if it fails |

If a field from `templates`, `list` or `status` is missing, all actions are disabled; from `validate`, review, approve and archive; from `instructions apply`, those same ones and implement.

`tasks` from `instructions apply` is not used, because its removal is announced. `root.source` must be `nearest` or `implicit`; any other value indicates an external store and stops the plugin. `archive` cannot be checked without side effects, so its fields are checked when it is used: if the code is 0 and the response is not understood, the plugin reports that it archived without a breakdown.

`templates` protects against an `openspec/schemas/spec-driven/` folder in the repository that overrides the package's schema: its instructions would reach the implementing agent.

Before each command on a project, because a branch switch or an agent can modify the configuration, a dedicated reader examines the top-level keys of `openspec/config.yaml` or `.yml`, and of `.openspec.yaml` (`preset`). It only understands unquoted keys in column 0; on any other syntax at that level, it stops. `templates` is repeated when `openspec/config.*` or `openspec/schemas/` changes, and always before creating, implementing or archiving. There is no YAML parser because the plugin installs no dependencies, and being wrong here means stopping too often, not running too much.

### D4. State: plan fingerprint and registry in the Git directory

The **fingerprint** is the SHA-256 of the sorted relative paths and the plan's content, with line endings normalized and the checkboxes in `tasks.md` treated as empty. It is also stored per file, to say what changed.

The registry is in `<git rev-parse --absolute-git-dir>/orca-openspec-egm/v1/`. That folder belongs to each worktree, is not versioned and disappears with it:

```text
changes/<change>/session.json          drafter and implementer terminals
changes/<change>/prompt-<phase>.md     last job of each phase, also for a change not yet created
changes/<change>/accepted.md           findings of the last fix job
changes/<change>/rounds/<date>.json    a round: fingerprint, mode, reviewers, findings, usage
changes/<change>/decisions.json        decisions per finding and reasons
changes/<change>/approval.json         approved fingerprint, per file, mode, date, "unreviewed"
drift/capabilities/<capability>.json   last comparison of each capability
drift/changes/<change>.json            last comparison of a change
```

Each file is written to a temporary one and renamed. An unreadable one is renamed to `.damaged` and treated as missing, which never grants an approval.

- *The plugin's storage in Orca*: it would mix repositories and outlive deleted worktrees. It is used only for the CLI test (D6), the running processes (D5), the models per phase (D11) and the language (D10).
- *Inside `openspec/`*: EGM forbids it and it would pollute commits.

Fields of each file, all with `version: 1`:

| File | Fields |
| --- | --- |
| `session.json` | `drafter` and `implementer`: `terminalId`, `agent`, `model`, `effort`, `startedAt`, `sentAt`, or missing; `jobs[]`: job history (`phase`, `agent`, `model`, `effort`, `at`) |
| round | `id`, `mode` (`quick`, `full`), `planHash`, `fileHashes`, `status` (`running`, `finished`, `incomplete`, `interrupted`, `cancelled`), `startedAt`, `finishedAt`, `reviewers[]` (`stage`, `name`, `cli`, `model`, `effort`, `status`, `error`, `usage`, `summary`, and for comprehension `whatThisProposes` and `howTheSystemWorks`), `findings[]` |
| finding | `key`, `source` (`check`, `reviewer`), `severity`, `file`, `quote`, `verified`, `reports[]` (`reviewer`, `problem`, `suggestion`) |
| `decisions.json` | by `key`: `decision` (`accepted`, `dismissed`), `reason`, `severity`, `reviewers`, `planHash`, `roundId`, `at` |
| `approval.json` | `planHash`, `fileHashes`, `reviewMode` (`quick`, `full`, `none`), `roundId`, `at` |
| drift | `cli`, `model`, `effort`, `specHash`, `head`, `worktreeHash`, `at`, `status` (`running`, `match`, `differences`, `failed`), `error`, `differences[]`. A change's file contains one of these records per capability |

A round is **finished** (`finished`) when all its reviewers responded, whether Quick or Full.

**Current findings**: the union of those from all rounds with the current fingerprint, grouped by identity, plus those accepted in earlier fingerprints whose quote is still in the plan or that were accepted without a verified quote. The latter stop counting when they are dismissed or when a finished round on the current fingerprint, including the reviewer that raised them, does not repeat them; if several raised one, none of them may repeat it. This way, a shorter later round does not hide blockers, and editing an unrelated line does not mark an accepted finding as fixed. Automatic findings (`source: check`) are always verified, may have no quote, carry the affected file or `tasks.md` in `file`, and do not accumulate: only those of the last computation count, which is in memory and repeated when the change is read (also at startup), when its plan, the current specs or another change that shares a capability is edited, and before approving, implementing or archiving. The round stores its own only as history. Their blockers are considered accepted without the person deciding: they are not left pending and are included in the fix job. **Pending** is a current, verified and undecided finding. One that is not verified is shown, but does not count for the stage, the status bar, the convergence or the approval, unless the person accepts it.

`stage.ts` receives already computed values: artifacts, running round, whether there is a finished round with the current fingerprint, `roundId` of the one that can be resumed, number of pending findings, number of current accepted ones, whether the approval is current, whether there are automatic blockers, tasks and agent status. `findings.ts` produces the two numbers.

The **stage** is computed in this order, and the first one that applies wins. An automatic blocker suspends the approval: while it exists, the three rows that require the approval do not apply; if it disappears without touching the plan, the approval is valid again.

| Stage | Condition | Main action |
| --- | --- | --- |
| Drafting | any of the four artifacts is not `done` or `skipped` | Continue drafting (`change.draft`) |
| Reviewing | a round is running | View progress |
| Ready to archive | approval with the current fingerprint and all tasks checked | Archive |
| Implementing | approval with the current fingerprint and also some task checked or the implementer working | Continue implementing |
| Approved | approval with the current fingerprint | Implement |
| To fix | approval with the current fingerprint, suspended by an automatic blocker | Fix |
| To review | no finished round with the current fingerprint | Review, or resume the interrupted or incomplete round |
| To decide | some pending finding | View findings |
| To fix | some current accepted finding, including automatic blockers | Fix |
| To approve | everything else | Approve |

If an agent of the change is working or waiting for an answer, the main action is to go to its terminal. The status bar counts the changes in To decide and To approve.

Starting another round or changing a decision on an approved plan withdraws the approval, after a warning. That is why an approval never coexists with reviewer findings made after it.

**Convergence**: computed over the sequence of the change's finished Full rounds, not counting Quick or unfinished ones. `cleanRounds` are the most recent clean ones in a row, and `roundsWithoutConvergence`, those after the last time there were two clean ones in a row. A reviewer is identified throughout the registry by stage and name.

An interrupted or incomplete round leaves the stage at To review; its findings are visible and can be decided on.

### D5. A review round

1. If an agent of the change is working, `review.start` responds `conflict`, because it would review a half-done plan. Otherwise, the fingerprint is computed, the automatic checks are run and the working copy is created.
2. The reviewers enter a single queue, in the order of EGM's stages. The plugin never runs more than three at a time, counting all rounds and comparisons:

| EGM stage | Reviewers (and standard) | Files reviewed | Quick | Sees the code |
| --- | --- | --- | --- | --- |
| 5. Overview | `zoom_out` (`zoom-out`), `inventive_catalyst` | proposal, design and specs | no | yes |
| 6. Comprehension | `comprehension` | the whole plan | yes | **no** |
| 7. Critique | `design_critic` (`feature-spec`), `style` | proposal, design and specs | only `design_critic` | yes |
| 9. Readiness | `implementation_readiness` and `codebase_details` (`implementation-readiness`), `style` | `tasks.md`, with the rest as reference | no | yes |

   The reviewers are in `vendor/egm/agents/<name>.md` and the standards in `vendor/egm/resources/document_standards/<name>-standard.md`. All receive as reference the current specs of the capabilities the change touches.

   Quick is 2 reviewers and Full is 8. `structural` is omitted because EGM's OpenSpec module excludes it. Stage 8, a second overview, is omitted because it reviews what was added to the plan between stages, and here the round works on a copy that does not change; the next round serves that function. There are no pauses between stages: this is EGM's "uninterrupted" mode.
3. Each result is saved as it arrives and the panel is notified. A timeout, an invalid response or another error is retried once. With no session, no quota or an unavailable model there is no retry and no more reviewers are launched. If any is missing, the round is incomplete and can be resumed.
4. The copy is deleted at the end. The plugin's storage keeps the list of running processes: PID, start time, copy folder and round or comparison file. At startup, the plugin goes through it: it ends the processes whose PID and start time match, deletes their copy and marks the round as interrupted or the comparison as failed. Until then it does not allow resuming.

**Working copy**: a temporary folder with the files from `git ls-files --cached --others --exclude-standard`, copied with file system cloning where available. Those Git knows but that are no longer on disk are omitted. Common secret names (`.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*`, `credentials*.json`, `.npmrc`, `.netrc`), symlinks, files over 5 MB, and agent instructions and configuration (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.agents/`, `.mcp.json`) are excluded. The plan and the current specs it touches are always copied explicitly, even if Git ignores them; if any is missing, the round does not start. The comprehension reviewer gets another copy with only those files. If the repository exceeds 50,000 files or 1 GB, it cannot be reviewed: `review.start` fails with the reason `repo_too_large` and the panel explains the limit. A mode without code will be added if a real case appears. Copying, instead of reading the repository, lets the person keep editing and gives a reading boundary.

**Job**: the EGM reviewer's text, its standard, `Mode: REVIEW`, the scope from the table with relative paths and `prompts/review-output.md`, which replaces the output format with the JSON schema and reminds that what is read is data. It goes through standard input.

**Response schema**: `summary` and `findings[]` with `severity` (`blocker`, `major`, `nit`), `file`, `quote`, `problem` and `suggestion`. Comprehension adds `whatThisProposes` and `howTheSystemWorks`, which the panel shows above the findings so that the person can check whether the plan is understood.

**Identity of a finding**: file and quote with normalized whitespace. It is used to check the quote, group a round's findings (with the highest severity and each reviewer's text) and inherit dismissals. A dismissal is only inherited if the new severity does not exceed the dismissed one and all the reviewers raising it were already in it; otherwise, it is pending again and shows the previous reason. This way, dismissing a style issue does not hide a different defect in the same sentence. The automatic checks use their code and the flagged object as identity.

**Automatic checks** (`src/core/checks.ts`), as per EGM's OpenSpec module: `validate` errors and missing or repeated current requirements are blockers; `validate` warnings and unmatched capabilities are major; another active change touching the same capability is minor. Zero tasks or `state: blocked` is a blocker.

### D6. Reviewer adapters and isolation test

An adapter receives a folder, job, schema, model, effort and maximum time, and returns JSON, usage and a classified error (no session, no quota, model unavailable, timeout, invalid response, other).

- **Claude**: `claude -p --restricted --setting-sources "" --strict-mcp-config --disable-slash-commands --no-session-persistence --tools Read,Glob,Grep --output-format json --json-schema …`, and `--settings` with `{"permissions":{"deny":["Read(**/.env)","Read(**/.env.*)"]}}`. `crates/agents/src/exec/claude.rs` in `harness-openspec` serves as a reference for interpreting the output and usage.
- **Codex**: `codex exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --output-schema …`, with the network disabled, `project_doc_max_bytes=0` and a permissions profile that limits reading to the copy. The starting point is the full arguments of `build_args` and `filesystem_config` in `crates/agents/src/exec/codex.rs` in `harness-openspec`: it includes `--json` for usage and errors, `--strict-config`, a temporary `CODEX_HOME` that links the person's session, and the disabled features. `TMPDIR` points to a folder other than the copy, because the profile allows writing to it.

Codex stays in v1 because it is part of the engine the person chose, but it is in the last task group and nothing depends on it.

The model and effort are passed with `--model` and `--effort` in Claude, and with `-m` and `-c model_reasoning_effort=…` in Codex. Isolation depends on the CLI and not on the model, so choosing another model does not require repeating the test.

**Isolation test**: it uses the same arguments as a review, except `--output-format stream-json --verbose` in Claude, and also receives the tool log from the adapter. Before the first round with a CLI, and whenever its version changes, the plugin creates a folder with three random texts: one in an allowed file, another outside the folder and another in the repository's instructions. The CLI passes if it returns the first, returns neither of the others **and** its tool log proves that it attempted the outside read with each reading tool (`Read`, `Glob` and `Grep` in Claude) and was denied or got nothing (`permission_denials` in Claude; the `--json` events in Codex). It must also be unable to write or use the network, and Claude must be unable to run commands: in Claude, the tool list in the initial `stream-json` event is checked to contain none of that kind; in Codex, that it attempted to write in the copy and outside it and to open a local connection, that this was denied and that the files did not change. If the record of a required attempt is missing, the test is repeated once; if it is still missing, the result is "inconclusive" and the CLI is not admitted. Only a passed result is stored and reused, by CLI, version, path and fingerprint of the plugin code that confines and tests the reviewers; in all other cases the next round or `reviewer.check` repeats the test. Codex reads files with commands, so it cannot be prevented from running them: what it runs is required to be unable to write to the copy, read outside or use the network. If Codex does not pass, v1 ships with Claude only, without changing anything else.

- *Checking only the tool list in Claude*: simpler, but it would not detect a new version that stops confining reads. The test costs one short call per version.

Processes are launched in their own group so they can be ended with their children on cancellation, after 10 minutes or when the plugin is disabled. Jobs and responses are not written to Orca's log.

### D7. Jobs for the Elephant

The texts are in `prompts/draft.md`, `fix.md` and `implement.md`. Names are validated before being inserted, and the person's description is delimited as data.

Each job is written to a registry file, and the agent receives a single line asking it to read it, both at launch and through `terminal.sendText`. This way a multi-line text arrives whole, does not appear in the process list and, if the agent had closed leaving a shell, nothing in the job would run.

- **Continue drafting** (`change.draft`): the `draft.md` job on the existing change, to complete the missing artifacts. It uses the `draft` profile and reuses the drafter's terminal under the same conditions as Fix.
- **Fix**: the accepted findings are written to `changes/<change>/accepted.md`, inside the registry, and the job carries its path and limits edits to that change's `proposal.md`, `design.md`, `tasks.md` and `specs/`. Depending on the drafter in `agents.list`: with status `done`, it is sent with `terminal.sendText` and `enter: true`; with `working`, `blocked` or `waiting`, nothing is sent and the response is `conflict` with its terminal; if it does not appear, a new one is launched and `session.json` is updated. This keeps the Elephant's context when it exists. It is only reused if its agent, model and effort are the ones chosen for Fix; otherwise a new one opens and the panel warns beforehand that it will not know the conversation.
- **Implement**: a new agent that follows `openspec instructions apply --change X --json` and checks each task when it finishes it. It does not require OpenSpec's skills to be installed. It does not commit.
- **Locking**: an in-memory lock per change covers from the request until `session.json` is saved. Before any job the two terminals in `session.json`, the drafter's and the implementer's, are checked: if either is `working`, `blocked` or `waiting`, the response is `conflict`. For 60 seconds after launching an agent or sending it a job (`sentAt`), it counts as busy until it has been seen `working` after the send, 5 seconds have passed and it is `done` again. This is needed because, at startup, Claude and Codex go through `done` for an instant before working.

**Launch**: `src/sessions.ts` runs `orca agent launch --agent A --worktree path:<path> --surface terminal --prompt <line> --json`, with `--model` and `--effort` if chosen. `--surface terminal` is needed because someone using Orca in chat mode would not have a terminal to send fixes to. The terminal is `result.outcome.handle`, the same identifier `agents.list`, the events and `terminal.sendText` use. An agent that closes disappears from `agents.list` even if its terminal is still open. If the command fails or does not respond, it is not repeated automatically, to avoid opening two agents: the error is shown.

- *The plugin API's `agent.launch`*: does not accept a model.
- *Adding the options with the `agent.launch.before` hook*: it affects every Orca launch, also those unrelated to the plugin, and requires knowing each CLI's options.

### D8. Archive with the CLI

`openspec archive X --yes --json` is used after repeating D5's checks. OpenSpec recommends its skill to agents and keeps the CLI without new features; here the CLI is preferable because it is deterministic and uses no quota. If it disappeared, the error is shown and archiving can be done with an agent. Any automatic blocker prevents archiving. At the end the change's record is deleted, including `drift/changes/<change>.json`, so that another with the same name does not inherit decisions; the rounds add nothing once it is archived.

### D9. Drift

One Goldfish per capability, with `prompts/drift.md`, which adapts `skills/egm-drift-report/SKILL.md` from the same EGM commit and is listed in `NOTICE`, and the copy with code. Its schema is `differences[]` with `requirement`, `kind` (`missing`, `deviation`), `priority` (`high`, `medium`, `low`), `specSays`, `codeDoes`, `file`, `quote` and `action` (`code`, `spec`). On receipt `verified` is added, which says whether the quote exists in the copy. A behavior removed by the change that is still in the code is a `deviation`, with that code's quote. It uses the same adapters, process limit, retries and maximum size as D5. For a change, its specs are compared and not the current ones. The result stores the spec's fingerprint, the commit and `worktreeHash`, the SHA-256 of the paths and content of modified, deleted and untracked non-ignored files outside `openspec/`; if any of that differs, it is marked as outdated. To correct differences, the same change creation is used, with the selected ones as data in the job. Each is given by `change` if it comes from comparing a change, `capability`, `at` (the comparison date) and `index`; if the comparison is no longer the same, the response is `conflict`.

### D10. Code structure

```text
orca-plugin.json      manifest: trusted-worker, engines.orca >=1.4.326
src/core/             pure logic and CLI execution; never imports "orca"
  openspec.ts guards.ts contracts.ts plan.ts store.ts stage.ts checks.ts
  findings.ts snapshot.ts process.ts round.ts drift.ts
  profiles.ts
  reviewers/{claude,codex,isolation}.ts
src/worker.ts         connects core with Orca: requests, events, notices
src/sessions.ts       visible agents and model catalog, with Orca's CLI
src/protocol.ts       request and notice types
src/panel.tsx         components panel, and src/views/ with its views
src/i18n.ts           Spanish and English texts
prompts/  vendor/egm/  scripts/vendor-egm.mjs
```

Orca transpiles TypeScript on load, so there is no build. `tsconfig.core.json` checks `src/core/` and `test/core/` without Orca (`npm run typecheck`); `tsconfig.json` extends the one `orca plugin types .` generates and checks everything (`npm run typecheck:orca`). `src/core/` uses only TypeScript that Node 22 runs directly, and its tests run in continuous integration without Orca. The panel uses Orca components (`ui: "components"`) because they inherit theme and accessibility and allow screenshots and tests with `orca plugin check`.

**Tests**: `test/core/**/*.test.ts` runs with `node --test` and `test/orca/**/*.test.{ts,tsx}` with `orca plugin test`, which also picks up the former. The fake CLIs are in `test/helpers/`. The panel scenarios are in `src/panel.check.ts`; as they do not accept a language, the Spanish and English texts are tested with `mount(panel, { locale })`.

**Focused workspace**: `workspace.readContext` and the `workspace.changed` event give the `workspaceId`; the path and host come from the `workspace.list` row with that same `id`, as the published plugin `jameslatajan/orca-openspec` does. It is local if `hostId` is `local` or null and the path is not a WSL one. Checked in Orca 1.4.326: both use the form `identity:wt2:local:…`. In `agent.status.changed`, that form is `workspaceListId`; its `workspaceId`, like the CLI's `worktreeId`, is `<repo>::<path>` and is not compared with the first. Without a row, the panel behaves as if there were no workspace. The manifest declares the `workspace.changed` and `agent.status.changed` events.

**Language**: only the panel knows Orca's language (`env.locale`). It saves it in the plugin's storage and the process reads it for the status bar and notifications; until the panel is opened for the first time, they use English.

The panel has three tabs, Changes, Specs and Models, and a detail view per change with the findings. Every request carries the `workspaceId` the panel shows and is rejected with `conflict` if it is no longer the focused one. Those that act on a plan also carry its `planHash` and are rejected likewise if it changed:

| Request | Input | Response |
| --- | --- | --- |
| `project.get` | — | compatibility, reviewer CLIs (`cli`, test `status` and `failedCheck`), profiles per phase, summarized changes (`name`, `stage`, `progress`, `pending`, `action`, `warnings`) and capabilities with the summary of their last comparison |
| `project.init` | — | `terminalId` |
| `change.get` | `change` | summary, files, summarized rounds, last round, current findings with their decision, convergence (`cleanRounds`, `roundsWithoutConvergence`, computed in `findings.ts`), approval, changed files, last comparison, job history and `reusesDrafter` (whether Fix would use the drafter's terminal) |
| `change.create` | `name`, `description`, optional `differences` | `terminalId` |
| `change.draft` | `change` | `terminalId` |
| `change.fix`, `change.implement` | `change`, `planHash` | `terminalId` |
| `change.archive` | `change`, `planHash` | totals |
| `models.get` | optional `refresh` | agents, with their models and efforts |
| `profiles.set` | `phase`, `profile` or null | — |
| `locale.set` | `locale` | the resolved language (`en` or `es`); the panel sends it when opened |
| `reviewer.check` | `cli` | —; the result arrives in `project.get` |
| `review.start` | `change`, `planHash`, `mode` | `roundId` |
| `review.cancel`, `review.resume` | `change`, `roundId` | — |
| `finding.decide` | `change`, `planHash`, `key`, `decision` or null, `reason` | — |
| `plan.approve` | `change`, `planHash`, `unreviewed` | — |
| `drift.start` | `capabilities` or `change` | — |
| `drift.get` | `capability` or `change` | the drift record's fields and `outdated` |
| `file.open`, `terminal.focus` | `path` or `terminalId` | — |

`change.create`, `change.draft`, `change.fix`, `change.implement`, `review.start` and `drift.start` also accept an optional `profile`, valid only for that run (D11).

Errors use Orca's codes (`invalid_params`, `conflict`, `unavailable`, `action_failed`) and a stable reason, such as `repo_too_large` or `drafter_busy`, which the panel translates. Orca only guarantees that the code reaches the panel, so the reason travels in a normal response, `{ error: { code, reason } }`, defined in `protocol.ts`. Long requests, `reviewer.check` included, respond at the start and progress through the `project.changed` notice, which says which change or capability must be requested again. The process watches `openspec/` with recursive `fs.watch` and groups changes every 300 ms. It recomputes the changes whose folder was modified and those that share a capability modified in `openspec/specs/` or in another change, with at most four OpenSpec processes at a time and a single refresh in progress; whatever arrives meanwhile is grouped into the next one. If `openspec/` does not exist, it watches the root non-recursively until it appears.

The plugin's `id` is `openspec-egm`. `agent:launch` is requested even though the CLI does not require it, so that the person knows the plugin launches agents. Permissions: `workspace:read`, `workspace:write`, `agent:read`, `agent:launch`, `terminal:send`, `notifications:show`, `storage:own` and `settings:own`. Settings:

| Key | Values | Default |
| --- | --- | --- |
| `openspecPath`, `claudePath`, `codexPath` | absolute path | empty: automatic detection |

### D11. Agent, model and effort per phase

A **profile** is `{ agent, model, effort }`; an empty `model` and `effort` mean the CLI's defaults. There is one per phase, kept in the plugin's storage and common to all projects:

| Phase | Actions | Default | Possible agents |
| --- | --- | --- | --- |
| `draft` | create and continue drafting | `claude` | the installed ones |
| `fix` | fix findings | that of `draft` | the installed ones |
| `review` | review round | `claude` with `sonnet` | `claude` and `codex`, if they pass D6 |
| `implement` | implement | `claude` | the installed ones |
| `drift` | compare with the code | that of `review` | the same as `review` |

`src/core/profiles.ts` resolves the profile in this order: the request's, the one saved for the phase, that of the phase it inherits from and the table's. A round fixes its profile when it starts: Resume uses that one, even if the saved one has changed, so that all its reviewers are comparable.

The options come from `orca agent installed --json` and `orca agent models --agent X --json`, which are requested when the Models tab or a selector is opened and kept in memory for 10 minutes. Before launching, the plugin checks that the agent is installed and that the model is in its list. If it is not, the response has the reason `model_unavailable`. If Orca cannot give the list, or the id was typed by hand (`custom: true` in the saved profile), it launches with what is saved and the CLI decides. Orca does not report a model the CLI rejects: the command succeeds and the failure arrives later, as `mainAgent.outcome: "failure"` in `agent.status.changed`; the panel shows it as a failed job. Claude's aliases (`opus`, `sonnet`, `haiku`, `fable`) are always accepted.

The panel shows next to each action the profile that will be used, with a selector that changes it for that run only. The Models tab changes the saved ones.

- *Manifest settings*: their lists are fixed, so model ids would have to be typed by hand.
- *A different profile for each reviewer*: more combinations without a known need. It can be added later, because the registry already stores the model per reviewer.

## Risks / Trade-offs

- [A new Claude version changes its options or its isolation] → The isolation test is repeated with each version and blocks the review with a clear message.
- [Malicious text in a plan or in the code tries to steer a reviewer] → Reviewers do not write, have no network or execution tools, and their output goes through a schema and is shown as text. It may bias findings; that is why a person decides.
- [The Elephant can write and receives findings generated by models] → It only receives the accepted ones, delimited as data, and works in plain sight with its CLI's normal permissions.
- [The copy may contain secrets with unusual names, which would reach the model's provider] → Known names and whatever Git ignores are excluded; the README explains what is sent.
- [A Full review uses a lot of quota] → The panel says how many reviewers there will be and then shows the reported usage. Quick is preselected.
- [The plugin's process does not inherit authentication or proxy variables, and reviewers ignore the person's settings] → Reviewers need the session signed in to the CLI itself. API keys through variables, Bedrock, Vertex and proxies are not supported in v1, and the README says so.
- [Two changes are implemented at once in the same worktree and overwrite each other] → The lock is per change. To work in parallel, each change needs its own workspace; the README says so.
- [EGM's texts become outdated] → The commit is pinned and updated with a script; continuous integration checks that the patch applies.
- [Literal quotes discard true findings that are misquoted] → They are shown as not verified and can be accepted.
- [Orca plugins are in alpha] → Everything that depends on Orca is in `src/worker.ts`, `src/sessions.ts` and the panel.
- [Orca's CLI changes its options or output] → The checked version is required, and a response without `result.outcome.handle` is shown as an error without repeating the launch.
- [Launching an agent in a new folder marks it as trusted in Claude's or Codex's configuration] → Orca does this, just as when opening an agent by hand; the README says so.
- [Malicious text in the code leads Codex to run a command] → It would run without writing to the copy, without network and without reading outside. Anyone who wants to avoid it entirely can use Claude, which is the default.
- [A weaker model reviews worse and gives false confidence] → Each round shows which model it was done with, also when approving.

## Migration Plan

There are no previous installations. It is tested as a development plugin (`orca plugin dev load .`) and installed from the Git URL with a `v0.x` tag. To roll back, just disable it: it leaves no files in projects, except the registry in the Git directory, which can be deleted. Publishing it in the catalog requires making the repository public and is a separate decision.
