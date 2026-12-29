#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);

function argValue(name) {
  const index = args.indexOf(name);
  if (index < 0) return '';
  return args[index + 1] ?? '';
}

const model = argValue('--model');
const prefix = model.startsWith('sleep|') ? model.slice('sleep|'.length) : '';

const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
});
if (prefix) {
  writeFileSync(`${prefix}-${process.pid}.txt`, `${process.pid}\n${child.pid}\n`, 'utf8');
}

process.stdin.resume();
setInterval(() => {}, 1000);
