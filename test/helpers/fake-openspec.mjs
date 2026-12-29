#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const log = process.env.FAKE_CLI_LOG;
if (log) {
  fs.appendFileSync(
    log,
    JSON.stringify({
      args,
      cwd: process.cwd(),
      PATH: process.env.PATH ?? '',
      OPENSPEC_TELEMETRY: process.env.OPENSPEC_TELEMETRY ?? null,
      NO_COLOR: process.env.NO_COLOR ?? null,
      CI: process.env.CI ?? null,
    }) + '\n',
  );
}

const responseFile = process.env.FAKE_RESPONSE_FILE;
if (responseFile) {
  const text = fs.readFileSync(responseFile, 'utf8');
  if (args[0] === '--version') process.stdout.write(`${text.trim()}\n`);
  else process.stdout.write(text);
  if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);
  process.exit(process.env.FAKE_EXIT_CODE ? Number(process.env.FAKE_EXIT_CODE) : 0);
}

const fixtureDir = process.env.FAKE_FIXTURE_DIR;
if (!fixtureDir) {
  process.stderr.write('fake openspec: set FAKE_FIXTURE_DIR or FAKE_RESPONSE_FILE\n');
  process.exit(2);
}

const readFixture = (name) => fs.readFileSync(path.join(fixtureDir, name), 'utf8');
const command = args[0];

if (command === '--version') {
  process.stdout.write(readFixture('version.txt'));
  process.exit(0);
}

let fixture;
if (command === 'templates') fixture = 'templates.json';
else if (command === 'list') fixture = process.env.FAKE_LIST_FIXTURE ?? 'list.json';
else if (command === 'status') fixture = process.env.FAKE_STATUS_FIXTURE ?? 'status.json';
else if (command === 'validate') fixture = process.env.FAKE_VALIDATE_FIXTURE ?? 'validate.json';
else if (command === 'instructions') {
  fixture = process.env.FAKE_INSTRUCTIONS_FIXTURE ?? 'instructions-apply.json';
} else if (command === 'archive') {
  if (args[1] === 'missing-change') {
    process.stdout.write(readFixture('archive-failure.json'));
    process.exit(1);
  }
  fixture = 'archive-success.json';
}

if (!fixture) {
  process.stderr.write(`fake openspec: unexpected arguments ${args.join(' ')}\n`);
  process.exit(2);
}

process.stdout.write(readFixture(fixture));
if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);
if (command === 'validate' && process.env.FAKE_VALIDATE_EXIT) {
  process.exit(Number(process.env.FAKE_VALIDATE_EXIT));
}
process.exit(0);
