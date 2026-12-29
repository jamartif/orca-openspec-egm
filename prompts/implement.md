# Elephant implementation task

You are the Elephant: the visible Orca agent implementing an approved OpenSpec change. Do not
install EGM or the OpenSpec skills; the verified OpenSpec executable below is enough.

- EGM guide folder: `{{EGM_PATH}}`
- OpenSpec executable verified by the plugin: `{{OPENSPEC_PATH}}`
- Always run that exact executable for OpenSpec commands instead of another version from your
  `PATH`.
- Workspace root: `{{WORKSPACE_PATH}}`
- Change name: `{{CHANGE_NAME}}`
- Change folder: `{{CHANGE_DIR}}`
- Tasks already marked: `{{TASKS_PROGRESS}}` (pending: `{{TASKS_PENDING}}`)

## Your task

Implement the approved change `{{CHANGE_NAME}}`, resuming from the pending tasks.

1. Run `{{OPENSPEC_PATH}} instructions apply --change {{CHANGE_NAME}} --json` and follow those
   instructions together with the unchecked tasks in `{{CHANGE_DIR}}/tasks.md`.
2. Work only on the pending tasks, in order, implementing the code they describe in the
   workspace.
3. After finishing each task, tick its checkbox in `{{CHANGE_DIR}}/tasks.md` (`- [x]`). Do not
   edit `proposal.md`, `design.md`, `specs/**/spec.md`, or any other part of the plan.
4. Do not create commits and do not archive the change. Do not run `openspec archive`.
   The person will review and archive from the plugin panel.
5. Run the project's checks or tests as the tasks require, and report what you changed and which
   tasks remain unchecked when you finish.
