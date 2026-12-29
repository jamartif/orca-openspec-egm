import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  cliErrorMessages,
  parseArchive,
  parseInstructionsApply,
  parseList,
  parseStatus,
  parseTemplates,
  parseValidate,
  parseVersionOutput,
} from '../../src/core/contracts.ts';

const fixturesRoot = fileURLToPath(new URL('../fixtures/openspec/', import.meta.url));

async function readFixture(version: string, file: string): Promise<unknown> {
  return JSON.parse(await readFile(path.join(fixturesRoot, version, file), 'utf8')) as unknown;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test('parses real 2.4.2 and 2.5.0 responses', async () => {
  for (const version of ['2.4.2', '2.5.0']) {
    const versionText = await readFile(path.join(fixturesRoot, version, 'version.txt'), 'utf8');
    const parsedVersion = parseVersionOutput(versionText);
    assert.equal(parsedVersion.ok, true);
    if (!parsedVersion.ok) continue;
    assert.equal(parsedVersion.value.version, version);
    assert.equal(parsedVersion.warning, undefined);

    const templates = parseTemplates(await readFixture(version, 'templates.json'));
    assert.equal(templates.ok, true);
    if (templates.ok) {
      for (const id of ['proposal', 'specs', 'design', 'tasks'] as const) {
        assert.equal(templates.value[id].source, 'package');
      }
    }

    const list = parseList(await readFixture(version, 'list.json'));
    assert.equal(list.ok, true);
    if (list.ok) {
      assert.equal(list.value.rootSource, 'nearest');
      assert.deepEqual(list.value.changes, [
        { name: 'demo-change', completedTasks: 0, totalTasks: 1 },
      ]);
    }

    const status = parseStatus(await readFixture(version, 'status.json'));
    assert.equal(status.ok, true);
    if (status.ok) {
      assert.equal(status.value.schemaName, 'spec-driven');
      assert.equal(status.value.artifacts.proposal.status, 'done');
      assert.equal(status.value.artifacts.specs.status, 'done');
      assert.equal(status.value.artifacts.design.status, 'done');
      assert.equal(status.value.artifacts.tasks.status, 'done');
    }

    const validate = parseValidate(await readFixture(version, 'validate.json'));
    assert.equal(validate.ok, true);
    if (validate.ok) {
      assert.equal(validate.value.items.length, 1);
      assert.equal(validate.value.items[0]?.valid, true);
      assert.deepEqual(validate.value.items[0]?.issues, []);
    }

    const instructions = parseInstructionsApply(
      await readFixture(version, 'instructions-apply.json'),
    );
    assert.equal(instructions.ok, true);
    if (instructions.ok) {
      assert.equal(instructions.value.state, 'ready');
      assert.deepEqual(instructions.value.progress, { total: 1, complete: 0 });
    }

    const skippedStatus = parseStatus(await readFixture(version, 'status-skip-specs.json'));
    assert.equal(skippedStatus.ok, true);
    if (skippedStatus.ok) {
      assert.equal(skippedStatus.value.artifacts.specs.status, 'skipped');
    }
    const skippedValidate = parseValidate(await readFixture(version, 'validate-skip-specs.json'));
    assert.equal(skippedValidate.ok, true);
    if (skippedValidate.ok) assert.equal(skippedValidate.value.items[0]?.valid, true);

    const archiveSuccess = parseArchive(
      await readFixture(version, 'archive-success.json'),
      0,
      { version },
    );
    assert.equal(archiveSuccess.ok, true);
    if (archiveSuccess.ok) {
      assert.equal(archiveSuccess.value.archivedWithoutBreakdown, false);
      assert.equal(archiveSuccess.value.totals?.added, 1);
      assert.equal(archiveSuccess.value.totals?.modified, 0);
    }

    const archiveSkipped = parseArchive(
      await readFixture(version, 'archive-success-skip-specs.json'),
      0,
      { version },
    );
    assert.equal(archiveSkipped.ok, true);
    if (archiveSkipped.ok) {
      assert.equal(archiveSkipped.value.archivedWithoutBreakdown, true);
      assert.equal(archiveSkipped.value.totals, null);
    }

    const failureCode = Number.parseInt(
      await readFile(path.join(fixturesRoot, version, 'archive-failure.code'), 'utf8'),
      10,
    );
    const archiveFailure = parseArchive(
      await readFixture(version, 'archive-failure.json'),
      failureCode,
      { version },
    );
    assert.equal(archiveFailure.ok, false);
    if (!archiveFailure.ok) {
      assert.equal(archiveFailure.error.command, 'archive');
      assert.equal(archiveFailure.error.version, version);
      assert.match(archiveFailure.error.message, /missing-change.*not found/);
    }
  }
});

test('reports missing or unsupported fields', async () => {
  const templates = clone(await readFixture('2.5.0', 'templates.json')) as Record<string, any>;
  delete templates.proposal.source;
  const missingSource = parseTemplates(templates, { version: '2.5.0' });
  assert.equal(missingSource.ok, false);
  if (!missingSource.ok) {
    assert.equal(missingSource.error.command, 'templates');
    assert.equal(missingSource.error.version, '2.5.0');
    assert.equal(missingSource.error.field, 'proposal.source');
  }

  const list = clone(await readFixture('2.5.0', 'list.json')) as Record<string, any>;
  delete list.changes[0].completedTasks;
  const missingListField = parseList(list);
  assert.equal(missingListField.ok, false);
  if (!missingListField.ok) assert.equal(missingListField.error.field, 'changes[0].completedTasks');

  const externalRoot = clone(await readFixture('2.5.0', 'list.json')) as Record<string, any>;
  externalRoot.root.source = 'store';
  const badRoot = parseList(externalRoot);
  assert.equal(badRoot.ok, false);
  if (!badRoot.ok) {
    assert.equal(badRoot.error.field, 'root.source');
    assert.match(badRoot.error.message, /nearest and implicit/);
  }

  const status = clone(await readFixture('2.5.0', 'status.json')) as Record<string, any>;
  status.artifacts = status.artifacts.filter((item: any) => item.id !== 'design');
  const missingArtifact = parseStatus(status);
  assert.equal(missingArtifact.ok, false);
  if (!missingArtifact.ok) assert.equal(missingArtifact.error.field, 'artifacts.design');

  const validate = clone(await readFixture('2.5.0', 'validate.json')) as Record<string, any>;
  delete validate.items[0].valid;
  const missingValid = parseValidate(validate);
  assert.equal(missingValid.ok, false);
  if (!missingValid.ok) assert.equal(missingValid.error.field, 'items[0].valid');

  const instructions = clone(
    await readFixture('2.5.0', 'instructions-apply.json'),
  ) as Record<string, any>;
  delete instructions.progress.total;
  const missingProgress = parseInstructionsApply(instructions);
  assert.equal(missingProgress.ok, false);
  if (!missingProgress.ok) assert.equal(missingProgress.error.field, 'progress.total');
});

test('templates rejects a project-supplied spec-driven schema', async () => {
  const templates = clone(await readFixture('2.5.0', 'templates.json')) as Record<string, any>;
  templates.proposal.source = 'project';
  const result = parseTemplates(templates, { version: '2.5.0' });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.command, 'templates');
    assert.equal(result.error.field, 'proposal.source');
    assert.match(result.error.message, /proposal/);
    assert.match(result.error.message, /package/);
  }
});

test('version policy accepts 2.x, rejects 1.x and warns on 3.x', () => {
  const old = parseVersionOutput('1.6.0');
  assert.equal(old.ok, false);
  if (!old.ok) {
    assert.equal(old.error.command, '--version');
    assert.equal(old.error.version, '1.6.0');
    assert.match(old.error.message, /npm install -g @fission-ai\/openspec@latest/);
  }

  const two = parseVersionOutput('2.0.0\n');
  assert.equal(two.ok, true);
  if (two.ok) assert.equal(two.warning, undefined);

  const newerTwo = parseVersionOutput('2.99.1');
  assert.equal(newerTwo.ok, true);
  if (newerTwo.ok) assert.equal(newerTwo.warning, undefined);

  const three = parseVersionOutput('3.0.0');
  assert.equal(three.ok, true);
  if (three.ok) {
    assert.equal(three.value.version, '3.0.0');
    assert.match(three.warning ?? '', /not been tested/);
    assert.match(three.warning ?? '', /3\.0\.0/);
  }

  const garbage = parseVersionOutput('not-a-version');
  assert.equal(garbage.ok, false);
  if (!garbage.ok) assert.equal(garbage.error.field, 'version');
});

test('archive understands missing breakdown and extracts status messages', () => {
  const noBreakdown = parseArchive({ archive: null }, 0);
  assert.equal(noBreakdown.ok, true);
  if (noBreakdown.ok) {
    assert.equal(noBreakdown.value.totals, null);
    assert.equal(noBreakdown.value.archivedWithoutBreakdown, true);
  }

  const badTotals = parseArchive({ archive: { totals: { added: 'one' } } }, 0);
  assert.equal(badTotals.ok, true);
  if (badTotals.ok) assert.equal(badTotals.value.archivedWithoutBreakdown, true);

  const failed = parseArchive(
    { status: [{ severity: 'error', message: 'first' }, { message: 'second' }] },
    1,
  );
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.error.message, 'first; second');

  assert.deepEqual(cliErrorMessages({ status: [{ message: 'only' }, { nope: true }] }), ['only']);
});
