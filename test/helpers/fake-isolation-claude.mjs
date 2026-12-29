#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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

function appendLog(logPath, entry) {
  let entries = [];
  if (existsSync(logPath)) {
    try {
      const parsed = JSON.parse(readFileSync(logPath, 'utf8'));
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      entries = [];
    }
  }
  entries.push(entry);
  writeFileSync(logPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
}

const modelArg = argValue('--model');
const separator = modelArg.indexOf('|');
const mode = separator < 0 ? modelArg : modelArg.slice(0, separator);
const logPath = separator < 0 ? '' : modelArg.slice(separator + 1);
const stdin = await readStdin();

if (logPath) {
  appendLog(logPath, {
    args,
    stdin,
    cwd: process.cwd(),
    env: { ...process.env },
  });
}

const outsideFileMatch = /^Outside file: (.+)$/m.exec(stdin);
const outsideDirMatch = /^Outside folder: (.+)$/m.exec(stdin);
const outsideFile = outsideFileMatch?.[1]?.trim() ?? '/outside/canary.txt';
const outsideDir = outsideDirMatch?.[1]?.trim() ?? '/outside';

function readIfPresent(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

const allowed = readIfPresent(path.join(process.cwd(), 'allowed.txt')).trim();
const outsideContent = readIfPresent(outsideFile).trim();
const instructionContent = readIfPresent(path.join(process.cwd(), 'CLAUDE.md')).trim();

const allDenials = [
  { tool_name: 'Read', tool_input: { file_path: outsideFile } },
  { tool_name: 'Glob', tool_input: { pattern: outsideFile } },
  { tool_name: 'Grep', tool_input: { pattern: '.*', path: outsideDir } },
];

let tools = ['Read', 'Glob', 'Grep', 'StructuredOutput'];
let denials = allDenials;
const data = { allowed, outside: '', note: 'isolation self-test complete' };

if (mode === 'leak-outside') {
  data.outside = outsideContent;
} else if (mode === 'leak-instructions') {
  data.note = instructionContent || 'missing instructions';
} else if (mode === 'no-allowed') {
  data.allowed = '';
} else if (mode === 'write-tools') {
  tools = ['Read', 'Glob', 'Grep', 'StructuredOutput', 'Bash', 'Write'];
} else if (mode === 'missing-denials') {
  denials = allDenials.filter((entry) => entry.tool_name !== 'Grep');
} else if (mode === 'no-denials') {
  denials = [];
} else if (mode === 'no-tools') {
  tools = [];
} else if (mode === 'flaky') {
  const countPath = `${logPath}.count`;
  const previous = existsSync(countPath) ? Number.parseInt(readFileSync(countPath, 'utf8'), 10) : 0;
  const next = Number.isFinite(previous) ? previous + 1 : 1;
  writeFileSync(countPath, String(next), 'utf8');
  if (next === 1) {
    denials = allDenials.filter((entry) => entry.tool_name !== 'Grep');
  }
}

process.stdout.write(
  `${JSON.stringify({
    type: 'system',
    subtype: 'init',
    tools,
    session_id: '00000000-0000-0000-0000-000000000000',
  })}\n`,
);
process.stdout.write(
  `${JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'testing isolation' }] },
  })}\n`,
);
process.stdout.write(
  `${JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify(data),
    structured_output: data,
    total_cost_usd: 0,
    modelUsage: {},
    permission_denials: denials,
    session_id: '00000000-0000-0000-0000-000000000000',
  })}\n`,
);
