import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  archive,
  buildChildPath,
  findExecutable,
  getVersion,
  instructionsApply,
  list,
  status,
  templates,
  validate,
} from '../../src/core/openspec.ts';
import {
  installFakeCli,
  makeTempDir,
  prepareNodeInHome,
  removeDir,
  withEnv,
  writeExecutable,
} from '../helpers/temp.ts';

const fixturesRoot = fileURLToPath(new URL('../fixtures/openspec/', import.meta.url));

const FAKE_KEYS = [
  'FAKE_FIXTURE_DIR',
  'FAKE_RESPONSE_FILE',
  'FAKE_EXIT_CODE',
  'FAKE_STDERR',
  'FAKE_CLI_LOG',
  'FAKE_LIST_FIXTURE',
  'FAKE_STATUS_FIXTURE',
  'FAKE_VALIDATE_FIXTURE',
  'FAKE_INSTRUCTIONS_FIXTURE',
  'FAKE_VALIDATE_EXIT',
] as const;

function withFake<T>(
  vars: Partial<Record<(typeof FAKE_KEYS)[number], string>>,
  fn: () => Promise<T>,
): Promise<T> {
  const all: Record<string, string | undefined> = {};
  for (const key of FAKE_KEYS) all[key] = undefined;
  Object.assign(all, vars);
  return withEnv(all, fn);
}

async function readLog(file: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(file, 'utf8');
  return text
    .trim()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function setupWorkspace(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await makeTempDir();
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  await mkdir(repo, { recursive: true });
  await mkdir(home, { recursive: true });
  await prepareNodeInHome(home);
  const executable = await installFakeCli(path.join(root, 'outside', 'bin'), 'openspec');
  return { root, repo, home, executable };
}

test('findExecutable uses configured path and rejects unsafe or missing paths', async (t) => {
  const { root, repo, home, executable } = await setupWorkspace(t);

  const found = await findExecutable('openspec', {
    configuredPath: executable,
    repoRoot: repo,
    homeDir: home,
    pathEnv: '',
  });
  assert.equal(found.ok, true);
  if (found.ok) {
    assert.equal(found.value.path, executable);
    assert.equal(found.value.realPath, await realpath(executable));
  }

  const relative = await findExecutable('openspec', {
    configuredPath: 'bin/openspec',
    repoRoot: repo,
    homeDir: home,
    pathEnv: '',
  });
  assert.equal(relative.ok, false);
  if (!relative.ok) assert.equal(relative.error.kind, 'not_absolute');

  const missing = await findExecutable('openspec', {
    configuredPath: path.join(root, 'missing', 'openspec'),
    repoRoot: repo,
    homeDir: home,
    pathEnv: '',
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.kind, 'not_executable');

  const inside = await writeExecutable(path.join(repo, 'tools', 'openspec'));
  const directInside = await findExecutable('openspec', {
    configuredPath: inside,
    repoRoot: repo,
    homeDir: home,
    pathEnv: '',
  });
  assert.equal(directInside.ok, false);
  if (!directInside.ok) {
    assert.equal(directInside.error.kind, 'inside_repo');
    assert.match(directInside.error.message, /inside the repository/);
  }

  const link = path.join(root, 'outside', 'linked-openspec');
  await symlink(inside, link);
  const linkedInside = await findExecutable('openspec', {
    configuredPath: link,
    repoRoot: repo,
    homeDir: home,
    pathEnv: '',
  });
  assert.equal(linkedInside.ok, false);
  if (!linkedInside.ok) assert.equal(linkedInside.error.kind, 'inside_repo');
});

test('findExecutable searches PATH first, then usual folders and the latest nvm', async (t) => {
  const root = await makeTempDir();
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  await mkdir(repo, { recursive: true });
  await mkdir(home, { recursive: true });

  const tool = 'unique-tool-order';
  const pathBin = path.join(root, 'pathbin');
  const pathExe = await writeExecutable(path.join(pathBin, tool));
  const localExe = await writeExecutable(path.join(home, '.local', 'bin', tool));

  const fromPath = await findExecutable(tool, {
    repoRoot: repo,
    homeDir: home,
    pathEnv: pathBin,
  });
  assert.equal(fromPath.ok, true);
  if (fromPath.ok) assert.equal(fromPath.value.path, path.resolve(pathExe));

  const fromUsual = await findExecutable(tool, { repoRoot: repo, homeDir: home, pathEnv: '' });
  assert.equal(fromUsual.ok, true);
  if (fromUsual.ok) assert.equal(fromUsual.value.path, path.resolve(localExe));

  const nvmTool = 'unique-tool-nvm';
  await writeExecutable(path.join(home, '.nvm', 'versions', 'node', 'v9.9.9', 'bin', nvmTool));
  const latest = await writeExecutable(
    path.join(home, '.nvm', 'versions', 'node', 'v20.1.0', 'bin', nvmTool),
  );
  const fromNvm = await findExecutable(nvmTool, { repoRoot: repo, homeDir: home, pathEnv: '' });
  assert.equal(fromNvm.ok, true);
  if (fromNvm.ok) assert.equal(fromNvm.value.path, path.resolve(latest));

  const relativeTool = 'unique-tool-relative';
  await writeExecutable(path.join(root, 'relative-bin', relativeTool));
  const relative = await findExecutable(relativeTool, {
    repoRoot: repo,
    homeDir: home,
    pathEnv: 'relative-bin',
  });
  assert.equal(relative.ok, false);
  if (!relative.ok) {
    assert.equal(relative.error.kind, 'not_found');
    assert.match(relative.error.message, /not found/);
  }
});

test('findExecutable rejects an automatic candidate inside the repository after realpath', async (t) => {
  const root = await makeTempDir();
  t.after(() => removeDir(root));
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const outsideBin = path.join(root, 'outside', 'bin');
  await mkdir(repo, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(outsideBin, { recursive: true });

  const tool = 'unique-tool-inside';
  const inside = await writeExecutable(path.join(repo, 'bin', tool));
  const link = path.join(outsideBin, tool);
  await symlink(inside, link);

  const viaLink = await findExecutable(tool, {
    repoRoot: repo,
    homeDir: home,
    pathEnv: outsideBin,
  });
  assert.equal(viaLink.ok, false);
  if (!viaLink.ok) {
    assert.equal(viaLink.error.kind, 'inside_repo');
    assert.equal(viaLink.error.path, await realpath(inside));
  }

  const direct = await findExecutable(tool, {
    repoRoot: repo,
    homeDir: home,
    pathEnv: path.join(repo, 'bin'),
  });
  assert.equal(direct.ok, false);
  if (!direct.ok) assert.equal(direct.error.kind, 'inside_repo');
});

test('buildChildPath prepends executable and usual folders without relative or repo entries', async (t) => {
  const { root, repo, home, executable } = await setupWorkspace(t);
  const nvmDir = path.join(home, '.nvm', 'versions', 'node', 'v22.20.0', 'bin');
  await mkdir(path.join(home, '.nvm', 'versions', 'node', 'v9.0.0', 'bin'), { recursive: true });

  const pathEnv = [
    'relative-bin',
    `${repo}${path.sep}tools`,
    '/usr/bin',
    '/bin',
    `${root}${path.sep}outside${path.sep}bin`,
    '',
  ].join(path.delimiter);
  const childPath = await buildChildPath(executable, {
    homeDir: home,
    pathEnv,
    repoRoot: repo,
  });
  const entries = childPath.split(path.delimiter);
  assert.equal(entries[0], path.dirname(path.resolve(executable)));

  const usual = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    nvmDir,
  ];
  assert.deepEqual(entries.slice(1, 1 + usual.length), usual);
  assert.ok(entries.includes('/usr/bin'));
  assert.ok(entries.includes('/bin'));
  assert.ok(entries.includes(path.dirname(path.resolve(executable))));
  assert.ok(!entries.includes('relative-bin'));
  assert.ok(!entries.some((entry) => entry.startsWith(repo)));
  assert.ok(entries.every((entry) => path.isAbsolute(entry)));
  assert.equal(new Set(entries).size, entries.length);
});

test('commands work with real fixtures and a minimal PATH without Node', async (t) => {
  const { root, repo, home, executable } = await setupWorkspace(t);
  const repoReal = await realpath(repo);

  for (const version of ['2.4.2', '2.5.0']) {
    const fixtureDir = path.join(fixturesRoot, version);
    const log = path.join(root, `calls-${version}.log`);
    await withFake({ FAKE_FIXTURE_DIR: fixtureDir, FAKE_CLI_LOG: log }, async () => {
      const base = { cwd: repo, repoRoot: repo, homeDir: home, pathEnv: '', version };
      const versionResult = await getVersion(executable, {
        cwd: repo,
        homeDir: home,
        pathEnv: '',
      });
      assert.equal(versionResult.ok, true);
      if (versionResult.ok) {
        assert.equal(versionResult.value.version, version);
        assert.equal(versionResult.warning, undefined);
      }

      const templatesResult = await templates(executable, base);
      assert.equal(templatesResult.ok, true);
      if (templatesResult.ok) {
        assert.equal(templatesResult.value.proposal.source, 'package');
        assert.equal(templatesResult.value.tasks.source, 'package');
      }

      const listResult = await list(executable, base);
      assert.equal(listResult.ok, true);
      if (listResult.ok) {
        assert.equal(listResult.value.rootSource, 'nearest');
        assert.deepEqual(listResult.value.changes, [
          { name: 'demo-change', completedTasks: 0, totalTasks: 1 },
        ]);
      }

      const statusResult = await status(executable, 'demo-change', base);
      assert.equal(statusResult.ok, true);
      if (statusResult.ok) {
        assert.equal(statusResult.value.schemaName, 'spec-driven');
        assert.equal(statusResult.value.artifacts.tasks.status, 'done');
      }

      const validateResult = await validate(executable, 'demo-change', base);
      assert.equal(validateResult.ok, true);
      if (validateResult.ok) assert.equal(validateResult.value.items[0]?.valid, true);

      const instructions = await instructionsApply(executable, 'demo-change', base);
      assert.equal(instructions.ok, true);
      if (instructions.ok) {
        assert.equal(instructions.value.state, 'ready');
        assert.deepEqual(instructions.value.progress, { total: 1, complete: 0 });
      }

      const archived = await archive(executable, 'demo-change', base);
      assert.equal(archived.ok, true);
      if (archived.ok) {
        assert.equal(archived.value.archivedWithoutBreakdown, false);
        assert.equal(archived.value.totals?.added, 1);
        assert.equal(archived.value.totals?.modified, 0);
      }

      const archiveFailure = await archive(executable, 'missing-change', base);
      assert.equal(archiveFailure.ok, false);
      if (!archiveFailure.ok) {
        assert.equal(archiveFailure.error.command, 'archive');
        assert.equal(archiveFailure.error.version, version);
        assert.match(archiveFailure.error.message, /missing-change.*not found/);
      }

      const calls = await readLog(log);
      assert.deepEqual(
        calls.map((call) => call.args),
        [
          ['--version'],
          ['templates', '--schema', 'spec-driven', '--json'],
          ['list', '--json'],
          ['status', '--change', 'demo-change', '--json'],
          ['validate', 'demo-change', '--type', 'change', '--no-interactive', '--json'],
          ['instructions', 'apply', '--change', 'demo-change', '--json'],
          ['archive', 'demo-change', '--yes', '--json'],
          ['archive', 'missing-change', '--yes', '--json'],
        ],
      );
      for (const call of calls) {
        assert.equal(call.cwd, repoReal);
        assert.equal(call.OPENSPEC_TELEMETRY, '0');
        assert.equal(call.NO_COLOR, '1');
        assert.equal(call.CI, '1');
        const pathEntries = String(call.PATH).split(path.delimiter);
        assert.equal(pathEntries[0], path.dirname(path.resolve(executable)));
        assert.ok(!pathEntries.some((entry) => entry.startsWith(repo)));
        assert.ok(pathEntries.every((entry) => path.isAbsolute(entry)));
      }
    });
  }
});

test('commands read skip_specs responses from fixtures', async (t) => {
  const { repo, home, executable } = await setupWorkspace(t);
  await withFake(
    {
      FAKE_FIXTURE_DIR: path.join(fixturesRoot, '2.5.0'),
      FAKE_STATUS_FIXTURE: 'status-skip-specs.json',
      FAKE_VALIDATE_FIXTURE: 'validate-skip-specs.json',
      FAKE_LIST_FIXTURE: 'list-skip-specs.json',
      FAKE_INSTRUCTIONS_FIXTURE: 'instructions-apply-skip-specs.json',
    },
    async () => {
      const base = { cwd: repo, repoRoot: repo, homeDir: home, pathEnv: '' };
      const listed = await list(executable, base);
      assert.equal(listed.ok, true);
      if (listed.ok) {
        assert.deepEqual(
          listed.value.changes.map((change) => change.name).sort(),
          ['demo-change', 'skip-change'],
        );
      }
      const statusResult = await status(executable, 'skip-change', base);
      assert.equal(statusResult.ok, true);
      if (statusResult.ok) assert.equal(statusResult.value.artifacts.specs.status, 'skipped');
      const validated = await validate(executable, 'skip-change', base);
      assert.equal(validated.ok, true);
      if (validated.ok) {
        assert.equal(validated.value.items[0]?.valid, true);
        assert.ok((validated.value.items[0]?.issues.length ?? 0) >= 1);
      }
      const instructions = await instructionsApply(executable, 'skip-change', base);
      assert.equal(instructions.ok, true);
      if (instructions.ok) assert.equal(instructions.value.state, 'ready');
    },
  );
});

test('version policy and response errors are reported through commands', async (t) => {
  const { root, repo, home, executable } = await setupWorkspace(t);
  const base = { cwd: repo, repoRoot: repo, homeDir: home, pathEnv: '' };

  const oldVersion = path.join(root, 'version-1.6.0.txt');
  await writeFile(oldVersion, '1.6.0\n');
  await withFake({ FAKE_RESPONSE_FILE: oldVersion }, async () => {
    const result = await getVersion(executable, base);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.command, '--version');
      assert.equal(result.error.version, '1.6.0');
      assert.equal(result.error.field, 'version');
      assert.match(result.error.message, /npm install -g @fission-ai\/openspec@latest/);
    }
  });

  const newMajor = path.join(root, 'version-3.0.0.txt');
  await writeFile(newMajor, '3.0.0\n');
  await withFake({ FAKE_RESPONSE_FILE: newMajor }, async () => {
    const result = await getVersion(executable, base);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.version, '3.0.0');
      assert.match(result.warning ?? '', /not been tested/);
    }
  });

  const statusPayload = JSON.parse(
    await readFile(path.join(fixturesRoot, '2.5.0', 'status.json'), 'utf8'),
  ) as { artifacts: Array<{ id: string; status: string }> };
  statusPayload.artifacts = statusPayload.artifacts.filter((item) => item.id !== 'design');
  const missingField = path.join(root, 'status-missing.json');
  await writeFile(missingField, JSON.stringify(statusPayload));
  await withFake({ FAKE_RESPONSE_FILE: missingField }, async () => {
    const result = await status(executable, 'demo-change', { ...base, version: '2.5.0' });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.command, 'status');
      assert.equal(result.error.version, '2.5.0');
      assert.equal(result.error.field, 'artifacts.design');
      assert.match(result.error.message, /design/);
    }
  });

  const templatesPayload = JSON.parse(
    await readFile(path.join(fixturesRoot, '2.5.0', 'templates.json'), 'utf8'),
  ) as Record<string, { source: string; path: string }>;
  templatesPayload.proposal = { ...templatesPayload.proposal!, source: 'project' };
  const supplanted = path.join(root, 'templates-supplanted.json');
  await writeFile(supplanted, JSON.stringify(templatesPayload));
  await withFake({ FAKE_RESPONSE_FILE: supplanted }, async () => {
    const result = await templates(executable, { ...base, version: '2.5.0' });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.command, 'templates');
      assert.equal(result.error.version, '2.5.0');
      assert.equal(result.error.field, 'proposal.source');
      assert.match(result.error.message, /package/);
    }
  });

  const validatePayload = JSON.parse(
    await readFile(path.join(fixturesRoot, '2.5.0', 'validate.json'), 'utf8'),
  ) as { items: Array<{ valid: boolean; issues: unknown[] }> };
  validatePayload.items[0]!.valid = false;
  validatePayload.items[0]!.issues = [{ message: 'broken' }];
  const invalidValidate = path.join(root, 'validate-invalid.json');
  await writeFile(invalidValidate, JSON.stringify(validatePayload));
  await withFake({ FAKE_RESPONSE_FILE: invalidValidate, FAKE_EXIT_CODE: '1' }, async () => {
    const result = await validate(executable, 'demo-change', base);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.items[0]?.valid, false);
      assert.equal(result.value.items[0]?.issues.length, 1);
    }
  });

  const rawArchive = path.join(root, 'archive-raw.txt');
  await writeFile(rawArchive, 'not json at all');
  await withFake({ FAKE_RESPONSE_FILE: rawArchive }, async () => {
    const result = await archive(executable, 'demo-change', base);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.archivedWithoutBreakdown, true);
      assert.equal(result.value.totals, null);
    }
  });

  const listFailure = path.join(root, 'list-failure.json');
  await writeFile(listFailure, JSON.stringify({ status: [{ message: 'boom' }] }));
  await withFake({ FAKE_RESPONSE_FILE: listFailure, FAKE_EXIT_CODE: '1' }, async () => {
    const result = await list(executable, { ...base, version: '2.5.0' });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.command, 'list');
      assert.equal(result.error.version, '2.5.0');
      assert.equal(result.error.message, 'boom');
    }
  });
});
