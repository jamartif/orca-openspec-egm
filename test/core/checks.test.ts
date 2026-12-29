import assert from 'node:assert/strict';
import { cp, mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  declaresSkipSpecs,
  listActiveCapabilityChanges,
  runChecks,
  sharedCapabilities,
} from '../../src/core/checks.ts';
import type { ApplyStateInput, ChecksInput } from '../../src/core/checks.ts';
import type { FindingRecord } from '../../src/core/store.ts';
import { makeTempDir, removeDir, writeText } from '../helpers/temp.ts';

const DEFAULT_PROPOSAL = `# Proposal

## Capabilities

### New Capabilities

None.

### Modified Capabilities

Ninguna.
`;

const DEFAULT_TASKS = '# Tasks\n\n- [ ] 1.1 Do the work.\n';
const DEFAULT_APPLY: ApplyStateInput = { state: 'ready', progress: { total: 1, complete: 0 } };

interface Fixture {
  proposal?: string | null;
  tasks?: string | null;
  openspecYaml?: string | null;
  deltas?: Record<string, string>;
  baseSpecs?: Record<string, string>;
  files?: Record<string, string>;
}

interface Project {
  root: string;
  changeDir: string;
  changeName: string;
}

async function setupProject(
  t: TestContext,
  fixture: Fixture = {},
  changeName = 'demo',
): Promise<Project> {
  const root = await makeTempDir('orca-openspec-egm-checks-');
  t.after(() => removeDir(root));
  const changeDir = path.join(root, 'openspec', 'changes', changeName);
  await mkdir(changeDir, { recursive: true });

  if (fixture.openspecYaml !== null) {
    await writeText(
      path.join(changeDir, '.openspec.yaml'),
      fixture.openspecYaml ?? 'schema: spec-driven\n',
    );
  }
  if (fixture.proposal !== null) {
    await writeText(
      path.join(changeDir, 'proposal.md'),
      fixture.proposal ?? DEFAULT_PROPOSAL,
    );
  }
  if (fixture.tasks !== null) {
    await writeText(path.join(changeDir, 'tasks.md'), fixture.tasks ?? DEFAULT_TASKS);
  }
  for (const [capability, content] of Object.entries(fixture.deltas ?? {})) {
    await writeText(
      path.join(changeDir, 'specs', capability, 'spec.md'),
      content,
    );
  }
  for (const [capability, content] of Object.entries(fixture.baseSpecs ?? {})) {
    await writeText(
      path.join(root, 'openspec', 'specs', capability, 'spec.md'),
      content,
    );
  }
  for (const [relativePath, content] of Object.entries(fixture.files ?? {})) {
    await writeText(
      path.join(root, ...relativePath.split('/')),
      content,
    );
  }
  return { root, changeDir, changeName };
}

function checkProject(
  project: Project,
  options: {
    validationIssues?: readonly unknown[];
    applyState?: ApplyStateInput | null;
  } = {},
): FindingRecord[] {
  const input: ChecksInput = {
    rootDir: project.root,
    changeName: project.changeName,
    validationIssues: options.validationIssues ?? [],
    applyState:
      options.applyState === undefined ? DEFAULT_APPLY : options.applyState,
  };
  return runChecks(input);
}

function proposalWithCapabilities(
  newCapabilities: readonly string[] = [],
  modifiedCapabilities: readonly string[] = [],
): string {
  const list = (names: readonly string[]): string =>
    names.length === 0
      ? 'None.'
      : names.map((name) => `- \`${name}\`: description`).join('\n');
  return `# Proposal

## Capabilities

### New Capabilities

${list(newCapabilities)}

### Modified Capabilities

${list(modifiedCapabilities)}
`;
}

function requirementBlock(
  name: string,
  body = 'The system SHALL behave.',
): string {
  return `### Requirement: ${name}
${body}

#### Scenario: ${name} works
- **WHEN** something happens
- **THEN** it works
`;
}

function baseSpec(names: readonly string[], extra = ''): string {
  const blocks = names.map((name) => requirementBlock(name)).join('\n');
  return `# Demo Specification

## Purpose

Demo specification used by checks tests.

## Requirements

${blocks}${extra}`;
}

function addedDelta(...names: string[]): string {
  return `# Spec Delta

## ADDED Requirements

${names.map((name) => requirementBlock(name)).join('\n')}
`;
}

function deltaWithSections(sections: string): string {
  return `# Spec Delta

${sections}
`;
}

function renameDelta(
  from: string,
  to: string,
  extraSections = '',
): string {
  return deltaWithSections(`## RENAMED Requirements

- FROM: \`### Requirement: ${from}\`
- TO: \`### Requirement: ${to}\`
${extraSections}`);
}

function findingCode(finding: FindingRecord): string {
  return finding.reports[0]?.reviewer ?? '';
}

function findingsWithCode(findings: readonly FindingRecord[], code: string): FindingRecord[] {
  return findings.filter((finding) => findingCode(finding) === code);
}

function oneFinding(findings: readonly FindingRecord[], code: string): FindingRecord {
  const matches = findingsWithCode(findings, code);
  assert.equal(
    matches.length,
    1,
    `expected one ${code} finding, got ${findings.map((f) => `${findingCode(f)}:${f.file}`).join(', ') || 'none'}`,
  );
  return matches[0]!;
}

function assertNoFindings(findings: readonly FindingRecord[]): void {
  assert.deepEqual(
    findings.map((finding) => `${findingCode(finding)}:${finding.file}`),
    [],
  );
}

test('validate ERROR is a blocker, WARNING is major, INFO is ignored, and keys are stable', async (t) => {
  const project = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: addedDelta('One') },
  });

  const issues = [
    { level: 'ERROR', path: 'alpha/spec.md', line: 3, message: 'Missing scenario' },
    { level: 'WARNING', path: 'specs/alpha/spec.md', line: 7, message: 'Missing SHALL' },
    { level: 'INFO', path: 'alpha/spec.md', line: 9, message: 'Just information' },
  ];
  const findings = checkProject(project, { validationIssues: issues });
  assert.equal(findings.length, 2);

  const error = oneFinding(findings, 'validate.error');
  assert.equal(error.severity, 'blocker');
  assert.equal(error.source, 'check');
  assert.equal(error.verified, true);
  assert.equal(error.file, 'specs/alpha/spec.md');
  assert.match(error.reports[0]!.problem, /Missing scenario/);
  assert.ok(error.reports[0]!.suggestion.length > 0);

  const warning = oneFinding(findings, 'validate.warning');
  assert.equal(warning.severity, 'major');
  assert.equal(warning.file, 'specs/alpha/spec.md');
  assert.match(warning.reports[0]!.problem, /Missing SHALL/);

  const repeated = checkProject(project, {
    validationIssues: [...issues].reverse().map((issue, index) => ({
      ...issue,
      line: index + 100,
    })),
  });
  assert.deepEqual(
    repeated.map((finding) => finding.key).sort(),
    findings.map((finding) => finding.key).sort(),
  );

  assertNoFindings(checkProject(project, { validationIssues: [] }));
});

test('apply state blocked and zero tasks are blockers on tasks.md', async (t) => {
  const project = await setupProject(t);

  const blocked = checkProject(project, {
    applyState: { state: 'blocked', progress: { total: 2, complete: 0 } },
  });
  const blockedFinding = oneFinding(blocked, 'apply.blocked');
  assert.equal(blockedFinding.severity, 'blocker');
  assert.equal(blockedFinding.file, 'tasks.md');
  assert.equal(blocked.length, 1);

  const empty = checkProject(project, {
    applyState: { state: 'ready', progress: { total: 0, complete: 0 } },
  });
  const emptyFinding = oneFinding(empty, 'tasks.empty');
  assert.equal(emptyFinding.severity, 'blocker');
  assert.equal(emptyFinding.file, 'tasks.md');
  assert.equal(empty.length, 1);

  const both = checkProject(project, {
    applyState: { state: 'blocked', progress: { total: 0, complete: 0 } },
  });
  assert.equal(both.length, 2);
  assert.notEqual(
    oneFinding(both, 'apply.blocked').key,
    oneFinding(both, 'tasks.empty').key,
  );

  assertNoFindings(
    checkProject(project, {
      applyState: { state: 'all_done', progress: { total: 2, complete: 2 } },
    }),
  );
  assertNoFindings(
    checkProject(project, {
      applyState: { state: 'ready', progress: { total: 3, complete: 1 } },
    }),
  );
  assertNoFindings(checkProject(project, { applyState: null }));
});

test('capabilities in proposal and delta specs must match one-to-one', async (t) => {
  const matched = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: addedDelta('One') },
  });
  assertNoFindings(checkProject(matched));

  const missing = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
  });
  const missingFinding = oneFinding(checkProject(missing), 'capability.missing_spec');
  assert.equal(missingFinding.severity, 'major');
  assert.equal(missingFinding.file, 'proposal.md');
  assert.match(missingFinding.reports[0]!.problem, /alpha/);

  const undeclared = await setupProject(t, {
    deltas: { alpha: addedDelta('One') },
  });
  const undeclaredFinding = oneFinding(
    checkProject(undeclared),
    'capability.undeclared_spec',
  );
  assert.equal(undeclaredFinding.severity, 'major');
  assert.equal(undeclaredFinding.file, 'specs/alpha/spec.md');

  const modifiedDeclaration = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha'], ['beta']),
    deltas: { alpha: addedDelta('One'), beta: addedDelta('Two') },
  });
  assertNoFindings(checkProject(modifiedDeclaration));

  const spanish = await setupProject(t, {
    proposal: `# Proposal

## Capacidades

### Capacidades nuevas

- \`alpha\`: descripción en español.

### Capacidades modificadas

Ninguna.
`,
    deltas: { alpha: addedDelta('One') },
  });
  assertNoFindings(checkProject(spanish));
});

test('skip_specs is accepted without specs and flagged when delta specs exist', async (t) => {
  const skipped = await setupProject(t, {
    openspecYaml: 'schema: spec-driven\nskip_specs: true\n',
  });
  assert.equal(declaresSkipSpecs(skipped.changeDir), true);
  assertNoFindings(checkProject(skipped));

  const disabled = await setupProject(t, {
    openspecYaml: 'schema: spec-driven\nskip_specs: false\n',
  });
  assert.equal(declaresSkipSpecs(disabled.changeDir), false);
  const absent = await setupProject(t);
  assert.equal(declaresSkipSpecs(absent.changeDir), false);
  const invalid = await setupProject(t, {
    openspecYaml: 'schema: spec-driven\nskip_specs: [broken\n',
  });
  assert.equal(declaresSkipSpecs(invalid.changeDir), false);

  const conflict = await setupProject(t, {
    openspecYaml: 'schema: spec-driven\nskip_specs: true\n',
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: addedDelta('One') },
  });
  const finding = oneFinding(
    checkProject(conflict),
    'spec.skip_specs_conflict',
  );
  assert.equal(finding.severity, 'major');
  assert.equal(finding.file, '.openspec.yaml');
  assert.match(finding.reports[0]!.problem, /alpha/);
});

test('ADDED requirements are accepted when new and blocked when they already exist', async (t) => {
  const fresh = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: addedDelta('One') },
  });
  assertNoFindings(checkProject(fresh));

  const existingBase = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: addedDelta('Other') },
    baseSpecs: { alpha: baseSpec(['Alpha']) },
  });
  assertNoFindings(checkProject(existingBase));

  const collision = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: addedDelta('Alpha') },
    baseSpecs: { alpha: baseSpec(['Alpha']) },
  });
  const finding = oneFinding(
    checkProject(collision),
    'spec.requirement_collision',
  );
  assert.equal(finding.severity, 'blocker');
  assert.equal(finding.file, 'specs/alpha/spec.md');
  assert.match(finding.reports[0]!.problem, /ADDED/);
  assert.match(finding.reports[0]!.problem, /Alpha/);
});

test('MODIFIED requirements must exist exactly once in the base spec', async (t) => {
  const base = baseSpec(['Alpha']);
  const project = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## MODIFIED Requirements

${requirementBlock('Alpha')}
`),
    },
    baseSpecs: { alpha: base },
  });
  assertNoFindings(checkProject(project));

  await writeText(
    path.join(project.changeDir, 'specs', 'alpha', 'spec.md'),
    deltaWithSections(`## MODIFIED Requirements

${requirementBlock('Missing')}
`),
  );
  const missing = oneFinding(checkProject(project), 'spec.requirement_missing');
  assert.equal(missing.severity, 'blocker');

  const duplicateBase = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## MODIFIED Requirements

${requirementBlock('Alpha')}
`),
    },
    baseSpecs: { alpha: baseSpec(['Alpha', 'Alpha']) },
  });
  const duplicated = oneFinding(
    checkProject(duplicateBase),
    'spec.requirement_duplicated',
  );
  assert.equal(duplicated.severity, 'blocker');
  assert.match(duplicated.reports[0]!.problem, /2 times/);

  const noBase = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## MODIFIED Requirements

${requirementBlock('Alpha')}
`),
    },
  });
  const noBaseFinding = oneFinding(
    checkProject(noBase),
    'spec.requirement_missing',
  );
  assert.match(noBaseFinding.reports[0]!.problem, /does not exist/);
});

test('REMOVED requirements must exist exactly once in the base spec', async (t) => {
  const project = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## REMOVED Requirements

### Requirement: Alpha
`),
    },
    baseSpecs: { alpha: baseSpec(['Alpha', 'Beta']) },
  });
  assertNoFindings(checkProject(project));

  await writeText(
    path.join(project.changeDir, 'specs', 'alpha', 'spec.md'),
    deltaWithSections(`## REMOVED Requirements

- \`### Requirement: Beta\`
`),
  );
  assertNoFindings(checkProject(project));

  await writeText(
    path.join(project.changeDir, 'specs', 'alpha', 'spec.md'),
    deltaWithSections(`## REMOVED Requirements

### Requirement: Missing
`),
  );
  const missing = oneFinding(checkProject(project), 'spec.requirement_missing');
  assert.match(missing.reports[0]!.problem, /REMOVED/);

  const duplicateBase = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## REMOVED Requirements

### Requirement: Alpha
`),
    },
    baseSpecs: { alpha: baseSpec(['Alpha', 'Alpha']) },
  });
  const duplicated = oneFinding(
    checkProject(duplicateBase),
    'spec.requirement_duplicated',
  );
  assert.match(duplicated.reports[0]!.problem, /REMOVED/);
});

test('RENAMED requires FROM exactly once and TO absent', async (t) => {
  const project = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: renameDelta('Alpha', 'Gamma') },
    baseSpecs: { alpha: baseSpec(['Alpha', 'Beta']) },
  });
  assertNoFindings(checkProject(project));

  await writeText(
    path.join(project.changeDir, 'specs', 'alpha', 'spec.md'),
    renameDelta('Missing', 'Gamma'),
  );
  const missing = oneFinding(checkProject(project), 'spec.requirement_missing');
  assert.match(missing.reports[0]!.problem, /RENAMED FROM/);

  await writeText(
    path.join(project.changeDir, 'specs', 'alpha', 'spec.md'),
    renameDelta('Alpha', 'Beta'),
  );
  const collision = oneFinding(
    checkProject(project),
    'spec.requirement_collision',
  );
  assert.match(collision.reports[0]!.problem, /RENAMED TO/);

  const duplicateBase = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: renameDelta('Alpha', 'Gamma') },
    baseSpecs: { alpha: baseSpec(['Alpha', 'Alpha']) },
  });
  const duplicated = oneFinding(
    checkProject(duplicateBase),
    'spec.requirement_duplicated',
  );
  assert.match(duplicated.reports[0]!.problem, /RENAMED FROM/);

  const noBase = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: renameDelta('Alpha', 'Gamma') },
  });
  const noBaseFinding = oneFinding(
    checkProject(noBase),
    'spec.requirement_missing',
  );
  assert.match(noBaseFinding.reports[0]!.problem, /does not exist/);
});

test('MODIFIED after a rename refers to the new name', async (t) => {
  const base = baseSpec(['Alpha']);
  const project = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: renameDelta(
        'Alpha',
        'Gamma',
        `\n## MODIFIED Requirements\n\n${requirementBlock('Gamma')}`,
      ),
    },
    baseSpecs: { alpha: base },
  });
  assertNoFindings(checkProject(project));

  await writeText(
    path.join(project.changeDir, 'specs', 'alpha', 'spec.md'),
    renameDelta(
      'Alpha',
      'Gamma',
      `\n## MODIFIED Requirements\n\n${requirementBlock('Alpha')}`,
    ),
  );
  const oldName = oneFinding(checkProject(project), 'spec.modified_old_name');
  assert.equal(oldName.severity, 'blocker');
  assert.match(oldName.reports[0]!.problem, /Gamma/);
  assert.match(oldName.reports[0]!.suggestion, /Gamma/);
  assert.equal(checkProject(project).length, 1);

  await writeText(
    path.join(project.changeDir, 'specs', 'alpha', 'spec.md'),
    renameDelta(
      'Alpha',
      'Gamma',
      '\n## REMOVED Requirements\n\n### Requirement: Gamma\n',
    ),
  );
  assertNoFindings(checkProject(project));
});

test('post-rename headers are used when checking ADDED collisions', async (t) => {
  const project = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## RENAMED Requirements

- FROM: \`### Requirement: Alpha\`
- TO: \`### Requirement: Beta\`

## ADDED Requirements

${requirementBlock('Beta')}
`),
    },
    baseSpecs: { alpha: baseSpec(['Alpha']) },
  });
  const collision = oneFinding(
    checkProject(project),
    'spec.requirement_collision',
  );
  assert.match(collision.reports[0]!.problem, /ADDED.*Beta/);
});

test('headings inside fenced code blocks are ignored', async (t) => {
  const fencedRequirement = `
\`\`\`md
### Requirement: Ghost
The system SHALL not exist.
\`\`\`
`;
  const fakeOnly = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## MODIFIED Requirements

${requirementBlock('Ghost')}
`),
    },
    baseSpecs: { alpha: baseSpec(['Alpha'], fencedRequirement) },
  });
  oneFinding(checkProject(fakeOnly), 'spec.requirement_missing');

  const realPlusFencedDuplicate = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## MODIFIED Requirements

${requirementBlock('Ghost')}
`),
    },
    baseSpecs: { alpha: baseSpec(['Alpha', 'Ghost'], fencedRequirement) },
  });
  assertNoFindings(checkProject(realPlusFencedDuplicate));

  const fencedAdded = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: {
      alpha: deltaWithSections(`## ADDED Requirements

\`\`\`md
### Requirement: Alpha
The system SHALL not be parsed.
\`\`\`

${requirementBlock('New')}
`),
    },
    baseSpecs: { alpha: baseSpec(['Alpha']) },
  });
  assertNoFindings(checkProject(fencedAdded));
});

test('another active change touching the same capability is a nit naming it', async (t) => {
  const project = await setupProject(t, {
    proposal: proposalWithCapabilities(['alpha']),
    deltas: { alpha: addedDelta('One') },
  });
  const sibling = path.join(project.root, 'openspec', 'changes', 'sibling');
  await writeText(
    path.join(sibling, 'specs', 'alpha', 'spec.md'),
    addedDelta('Sibling one'),
  );
  const other = path.join(project.root, 'openspec', 'changes', 'other');
  await writeText(
    path.join(other, 'specs', 'beta', 'spec.md'),
    addedDelta('Other one'),
  );
  const archived = path.join(project.root, 'openspec', 'changes', 'archive', 'old');
  await writeText(
    path.join(archived, 'specs', 'alpha', 'spec.md'),
    addedDelta('Old one'),
  );

  const findings = checkProject(project);
  const shared = oneFinding(findings, 'capability.shared_change');
  assert.equal(shared.severity, 'nit');
  assert.equal(shared.file, 'specs/alpha/spec.md');
  assert.match(shared.reports[0]!.problem, /sibling/);
  assert.doesNotMatch(shared.reports[0]!.problem, /\barchive\b|\bold\b|\bother\b/);
  assert.equal(findings.length, 1);

  assert.deepEqual(sharedCapabilities(project.root, 'demo'), [
    { capability: 'alpha', changes: ['sibling'] },
  ]);
  assert.deepEqual(sharedCapabilities(project.root, 'other'), []);
  assert.deepEqual(listActiveCapabilityChanges(project.root), [
    { capability: 'alpha', changes: ['demo', 'sibling'] },
    { capability: 'beta', changes: ['other'] },
  ]);
});

test('plan entries that are symlinks outside the change folder are blockers', async (t) => {
  const outsideDir = await makeTempDir('orca-openspec-egm-outside-');
  t.after(() => removeDir(outsideDir));
  const outsideFile = await writeText(
    path.join(outsideDir, 'proposal.md'),
    '# Proposal\n',
  );

  const escapedFileProject = await setupProject(t, { proposal: null });
  await symlink(outsideFile, path.join(escapedFileProject.changeDir, 'proposal.md'));
  const escapedFile = oneFinding(
    checkProject(escapedFileProject),
    'plan.symlink_escape',
  );
  assert.equal(escapedFile.severity, 'blocker');
  assert.equal(escapedFile.file, 'proposal.md');

  const insideProject = await setupProject(t, { proposal: null });
  const insideFile = await writeText(
    path.join(insideProject.changeDir, 'real-proposal.md'),
    DEFAULT_PROPOSAL,
  );
  await symlink(insideFile, path.join(insideProject.changeDir, 'proposal.md'));
  assertNoFindings(checkProject(insideProject));

  const unrelated = await setupProject(t);
  await writeText(path.join(outsideDir, 'unrelated.txt'), 'x\n');
  await symlink(
    path.join(outsideDir, 'unrelated.txt'),
    path.join(unrelated.changeDir, 'notes.txt'),
  );
  assertNoFindings(checkProject(unrelated));

  const outsideSpecs = path.join(outsideDir, 'specs-outside');
  await writeText(path.join(outsideSpecs, 'alpha', 'spec.md'), addedDelta('One'));
  const specsProject = await setupProject(t, { proposal: null });
  await symlink(outsideSpecs, path.join(specsProject.changeDir, 'specs'));
  const escapedSpecs = oneFinding(
    checkProject(specsProject),
    'plan.symlink_escape',
  );
  assert.equal(escapedSpecs.file, 'specs');

  const capabilityProject = await setupProject(t, { proposal: null });
  await mkdir(path.join(capabilityProject.changeDir, 'specs'), { recursive: true });
  await symlink(outsideSpecs, path.join(capabilityProject.changeDir, 'specs', 'alpha'));
  const escapedCapability = oneFinding(
    checkProject(capabilityProject),
    'plan.symlink_escape',
  );
  assert.equal(escapedCapability.file, 'specs/alpha');

  const fileProject = await setupProject(t, { proposal: null });
  await mkdir(path.join(fileProject.changeDir, 'specs', 'alpha'), { recursive: true });
  await symlink(
    path.join(outsideSpecs, 'alpha', 'spec.md'),
    path.join(fileProject.changeDir, 'specs', 'alpha', 'spec.md'),
  );
  const escapedSpec = oneFinding(
    checkProject(fileProject),
    'plan.symlink_escape',
  );
  assert.equal(escapedSpec.file, 'specs/alpha/spec.md');
});

test('the repository sample change yields no findings', async (t) => {
  const root = await makeTempDir('orca-openspec-egm-sample-');
  t.after(() => removeDir(root));
  const destination = path.join(
    root,
    'openspec',
    'changes',
    'add-openspec-egm-plugin',
  );
  await mkdir(path.dirname(destination), { recursive: true });
  const source = fileURLToPath(
    new URL('../../openspec/changes/add-openspec-egm-plugin', import.meta.url),
  );
  await cp(source, destination, { recursive: true });

  const findings = runChecks({
    rootDir: root,
    changeName: 'add-openspec-egm-plugin',
    validationIssues: [],
    applyState: { state: 'ready', progress: { total: 75, complete: 0 } },
  });
  assertNoFindings(findings);
});
