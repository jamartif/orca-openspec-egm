#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATCH_PATH = path.join(PROJECT_ROOT, 'vendor', 'egm.patch');
const DEST_DIR = path.join(PROJECT_ROOT, 'vendor', 'egm');
const UPSTREAM_URL = 'https://github.com/google/elephant-goldfish-model.git';
const COMMIT = 'b3f67f34b64fa86fee6fb5998915a2f1fb5cb496';

// Exactly the files listed in openspec/changes/add-openspec-egm-plugin/design.md, D2.
const FILES = [
  'LICENSE',
  'agents/bootstrap_orchestrator.md',
  'agents/codebase_details.md',
  'agents/comprehension.md',
  'agents/design_critic.md',
  'agents/implementation_readiness.md',
  'agents/inventive_catalyst.md',
  'agents/structural.md',
  'agents/style.md',
  'agents/synthesizer.md',
  'agents/zoom_out.md',
  'docs/claude.md',
  'docs/codex.md',
  'docs/harnesses.md',
  'resources/document_standards/feature-spec-standard.md',
  'resources/document_standards/heilmeier-standard.md',
  'resources/document_standards/implementation-readiness-standard.md',
  'resources/document_standards/re-implementation-standard.md',
  'resources/document_standards/zoom-out-standard.md',
  'resources/execution_instructions.md',
  'resources/formats/classic.md',
  'resources/formats/openspec.md',
  'resources/formats/resolver.md',
  'skills/egm-draft/SKILL.md',
  'skills/egm-draft/assets/icon.svg',
  'skills/egm-draft/references/design_doc.md'
];

function git(args, { cwd, buffer = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: buffer ? undefined : 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString('utf8')
      : String(result.stderr ?? '');
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${stderr.trim()}`);
  }
  return result.stdout;
}

function parseArgs(argv) {
  let check = false;
  let source = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--source') {
      index += 1;
      if (index >= argv.length) throw new Error('--source requires a path');
      source = argv[index];
    } else if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { check, source };
}

function prepareRepository(tempRoot, source) {
  if (source) {
    const repo = path.resolve(source);
    if (!existsSync(repo)) throw new Error(`Source clone not found: ${repo}`);
    git(['-C', repo, 'cat-file', '-e', `${COMMIT}^{commit}`]);
    return repo;
  }

  const repo = path.join(tempRoot, 'upstream');
  mkdirSync(repo);
  git(['init', '-q', repo]);
  git(['-C', repo, 'remote', 'add', 'origin', UPSTREAM_URL]);
  try {
    git(['-C', repo, 'fetch', '--quiet', '--depth', '1', 'origin', COMMIT]);
  } catch (fetchError) {
    try {
      git(['-C', repo, 'fetch', '--quiet', 'origin']);
    } catch {
      throw fetchError;
    }
  }
  git(['-C', repo, 'cat-file', '-e', `${COMMIT}^{commit}`]);
  return repo;
}

function copyCommitFiles(repo, stagingRoot) {
  for (const relativePath of FILES) {
    const bytes = git(['-C', repo, 'cat-file', 'blob', `${COMMIT}:${relativePath}`], {
      buffer: true
    });
    const destination = path.join(stagingRoot, relativePath);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
  }
}

function patchedFiles(patchText) {
  const files = [];
  for (const line of patchText.split(/\r?\n/)) {
    if (!line.startsWith('diff --git ')) continue;
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (!match || match[1] !== match[2]) {
      throw new Error(`Unsupported patch header: ${line}`);
    }
    files.push(match[1]);
  }
  if (files.length === 0) throw new Error('vendor/egm.patch contains no file diffs');
  for (const file of files) {
    if (!FILES.includes(file)) {
      throw new Error(`vendor/egm.patch touches a file outside D2: ${file}`);
    }
  }
  return files;
}

function applyPatch(stagingRoot) {
  const patchText = readFileSync(PATCH_PATH, 'utf8');
  const modified = patchedFiles(patchText);
  git(['apply', '--whitespace=nowarn', PATCH_PATH], { cwd: stagingRoot });
  return modified;
}

function writeNotice(stagingRoot, modifiedFiles) {
  const notice = [
    'Elephant-Goldfish Model (EGM)',
    '',
    'Source: https://github.com/google/elephant-goldfish-model',
    `Commit: ${COMMIT}`,
    'License: Apache-2.0 (see LICENSE)',
    '',
    'This directory contains an adapted subset of EGM files from the commit above.',
    'Upstream files were copied byte for byte and then modified by vendor/egm.patch.',
    '',
    'Modified files:',
    ...modifiedFiles.map((file) => `- ${file}`),
    '',
    'prompts/drift.md is adapted from skills/egm-drift-report/SKILL.md at the same commit.',
    ''
  ].join('\n');
  writeFileSync(path.join(stagingRoot, 'NOTICE'), notice);
}

function readTree(root) {
  const files = new Map();
  if (!existsSync(root)) return files;
  if (!statSync(root).isDirectory()) throw new Error(`${root} is not a directory`);
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        const relativePath = path.relative(root, fullPath).split(path.sep).join('/');
        files.set(relativePath, readFileSync(fullPath));
      }
    }
  };
  walk(root);
  return files;
}

function compareTrees(expectedRoot, actualRoot) {
  const expected = readTree(expectedRoot);
  const actual = readTree(actualRoot);
  const differences = [];
  for (const relativePath of [...expected.keys()].sort()) {
    if (!actual.has(relativePath)) {
      differences.push(`missing from vendor/egm/: ${relativePath}`);
    } else if (!expected.get(relativePath).equals(actual.get(relativePath))) {
      differences.push(`differs from vendor/egm/: ${relativePath}`);
    }
  }
  for (const relativePath of [...actual.keys()].sort()) {
    if (!expected.has(relativePath)) {
      differences.push(`extra in vendor/egm/: ${relativePath}`);
    }
  }
  return differences;
}

function main() {
  const { check, source } = parseArgs(process.argv.slice(2));
  if (!existsSync(PATCH_PATH)) throw new Error(`Patch not found: ${PATCH_PATH}`);

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'vendor-egm-'));
  try {
    const repo = prepareRepository(tempRoot, source);
    const stagingRoot = path.join(tempRoot, 'staging');
    mkdirSync(stagingRoot);
    copyCommitFiles(repo, stagingRoot);
    const modified = applyPatch(stagingRoot);
    writeNotice(stagingRoot, modified);

    if (check) {
      const differences = compareTrees(stagingRoot, DEST_DIR);
      if (differences.length > 0) {
        console.error('vendor/egm/ differs from the generated tree:');
        for (const difference of differences) console.error(`  ${difference}`);
        process.exitCode = 1;
        return;
      }
      console.log('vendor/egm/ matches the generated tree.');
      return;
    }

    mkdirSync(path.dirname(DEST_DIR), { recursive: true });
    rmSync(DEST_DIR, { recursive: true, force: true });
    cpSync(stagingRoot, DEST_DIR, { recursive: true });
    console.log(
      `Wrote vendor/egm/ (${FILES.length} upstream files + NOTICE, ${modified.length} patched files).`
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
