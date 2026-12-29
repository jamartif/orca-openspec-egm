import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkPlatform,
  inspectChangeConfig,
  inspectGuards,
  inspectProjectConfig,
  inspectTopLevelKeys,
} from '../../src/core/guards.ts';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'openspec-egm-guards-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeConfig(dir: string, name: string, content: string): void {
  mkdirSync(join(dir, 'openspec'), { recursive: true });
  writeFileSync(join(dir, 'openspec', name), content, 'utf8');
}

function writeChangeFile(dir: string, change: string, content: string): void {
  const changeDir = join(dir, 'openspec', 'changes', change);
  mkdirSync(changeDir, { recursive: true });
  writeFileSync(join(changeDir, '.openspec.yaml'), content, 'utf8');
}

test('refuses config declaring presets with file and line', () => {
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: spec-driven\npresets:\n  - custom\n');
    const result = inspectProjectConfig(dir, 'darwin');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'unsupported_presets');
    assert.equal(result.file, 'openspec/config.yaml');
    assert.equal(result.line, 2);
  });
});

test('refuses config declaring store with file and line', () => {
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', '# comment\nschema: spec-driven\nstore: central\n');
    const result = inspectProjectConfig(dir, 'linux');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'unsupported_store');
    assert.equal(result.file, 'openspec/config.yaml');
    assert.equal(result.line, 3);
  });
});

test('refuses a schema other than spec-driven', () => {
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: custom-egm\n');
    const result = inspectProjectConfig(dir, 'darwin');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'unsupported_schema');
    assert.equal(result.file, 'openspec/config.yaml');
    assert.equal(result.line, 1);
  });
});

test('refuses preset declared by a change', () => {
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: spec-driven\n');
    writeChangeFile(dir, 'my-change', 'skip_specs: false\npreset: custom\n');
    const result = inspectGuards(dir, 'my-change', 'darwin');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'unsupported_preset');
    assert.equal(result.file, 'openspec/changes/my-change/.openspec.yaml');
    assert.equal(result.line, 2);
  });
});

test('refuses doubtful top-level syntax naming file and line', () => {
  assert.deepEqual(
    inspectTopLevelKeys('"schema": spec-driven\n', 'openspec/config.yaml'),
    {
      ok: false,
      reason: 'config_ambiguous',
      file: 'openspec/config.yaml',
      line: 1,
    },
  );
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: "spec-driven\n');
    const result = inspectProjectConfig(dir, 'darwin');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'config_ambiguous');
    assert.equal(result.line, 1);
  });
});

test('reads config.yml as well as config.yaml', () => {
  withTempDir((dir) => {
    writeConfig(dir, 'config.yml', 'schema: spec-driven\nstore: x\n');
    const result = inspectProjectConfig(dir, 'linux');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'unsupported_store');
    assert.equal(result.file, 'openspec/config.yml');
    assert.equal(result.line, 2);
  });
  withTempDir((dir) => {
    writeConfig(dir, 'config.yml', 'schema: spec-driven\n');
    assert.deepEqual(inspectProjectConfig(dir, 'linux'), { ok: true });
  });
});

test('accepts a project without configuration', () => {
  withTempDir((dir) => {
    assert.deepEqual(inspectProjectConfig(dir, 'darwin'), { ok: true });
    assert.deepEqual(inspectChangeConfig(join(dir, 'change'), 'darwin'), {
      ok: true,
    });
  });
});

test('refuses Windows', () => {
  assert.deepEqual(checkPlatform('win32'), {
    ok: false,
    reason: 'unsupported_platform',
    file: null,
    line: null,
  });
  assert.deepEqual(checkPlatform('darwin'), { ok: true });
  assert.deepEqual(checkPlatform('linux'), { ok: true });
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: spec-driven\n');
    const result = inspectProjectConfig(dir, 'win32');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'unsupported_platform');
    const changeResult = inspectGuards(dir, 'x', 'win32');
    assert.equal(changeResult.ok, false);
    if (changeResult.ok) return;
    assert.equal(changeResult.reason, 'unsupported_platform');
  });
});

test('refuses a configuration modified after a first accepted check', () => {
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: spec-driven\n');
    assert.deepEqual(inspectProjectConfig(dir, 'darwin'), { ok: true });
    writeConfig(dir, 'config.yaml', 'schema: spec-driven\npresets: true\n');
    const result = inspectProjectConfig(dir, 'darwin');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'unsupported_presets');
    assert.equal(result.line, 2);
  });
});

test('handles block scalars, comments, BOM and CRLF safely', () => {
  withTempDir((dir) => {
    const content =
      '\uFEFF# top comment\r\n' +
      'schema: "spec-driven" # quoted value\r\n' +
      'context: |\r\n' +
      '  presets: this is text inside a block scalar\r\n' +
      '  store: also text\r\n' +
      '\r\n' +
      'rules:\r\n' +
      '  - keep\r\n';
    writeConfig(dir, 'config.yaml', content);
    assert.deepEqual(inspectProjectConfig(dir, 'darwin'), { ok: true });
  });
});

test('handles document markers, lists, duplicate keys and tabs by refusing', () => {
  assert.equal(
    inspectTopLevelKeys('---\nschema: spec-driven\n', 'f').ok,
    false,
  );
  const marker = inspectTopLevelKeys('...\n', 'f');
  assert.equal(marker.ok, false);
  if (!marker.ok) assert.equal(marker.line, 1);

  const list = inspectTopLevelKeys('- item\n', 'f');
  assert.equal(list.ok, false);
  if (!list.ok) assert.equal(list.reason, 'config_ambiguous');

  const duplicate = inspectTopLevelKeys(
    'schema: spec-driven\nschema: spec-driven\n',
    'f',
  );
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) {
    assert.equal(duplicate.reason, 'duplicate_key');
    assert.equal(duplicate.line, 2);
  }

  const tabIndent = inspectTopLevelKeys('schema:\n\tcontext: x\n', 'f');
  assert.equal(tabIndent.ok, false);
  if (!tabIndent.ok) assert.equal(tabIndent.line, 2);

  const tabSeparator = inspectTopLevelKeys('schema:\tspec-driven\n', 'f');
  assert.equal(tabSeparator.ok, false);
  if (!tabSeparator.ok) assert.equal(tabSeparator.line, 1);

  const strayIndent = inspectTopLevelKeys(
    'schema: spec-driven\n  presets: no\n',
    'f',
  );
  assert.equal(strayIndent.ok, false);
  if (!strayIndent.ok) assert.equal(strayIndent.line, 2);
});

test('accepts skip_specs in a change and refuses both config files together', () => {
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: spec-driven\n');
    writeChangeFile(dir, 'refactor', 'skip_specs: true\n');
    assert.deepEqual(inspectGuards(dir, 'refactor', 'darwin'), { ok: true });
  });
  withTempDir((dir) => {
    writeConfig(dir, 'config.yaml', 'schema: spec-driven\n');
    writeConfig(dir, 'config.yml', 'schema: spec-driven\n');
    const result = inspectProjectConfig(dir, 'darwin');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'config_conflict');
  });
});

test('refuses an unreadable configuration path', () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, 'openspec', 'config.yaml'), { recursive: true });
    const result = inspectProjectConfig(dir, 'darwin');
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'config_unreadable');
    assert.equal(result.file, 'openspec/config.yaml');
    assert.equal(result.line, null);
  });
});

test('accepts ordinary punctuation inside a one-line value', () => {
  const result = inspectTopLevelKeys(
    "schema: spec-driven\ncontext: App in React, Node & Postgres (it's small!)\n",
    'openspec/config.yaml',
  );
  assert.equal(result.ok, true);
});

test('still refuses anchors, tags and flow collections as values', () => {
  for (const value of ['&a x', '*a', '!!str x', '{presets: [a]}', '[a]']) {
    const result = inspectTopLevelKeys(`context: ${value}\n`, 'openspec/config.yaml');
    assert.equal(result.ok, false, value);
  }
});
