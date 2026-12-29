#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const logPath = process.env.FAKE_CLI_LOG;

function log() {
  if (!logPath) return;
  fs.appendFileSync(
    logPath,
    `${JSON.stringify({
      args,
      cwd: process.cwd(),
      OPENSPEC_TELEMETRY: process.env.OPENSPEC_TELEMETRY ?? null,
      NO_COLOR: process.env.NO_COLOR ?? null,
      CI: process.env.CI ?? null,
    })}\n`,
    'utf8',
  );
}

function readConfig() {
  const file = path.join(process.cwd(), 'openspec', '.fake-openspec.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function argValue(name) {
  const index = args.indexOf(name);
  if (index < 0) return '';
  return args[index + 1] ?? '';
}

function findChange(change) {
  const dir = path.join(process.cwd(), 'openspec', 'changes', change);
  return fs.existsSync(dir) ? dir : null;
}

function countTasks(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8');
    const matches = [...text.matchAll(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[([ xX])\]/gm)];
    const total = matches.length;
    const complete = matches.filter((match) => match[1] !== ' ').length;
    return { total, complete };
  } catch {
    return { total: 0, complete: 0 };
  }
}

function readSkipSpecs(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, '.openspec.yaml'), 'utf8');
    return /^skip_specs:\s*true\b/m.test(text);
  } catch {
    return false;
  }
}

function hasDeltaSpec(dir) {
  const specsDir = path.join(dir, 'specs');
  try {
    for (const entry of fs.readdirSync(specsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(specsDir, entry.name, 'spec.md'))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function pickOverride(config, key, change) {
  const value = config[key];
  if (!value || typeof value !== 'object') return null;
  if (value[change] && typeof value[change] === 'object') return value[change];
  if (value.default && typeof value.default === 'object') return value.default;
  return value;
}

const config = readConfig();
const command = args[0];
const traceEnabled = config.trace === true || process.env.FAKE_OPENSPEC_TRACE === '1';
function trace(phase) {
  if (!traceEnabled || !logPath) return;
  fs.appendFileSync(
    logPath,
    `${JSON.stringify({ phase, pid: process.pid, args, time: Date.now() })}\n`,
    'utf8',
  );
}
if (traceEnabled) {
  process.on('exit', () => trace('end'));
  trace('start');
}
log();
if (typeof config.delayMs === 'number' && config.delayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, config.delayMs));
}

if (command === '--version') {
  const version = config.version ?? process.env.FAKE_OPENSPEC_VERSION ?? '2.5.0';
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

if (config.failCommand === command) {
  process.stderr.write(`${config.failMessage ?? `${command} failed`}\n`);
  process.exit(1);
}

if (command === 'templates') {
  if (config.templatesMissingField) {
    process.stdout.write(JSON.stringify({
      proposal: { source: 'package' },
      specs: { source: 'package' },
      design: { source: 'package' },
    }));
    process.exit(0);
  }
  const source = config.templatesSource ?? 'package';
  process.stdout.write(
    `${JSON.stringify({
      proposal: { source, path: '/tmp/proposal.md' },
      specs: { source, path: '/tmp/spec.md' },
      design: { source, path: '/tmp/design.md' },
      tasks: { source, path: '/tmp/tasks.md' },
    })}\n`,
  );
  process.exit(0);
}

if (command === 'list') {
  const override = config.listOverride;
  if (override && typeof override === 'object') {
    process.stdout.write(`${JSON.stringify(override)}\n`);
    process.exit(0);
  }
  const changesDir = path.join(process.cwd(), 'openspec', 'changes');
  const changes = [];
  try {
    for (const entry of fs.readdirSync(changesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'archive' || entry.name.startsWith('.')) continue;
      const dir = path.join(changesDir, entry.name);
      const counts = countTasks(dir);
      changes.push({
        name: entry.name,
        completedTasks: counts.complete,
        totalTasks: counts.total,
      });
    }
  } catch {
    // No changes directory: empty list.
  }
  changes.sort((left, right) => left.name.localeCompare(right.name));
  process.stdout.write(
    `${JSON.stringify({
      changes,
      root: { path: process.cwd(), source: config.rootSource ?? 'nearest' },
    })}\n`,
  );
  process.exit(0);
}

if (command === 'status') {
  const change = argValue('--change');
  const dir = findChange(change);
  if (dir === null) {
    process.stdout.write(`${JSON.stringify({ status: [{ message: `Change '${change}' not found` }] })}\n`);
    process.exit(1);
  }
  const override = pickOverride(config, 'statusOverride', change);
  if (override) {
    process.stdout.write(`${JSON.stringify(override)}\n`);
    process.exit(0);
  }
  const statusOf = (file) => (fs.existsSync(path.join(dir, file)) ? 'done' : 'ready');
  const specs = readSkipSpecs(dir) ? 'skipped' : hasDeltaSpec(dir) ? 'done' : 'ready';
  process.stdout.write(
    `${JSON.stringify({
      changeName: change,
      schemaName: 'spec-driven',
      artifacts: [
        { id: 'proposal', status: statusOf('proposal.md') },
        { id: 'specs', status: specs },
        { id: 'design', status: statusOf('design.md') },
        { id: 'tasks', status: statusOf('tasks.md') },
      ],
    })}\n`,
  );
  process.exit(0);
}

if (command === 'validate') {
  const change = args[1] ?? '';
  const dir = findChange(change);
  if (dir === null) {
    process.stdout.write(`${JSON.stringify({ status: [{ message: `Change '${change}' not found` }] })}\n`);
    process.exit(1);
  }
  const override = pickOverride(config, 'validateOverride', change);
  if (override) {
    process.stdout.write(`${JSON.stringify(override)}\n`);
    process.exit(0);
  }
  let issues = config.validateIssues ?? [];
  if (issues && !Array.isArray(issues) && typeof issues === 'object') {
    issues = issues[change] ?? issues.default ?? [];
  }
  const valid = issues.length === 0 && config.validateValid !== false;
  process.stdout.write(
    `${JSON.stringify({
      items: [{ id: change, type: 'change', valid, issues }],
    })}\n`,
  );
  process.exit(0);
}

if (command === 'instructions' && args[1] === 'apply') {
  const change = argValue('--change');
  const dir = findChange(change);
  if (dir === null) {
    process.stdout.write(`${JSON.stringify({ status: [{ message: `Change '${change}' not found` }] })}\n`);
    process.exit(1);
  }
  const override = pickOverride(config, 'applyOverride', change);
  if (override) {
    process.stdout.write(`${JSON.stringify(override)}\n`);
    process.exit(0);
  }
  const counts = countTasks(dir);
  const total = config.applyTotal ?? counts.total;
  const complete = config.applyComplete ?? counts.complete;
  process.stdout.write(
    `${JSON.stringify({
      state: config.applyState ?? 'ready',
      progress: { total, complete },
    })}\n`,
  );
  process.exit(0);
}

if (command === 'archive') {
  const change = args[1] ?? '';
  const dir = findChange(change);
  if (dir === null) {
    process.stdout.write(
      `${JSON.stringify({ archive: null, status: [{ message: `Change '${change}' not found` }] })}\n`,
    );
    process.exit(1);
  }
  const override = pickOverride(config, 'archiveOverride', change);
  if (override) {
    process.stdout.write(`${JSON.stringify(override)}\n`);
    process.exit(0);
  }
  const skip = readSkipSpecs(dir);
  const timestamp = typeof config.archiveTimestamp === 'string' ? config.archiveTimestamp : '2026-12-29';
  const archivedAs = `${timestamp}-${change}`;
  const archiveDir = path.join(process.cwd(), 'openspec', 'changes', 'archive');
  const destination = path.join(archiveDir, archivedAs);
  try {
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.rmSync(destination, { recursive: true, force: true });
    fs.renameSync(dir, destination);
  } catch (error) {
    process.stderr.write(`fake openspec: archive move failed: ${String(error)}\n`);
    process.exit(1);
  }
  const archive = {
    change,
    archivedAs,
    path: destination,
    specsUpdated: !skip,
  };
  if (!skip) {
    archive.totals =
      config.archiveTotals && typeof config.archiveTotals === 'object'
        ? config.archiveTotals
        : { added: 1, modified: 0, removed: 0, renamed: 0 };
  }
  process.stdout.write(
    `${JSON.stringify({
      archive,
      root: { path: process.cwd(), source: config.rootSource ?? 'nearest' },
    })}\n`,
  );
  process.exit(0);
}

process.stderr.write(`fake openspec: unexpected arguments ${args.join(' ')}\n`);
process.exit(2);
