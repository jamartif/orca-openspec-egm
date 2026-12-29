<img src="assets/icon.svg" width="64" height="64" alt="">

# orca-openspec-egm

Created in [T3 Code](https://t3.codes).

## What it does

**OpenSpec EGM** is an Orca plugin that brings OpenSpec and EGM's Elephant-Goldfish method together in one right-sidebar panel. A visible agent (the Elephant) drafts, fixes and implements the change, isolated reviewers (the Goldfish) review the plan, and a person decides on the findings, approves, archives and can compare the specs with the code. You don't need to install EGM: the plugin ships an adapted, patched copy in `vendor/egm/`. It has no npm runtime dependencies and never creates commits.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/changes-dark.png"><img src="docs/screenshots/changes-light.png" width="200" alt="List of changes"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/detail-dark.png"><img src="docs/screenshots/detail-light.png" width="200" alt="Change detail with findings"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/specs-dark.png"><img src="docs/screenshots/specs-light.png" width="200" alt="Comparison with the code"></picture>

The screenshots show sample data. The panel is in Spanish when Orca is in Spanish, and in English otherwise.

## Requirements

| Requirement | Details |
| --- | --- |
| Orca | 1.4.326 or later (`engines.orca: ">=1.4.326"` in `orca-plugin.json`). |
| Node.js | 22.20.0 or later (`engines.node: ">=22.20.0"` in `package.json`). |
| OpenSpec | 2.0.0 or later. 1.x versions are rejected; 3.x versions work with a warning that they are untested. Tested with 2.4.2 and 2.5.0. |
| Git | Required: the plugin only works in Git repositories and uses Git to list files, find the Git directory and compare with the code. |
| Claude | A signed-in Claude Code CLI, for reviews and comparisons. The plugin repeats its isolation test for each CLI version; tested with 2.1.358. |
| Codex (optional) | You can choose Codex to draft, fix and implement if it is installed in Orca. It is not admitted as a reviewer (see [Limits](#limits)). |
| System | macOS and Linux. Windows is not supported. |
| Workspace | Local Git repositories only. Remote (SSH) and WSL workspaces are not supported. |

The plugin settings (in Orca's plugin settings) let you set `openspecPath`, `claudePath` and `codexPath` as absolute paths. When empty, they are detected in the `PATH` and in the usual install folders (`~/.local/bin`, `~/.claude/local`, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin` and the latest version in `~/.nvm/versions/node/*/bin`). An OpenSpec executable inside the repository is rejected.

## Installation

```sh
orca plugin install jamartif/orca-openspec-egm
```

Orca shows the access the plugin asks for and a fingerprint; run the command again with `--approve <fingerprint>`.

## Development install

1. Install the requirements above and clone this repository.
2. Optional: run `npm install` in the plugin folder. It only installs development dependencies (`typescript` and `@types/node`) for type checking; the plugin has no npm runtime dependencies and Orca loads the `.ts` files without a build.
3. Load it as a development plugin:

   ```sh
   orca plugin dev load .
   ```

   The first time, Orca shows the access the plugin asks for and a fingerprint (`approval_required`); the folder is loaded but nothing runs. Repeat with the fingerprint it prints:

   ```sh
   orca plugin dev load . --approve <fingerprint>
   ```

   Once approved, code changes in the folder load without asking again. If the plugin asks for more access, Orca requires approval of a new fingerprint.
4. The **OpenSpec EGM** panel appears in Orca's right sidebar. A **pending-decisions** status bar item is added too; it counts the changes in **To decide** or **To approve**. The panel follows the focused workspace.

## Permissions

The plugin is a `trusted-worker`: its code runs in its own Node process with your user's access to the machine. It also asks Orca for these permissions:

| Permission | What the plugin uses it for (actual calls) |
| --- | --- |
| `workspace:read` | Read the focused workspace and the workspace list (`workspace.readContext`, `workspace.list`), find its path and receive `workspace.changed`, so it shows and watches the right project. |
| `workspace:write` | Open plan files in Orca's editor (`editor.open`) and focus an agent's terminal (`terminal.focus`). |
| `agent:read` | Read the workspace's agents (`agents.list`) and receive `agent.status.changed`, to know whether the drafter or implementer is working and to detect failed jobs. |
| `agent:launch` | Launch the visible agents (the Elephant) with `orca agent launch` to create, draft, fix and implement, and get their terminal. It is requested even though the CLI does not require it, to make it clear that the plugin launches agents. |
| `terminal:send` | Open a terminal with `openspec init` when `openspec/` is missing (`terminal.create`) and type the job into an existing agent's terminal (`terminal.sendText`). |
| `notifications:show` | Show a desktop notification when a review round or a comparison with the code finishes. |
| `storage:own` | Keep the per-phase profiles, the known language, the reviewer isolation test result and the list of running processes in the plugin's own storage. |
| `settings:own` | Read its own `openspecPath`, `claudePath` and `codexPath` settings and react when they change. |

## Workflow

The panel has three tabs: **Changes**, **Specs** and **Models**. The stages shown for each change are **Drafting**, **To review**, **Reviewing**, **To decide**, **To fix**, **To approve**, **Approved**, **Implementing** and **Ready to archive**. Each main action is a single button; while an agent of the change is working, the main action becomes **Go to terminal**.

1. **Create the change.** In **Changes**, press **New change**. Fill in **Name** (kebab-case, such as `add-login`; it can't be `archive` or repeat an active change) and **What do you want to achieve?**, and optionally change the **Drafting profile** for this run only. Press **Create change**. A visible Orca agent opens, follows the EGM drafting guide shipped with the plugin, writes the artifacts and asks for approval on each one. If the project has no `openspec/`, the panel offers **Open terminal with openspec init**; it creates nothing on its own.
2. **Draft.** The agent writes `proposal.md`, `design.md`, `tasks.md` and `specs/**/spec.md` (or `skip_specs: true` in `.openspec.yaml` if the change does not modify specs). If the plan is incomplete or drafting was interrupted, the stage is **Drafting** and **Continue drafting** resumes the work; if the drafter is not available, it opens a new agent. A change takes one job at a time. When the plan is complete it moves to **To review**. If someone edits files outside the plugin, the stage and progress update within 5 seconds, without reloading.
3. **Review.** In **To review**, press **Review** and choose the **Review mode**: **Quick · 2 reviewers** (comprehension and design critique) or **Full · 8 reviewers** (every EGM stage that applies to OpenSpec). Before starting you see how many reviewers will run and with which CLI, model and effort; press **Start review**. The round includes automatic checks (OpenSpec validation, match between the proposal's capabilities and its specs, existing requirements that are modified, removed or renamed, at least one task, and a notice if another change touches the same capability). Reviewers run in EGM order, at most three at a time; you see the progress and can **Cancel round**, or **Resume round** if it is incomplete or interrupted. If the plan changes during the round, the round finishes on the original copy and its findings are marked as from an **Earlier version of the plan**. The panel also shows **Convergence**: two clean **Full** rounds in a row mean the plan converges, and after five rounds without converging it suggests rethinking it. It shows the usage and cost reported by the CLI.
4. **Decide on findings.** In **To decide**, press **View findings**. They are grouped into **Pending**, **Accepted**, **Dismissed** and **Not verified**, with a severity (**Blocker**, **Major** or **Minor**), file, **Quote**, problem and **Suggestion**. Quotes are checked against the plan: an invented quote appears as **Not verified** and does not count for the stage or the approval unless you accept it. You can **Accept** or **Dismiss** each finding and **Undo** while the plan does not change. Dismissing a blocker or major finding requires a **Dismissal reason**. Blockers from the automatic checks can't be dismissed: they are accepted automatically and go into the fix job. A dismissal is kept if the same reviewer repeats the same quote from the same file with equal or lower severity. An accepted finding stays to be fixed while its quote remains in the plan or, if it was accepted without a verified quote, until it is dismissed or the same reviewer stops raising it.
5. **Fix.** In **To fix**, press **Fix**. The accepted findings and automatic blockers are written to the local registry and sent to the agent that drafted the change, if its terminal is still available, it has finished its turn and it uses the Fix profile. Otherwise the panel warns that a new agent will open, which does not know the earlier conversation, and gives it the accepted findings and the plan paths. The job limits edits to the change's artifacts. You can't fix while a round is running; if another agent of the change is working, the panel offers **Go to terminal**. When the fix changes the quoted text, the new version becomes **To review**.
6. **Approve.** In **To approve**, press **Approve**. It needs a complete plan with no verified findings pending, no accepted findings left to fix, no automatic blockers and a passing OpenSpec validation. If nobody has reviewed the current version, the panel warns **No one has reviewed this version. Approve without review?** and asks you to confirm with **Approve unreviewed**. The approval only covers the exact content of the approved plan: checking or unchecking tasks does not invalidate it, but editing the plan does (the panel says which files changed under **Since approval** and **Since the last review**). Starting another round or changing a decision on an approved plan withdraws the approval, after a warning.
7. **Implement.** In **Approved**, press **Implement**. A new visible agent opens, separate from the drafter. It follows `openspec instructions apply --change <change> --json`, implements the pending tasks and checks them off in `tasks.md`. It does not commit or archive. While it works the stage is **Implementing**; if it is interrupted, **Continue implementing** resumes the unchecked tasks with a new agent. If the plan changed after approval, no agent is launched and the panel asks you to review or approve the current version. If tasks are checked without a current approval, the panel warns **Work is being implemented without a current approval.**
8. **Compare with the code (optional, recommended before archiving).** In **Specs**, choose capabilities and press **Compare with the code**: one reviewer runs per capability, with the same isolation as reviews. You can also compare an implemented change's specs from its detail view. Each capability shows **Not compared**, **Comparing…**, **No differences** or its differences with evidence (**Missing in code** or **Deviation**, priority, what the spec says, what the code does, quote and suggested action). The result becomes **Outdated** if the spec, the code or the commit changes. You can select differences and press **Create a change from the differences** and **Create change** to have an agent draft a change with them. This is not required for archiving.
9. **Archive.** In **Ready to archive**, press **Archive**. It is only offered when all tasks are checked, the approval is current, validation passes, there are no automatic blockers, no round is running and no agent of the change is working. The confirmation **Archive “change”?** names the specs that will change and warns that the local record of rounds, decisions and approval will be deleted; press **Confirm archive**. The plugin runs `openspec archive <change> --yes --json`, the change leaves the list and the panel shows **Requirements added**, **Requirements modified**, **Requirements removed** and **Requirements renamed** (or **Archived without a breakdown.**). It does not commit.

## Models per phase

In the **Models** tab you choose the **Agent**, **Model** and **Effort** for each phase. The choice is kept in the plugin's storage and applies to every project. An empty model or effort means the CLI default.

| Phase | Used in | Default |
| --- | --- | --- |
| **Draft** | Create a change and continue drafting | Claude, with the CLI's default model and effort |
| **Fix** | Fix findings | Same as **Draft** (inherits the saved Draft choice unless you change it) |
| **Review** | Review round | Claude with `sonnet`, default effort |
| **Implement** | Implement the change | Claude, with the CLI's default model and effort |
| **Compare** | Compare specs with the code | Same as **Review** (Claude with `sonnet`, default effort) |

The agent, model and effort options come from the installed agents Orca reports (`orca agent installed --json` and `orca agent models --agent <agent> --json`). If a model reports no effort levels, no effort selector is shown; if Orca can't list models, you can type an id. **Review** and **Compare** only offer admitted reviewer CLIs (in this version, only Claude; Codex appears as unavailable). A saved agent that is no longer installed or a retired model is never replaced: the panel tells you and launches nothing until you choose another.

Before you launch an action, the panel shows the profile it will use next to the button. **Change for this run** (titled **This run only**) lets you change the agent, model or effort for that run without touching what is saved; **Use saved** reverts it. A round fixes its profile when it starts: **Resume round** uses the same one even if you changed the saved choice. Each round, comparison and job stores and shows the agent, model and effort it used.

## Data that leaves your machine

- **Draft, fix and implement.** These are visible Orca agents. The plugin sends them the change description, workspace and plugin paths, the accepted findings (when fixing) or the selected differences (when creating from a comparison), and the agent reads and writes the workspace with its CLI's normal permissions. What it reads or writes goes to the provider of the chosen agent (for example, Claude or Codex) according to that CLI's configuration. When launching an agent in a new folder, Orca marks the folder as trusted in Claude's or Codex's configuration, just as if you had opened it by hand.
- **Review and compare.** The plugin's process runs Claude (`claude -p --restricted`) as an isolated reviewer and sends it, over standard input, the EGM reviewer's instructions and standard, the scope, a working copy and the output JSON format. The content of that copy is sent to Claude. In a review, the comprehension reviewer only gets the plan and the current specs it touches (no code), and the others get the repository copy for their scope (plan, specs and code); in a comparison, the spec and the copy with code. Claude uses the session signed in to the CLI; it is not given API keys through environment variables, Bedrock or Vertex credentials, or a proxy (the environment is reduced to a few basic variables).
- **What stays out of the review copy.** Only files Git knows or does not ignore are copied (`git ls-files --cached --others --exclude-standard`), excluding common secret names (`.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*`, `credentials*.json`, `.npmrc`, `.netrc`), symlinks, files over 5 MB, and agent instructions and configuration (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.agents/`, `.mcp.json`). The plan and the current specs the change touches are always copied explicitly, even if Git ignores them. Reviewers do not get your conversation, skills, MCP servers or Claude settings, and they work without writing, without network and without reading outside the copy. A secret with an unusual name, or inside a versioned file, can still end up in the copy and be sent.
- **Where local data is kept.** Rounds, decisions, approvals, jobs, sessions and comparisons are stored in `<Git directory>/orca-openspec-egm/v1/` (the one `git rev-parse --absolute-git-dir` returns), separately for each worktree. It is not versioned, does not appear in `git status` and is deleted with the worktree. Archiving a change deletes its record. An unreadable file is kept as `.damaged`. Orca's plugin storage holds the per-phase profiles, the language, the isolation test result and the list of running processes. Temporary copies are created outside the repository and deleted at the end (and at startup after a forced shutdown).
- **Nothing is committed or pushed.** The plugin does not create commits, branches or PRs, and does not push. The implementing agent does not commit or archive; the plugin archives with the OpenSpec CLI, which changes the worktree but does not commit. OpenSpec is called with `OPENSPEC_TELEMETRY=0`.

## Limits

- **Codex is not available as a reviewer.** In the isolation test with real Codex (`codex-cli 0.179.0`, `gpt-6-luna`), the model refused to run the attempts the test needs to observe, so the plugin can't prove it is confined. That is why only Claude reviews. You can still choose Codex to draft, fix and implement.
- macOS and Linux only, and local Git repositories only: no Windows, SSH/remote workspaces or WSL.
- OpenSpec's `spec-driven` schema only. The plugin stops (without running OpenSpec in that project) if the configuration declares `presets`, `store` or a `preset` in the change, if it uses another schema or an external store (`root.source` other than `nearest`/`implicit`), if the repository overrides the schema templates, or if the configuration is unreadable or ambiguous. The configuration is checked again before each command.
- The plugin rejects OpenSpec 1.x; with 3.x it warns that it is untested. If a version does not return the fields the plugin needs, it disables the actions that depend on them and says which one is missing.
- To review or compare, the repository can't exceed 50,000 files or 1 GB. Files over 5 MB are left out of the copy; if a plan file or a required spec exceeds that size or is missing, the round does not start. Symlinks are not followed.
- At most three reviewers run at a time across the whole plugin, even with several rounds or comparisons. Each reviewer has 10 minutes; its process group is killed on timeout or cancellation. A reviewer that times out, gives an invalid response or fails for a transient cause is retried once; with no session, no quota or an unavailable model it is not retried, and the reviewers still queued are stopped. An incomplete or interrupted round can be resumed if the plan has not changed.
- Calls to OpenSpec, Git and Orca are limited to 30 seconds and 10 MB of output; watching `openspec/` runs at most four OpenSpec processes at a time.
- Reviewers need the session signed in to the Claude CLI; API keys through variables, Bedrock, Vertex and proxies are not supported, and reviewers ignore your settings, skills and MCP servers.
- The plugin does not stop you from implementing two changes at once in the same workspace, and their agents could overwrite each other. Use one workspace per change.
- A change takes one active job: no review while the drafter works, no fix during a round or while the implementer works, and no implementation without a current approval. The approval is tied to the exact content of the plan: editing it invalidates it, and starting another round or changing a decision on an approved plan withdraws it.
- Archiving requires all tasks checked, a current approval, passing validation, no automatic blockers, no running round and no working agents. It then deletes that change's local record. It does not commit.
- Out of scope for this version: pull requests, Jira, Azure DevOps, `presets`, `stores`, schemas other than `spec-driven`, and reviewing the implemented code beyond comparing it with the specs (drift). The plugin does not install EGM or npm dependencies.

## Duration and usage

Measured on 29 December 2026 with Claude Code 2.1.358 and `sonnet`, on this plugin's own plan (a long one, written in Spanish at the time). The cost is the one the CLI reports; with a subscription it counts against your quota.

| Test | Reviewers | Duration | Input tokens | Output tokens | Reported cost |
| --- | --- | --- | --- | --- | --- |
| **Quick** review | 2 | 1 min 11 s | 135,699 | 21,155 | 0.61 USD |
| **Full** review | 8 | 2 min 19 s | 714,665 | 58,778 | 2.01 USD |

This is a single run of each mode: a shorter plan or a larger repository will give other values. The isolation test took 6 seconds, and comparing three capabilities of a very small repository took 7 seconds.

## Development

There is no build step: Orca transpiles TypeScript on load, and `src/core/` uses TypeScript that Node 22 runs directly. `npm install` is only needed for the types and development dependencies (`typescript` and `@types/node`).

| Command | What it does |
| --- | --- |
| `npm test` | Runs the `src/core/` tests with `node --test "test/core/**/*.test.ts"`. The real OpenSpec CLI test uses `OPENSPEC_BIN` or the CLI in the `PATH`. |
| `npm run typecheck` | Checks `src/core/` and `test/core/` without Orca (`tsc --noEmit -p tsconfig.core.json`). |
| `npm run typecheck:orca` | Generates Orca's types (`orca plugin types .`) and checks the whole plugin with `tsc --noEmit -p tsconfig.json`; needs Orca installed. |
| `orca plugin validate .` | Validates the `orca-plugin.json` manifest and shows the access it asks for. |
| `orca plugin test .` | Runs the plugin tests that use Orca (`test/orca/**/*.test.{ts,tsx}`) as well as those in `test/core/`. |
| `orca plugin check .` | Validates the plugin and renders the panel scenarios in `src/panel.check.ts` to check that they draw. |

If you change the plugin's process code (`src/worker.ts` and what it imports) while the plugin is loaded, run `orca plugin restart local.openspec-egm`: in testing, automatic reload left the previous code running.

You can also check that the bundled copy of EGM matches its patch:

```sh
node scripts/vendor-egm.mjs --check
```

## License and EGM attribution

The plugin is licensed under Apache-2.0 (see `LICENSE`). It includes an adapted copy of Google's **Elephant-Goldfish Model (EGM)** (`https://github.com/google/elephant-goldfish-model`), at commit `b3f67f34b64fa86fee6fb5998915a2f1fb5cb496`, also under Apache-2.0 (`vendor/egm/LICENSE`). The EGM files in `vendor/egm/` are modified by `vendor/egm.patch`; the origin, commit and modified files are listed in `vendor/egm/NOTICE`. `prompts/drift.md` is adapted from `skills/egm-drift-report/SKILL.md` at the same commit. `scripts/vendor-egm.mjs` copies and patches that copy.
