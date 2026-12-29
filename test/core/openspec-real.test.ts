import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { buildChildPath, findExecutable, getVersion, instructionsApply, list, status, templates, validate, archive } from '../../src/core/openspec.ts';
import { run } from '../../src/core/process.ts';
import { makeTempDir, removeDir, writeText } from '../helpers/temp.ts';

const PROPOSAL = `# Proposal

## Why

Demo.

## What Changes

- Add demo capability.

## Capabilities

### New Capabilities

- \`demo\`: demo capability.

### Modified Capabilities

None.
`;

const DESIGN = `# Design

## Decisions

### D1. Demo

Demo decision.
`;

const SPEC = `# Spec Delta

## ADDED Requirements

### Requirement: Demo
The system SHALL demonstrate behavior.

#### Scenario: Works
- **WHEN** demo runs
- **THEN** it works
`;

const TASKS = `# Tasks

## 1. Work

- [ ] 1.1 Do the work.
`;

test('real OpenSpec CLI: create, validate, query, archive, and skip_specs', async (t) => {
  const project = await makeTempDir('orca-openspec-egm-real-');
  t.after(() => removeDir(project));
  await mkdir(project, { recursive: true });

  const configuredBin = process.env.OPENSPEC_BIN?.trim() ?? '';
  let executable: string;
  if (configuredBin.length > 0) {
    const found = await findExecutable('openspec', {
      configuredPath: path.resolve(configuredBin),
      repoRoot: project,
    });
    if (!found.ok) {
      throw new Error(`OPENSPEC_BIN is not usable: ${found.error.message}`);
    }
    executable = found.value.path;
  } else {
    const found = await findExecutable('openspec', { repoRoot: project });
    if (!found.ok) {
      if (process.env.CI) {
        throw new Error(`OpenSpec CLI is required in CI: ${found.error.message}`);
      }
      t.skip(`OpenSpec CLI not found, skipping real CLI test: ${found.error.message}`);
      return;
    }
    executable = found.value.path;
  }

  const cliRun = async (args: readonly string[]) => {
    const childPath = await buildChildPath(executable, { repoRoot: project });
    return run(executable, args, {
      cwd: project,
      env: {
        PATH: childPath,
        OPENSPEC_TELEMETRY: '0',
        NO_COLOR: '1',
        CI: '1',
      },
    });
  };

  await run('git', ['init', '-q'], { cwd: project });

  const init = await cliRun(['init', '--tools', 'none', '--no-animation', '--language', 'Spanish', '.']);
  assert.equal(init.failure, null, init.error);
  assert.equal(init.code, 0, init.stderr || init.stdout);

  const base = { cwd: project, repoRoot: project };

  const version = await getVersion(executable, base);
  assert.equal(version.ok, true);
  if (!version.ok) return;
  assert.match(version.value.version, /^2\./);
  assert.equal(version.warning, undefined);

  const templatesResult = await templates(executable, base);
  assert.equal(templatesResult.ok, true);
  if (!templatesResult.ok) return;
  for (const id of ['proposal', 'specs', 'design', 'tasks'] as const) {
    assert.equal(templatesResult.value[id].source, 'package');
  }

  const created = await cliRun(['new', 'change', 'demo-change', '--description', 'Demo', '--json']);
  assert.equal(created.code, 0, created.stderr || created.stdout);
  const changeDir = path.join(project, 'openspec', 'changes', 'demo-change');
  await writeText(path.join(changeDir, 'proposal.md'), PROPOSAL);
  await writeText(path.join(changeDir, 'design.md'), DESIGN);
  await writeText(path.join(changeDir, 'tasks.md'), TASKS);
  await writeText(path.join(changeDir, 'specs', 'demo', 'spec.md'), SPEC);

  const listed = await list(executable, base);
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.deepEqual(listed.value.changes, [
    { name: 'demo-change', completedTasks: 0, totalTasks: 1 },
  ]);

  const statusResult = await status(executable, 'demo-change', base);
  assert.equal(statusResult.ok, true);
  if (!statusResult.ok) return;
  assert.equal(statusResult.value.schemaName, 'spec-driven');
  assert.equal(statusResult.value.artifacts.proposal.status, 'done');
  assert.equal(statusResult.value.artifacts.specs.status, 'done');
  assert.equal(statusResult.value.artifacts.design.status, 'done');
  assert.equal(statusResult.value.artifacts.tasks.status, 'done');

  const validated = await validate(executable, 'demo-change', base);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  assert.equal(validated.value.items[0]?.valid, true);
  assert.deepEqual(validated.value.items[0]?.issues, []);

  const instructions = await instructionsApply(executable, 'demo-change', base);
  assert.equal(instructions.ok, true);
  if (!instructions.ok) return;
  assert.equal(instructions.value.state, 'ready');
  assert.deepEqual(instructions.value.progress, { total: 1, complete: 0 });

  await writeText(
    path.join(changeDir, 'tasks.md'),
    TASKS.replace('- [ ] 1.1', '- [x] 1.1'),
  );
  const listedDone = await list(executable, base);
  assert.equal(listedDone.ok, true);
  if (listedDone.ok) {
    assert.equal(listedDone.value.changes[0]?.completedTasks, 1);
  }
  const instructionsDone = await instructionsApply(executable, 'demo-change', base);
  assert.equal(instructionsDone.ok, true);
  if (instructionsDone.ok) {
    assert.deepEqual(instructionsDone.value.progress, { total: 1, complete: 1 });
  }

  const archived = await archive(executable, 'demo-change', base);
  assert.equal(archived.ok, true);
  if (!archived.ok) return;
  assert.equal(archived.value.archivedWithoutBreakdown, false);
  assert.ok(archived.value.totals !== null);
  assert.equal(archived.value.totals.added, 1);
  await readFile(path.join(project, 'openspec', 'specs', 'demo', 'spec.md'), 'utf8');

  const listedAfterArchive = await list(executable, base);
  assert.equal(listedAfterArchive.ok, true);
  if (listedAfterArchive.ok) assert.deepEqual(listedAfterArchive.value.changes, []);

  const skipCreated = await cliRun([
    'new',
    'change',
    'skip-change',
    '--description',
    'Skip',
    '--json',
  ]);
  assert.equal(skipCreated.code, 0, skipCreated.stderr || skipCreated.stdout);
  const skipDir = path.join(project, 'openspec', 'changes', 'skip-change');
  const metadataPath = path.join(skipDir, '.openspec.yaml');
  const metadata = await readFile(metadataPath, 'utf8');
  await writeText(metadataPath, `${metadata.trimEnd()}\nskip_specs: true\n`);
  await writeText(path.join(skipDir, 'proposal.md'), PROPOSAL);
  await writeText(path.join(skipDir, 'design.md'), DESIGN);
  await writeText(path.join(skipDir, 'tasks.md'), TASKS);

  const skipList = await list(executable, base);
  assert.equal(skipList.ok, true);
  if (skipList.ok) {
    assert.deepEqual(skipList.value.changes, [
      { name: 'skip-change', completedTasks: 0, totalTasks: 1 },
    ]);
  }
  const skipStatus = await status(executable, 'skip-change', base);
  assert.equal(skipStatus.ok, true);
  if (skipStatus.ok) {
    assert.equal(skipStatus.value.artifacts.proposal.status, 'done');
    assert.equal(skipStatus.value.artifacts.specs.status, 'skipped');
    assert.equal(skipStatus.value.artifacts.design.status, 'done');
    assert.equal(skipStatus.value.artifacts.tasks.status, 'done');
  }
  const skipValidate = await validate(executable, 'skip-change', base);
  assert.equal(skipValidate.ok, true);
  if (skipValidate.ok) assert.equal(skipValidate.value.items[0]?.valid, true);
  const skipInstructions = await instructionsApply(executable, 'skip-change', base);
  assert.equal(skipInstructions.ok, true);
  if (skipInstructions.ok) {
    assert.equal(skipInstructions.value.state, 'ready');
    assert.deepEqual(skipInstructions.value.progress, { total: 1, complete: 0 });
  }

  await writeText(
    path.join(skipDir, 'tasks.md'),
    TASKS.replace('- [ ] 1.1', '- [x] 1.1'),
  );
  const skipArchive = await archive(executable, 'skip-change', base);
  assert.equal(skipArchive.ok, true);
  if (!skipArchive.ok) return;
  assert.equal(skipArchive.value.archivedWithoutBreakdown, true);
  assert.equal(skipArchive.value.totals, null);

  const missing = await archive(executable, 'missing-change', base);
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.error.command, 'archive');
    assert.match(missing.error.message, /missing-change.*not found/);
  }
});
