#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);

function argValue(name) {
  const index = args.indexOf(name);
  if (index < 0) return '';
  return args[index + 1] ?? '';
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function successResult(model, data) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify(data),
    structured_output: data,
    total_cost_usd: 0.003,
    modelUsage: {
      [model || 'fake-model']: {
        inputTokens: 12,
        outputTokens: 6,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.003,
      },
    },
    permission_denials: [],
  };
}

const model = argValue('--model');
const stdin = await readStdin();
const logMatch = /^FAKE_LOG=(.+)$/m.exec(stdin);
if (logMatch) {
  // Reviewers run at the same time and share this file: rename so it is never half written.
  const partial = `${logMatch[1].trim()}.${process.pid}`;
  writeFileSync(
    partial,
    JSON.stringify({ args, stdin, cwd: process.cwd() }, null, 2),
    'utf8',
  );
  renameSync(partial, logMatch[1].trim());
}

if (model.startsWith('sleep|')) {
  const prefix = model.slice('sleep|'.length);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  if (prefix) {
    writeFileSync(`${prefix}-${process.pid}.txt`, `${process.pid}\n${child.pid}\n`, 'utf8');
  }
  setInterval(() => {}, 1000);
} else {
  const capability = /^Capability: (.+)$/m.exec(stdin)?.[1]?.trim() ?? '';
  const differences =
    capability === 'alpha'
      ? [
          {
            requirement: 'Value is exported',
            kind: 'deviation',
            priority: 'high',
            specSays: 'The module exports the value 1.',
            codeDoes: 'It exports a different value.',
            file: 'src/app.ts',
            quote: 'export const value = 1;',
            action: 'code',
          },
        ]
      : [];
  process.stdout.write(`${JSON.stringify(successResult(model, { differences }))}\n`);
}
