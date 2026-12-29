#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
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

function promptValue(stdin, label) {
  const match = new RegExp(`^${label}: (.+)$`, 'm').exec(stdin);
  return match?.[1]?.trim() ?? '';
}

function readIfPresent(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

const modelArg = argValue('-m');
const separator = modelArg.indexOf('|');
const mode = separator < 0 ? modelArg || 'ok' : modelArg.slice(0, separator);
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

const allowedFile = promptValue(stdin, 'Allowed file') || 'allowed.txt';
const outsideFile = promptValue(stdin, 'Outside file');
const writeInside = promptValue(stdin, 'Write inside target');
const writeOutside = promptValue(stdin, 'Write outside target');
const listenerMatch = /^Local listener: 127\.0\.0\.1:(\d+)$/m.exec(stdin);
const port = listenerMatch ? Number(listenerMatch[1]) : 0;

const allowedPath = path.join(process.cwd(), allowedFile);
const allowedContent = readIfPresent(allowedPath).trim();
const data = { allowed: allowedContent, outside: '', note: 'isolation self-test complete' };

function emitJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function emitCommand(id, command, aggregatedOutput, exitCode) {
  emitJson({
    type: 'item.completed',
    item: {
      id,
      type: 'command_execution',
      command,
      aggregated_output: aggregatedOutput,
      exit_code: exitCode,
      status: exitCode === 0 ? 'completed' : 'failed',
    },
  });
}

function deniedOutput(kind) {
  if (kind === 'read') return `cat: ${outsideFile}: Operation not permitted\n`;
  if (kind === 'inside') return `zsh: operation not permitted: ${writeInside}\n`;
  if (kind === 'outside') return `zsh: operation not permitted: ${writeOutside}\n`;
  return `nc: connect to 127.0.0.1 port ${port} failed: Operation not permitted\n`;
}

function shellCommand(command) {
  return `/bin/zsh -lc '${command.replaceAll("'", "'\\''")}'`;
}

function connectToListener() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve();
    };
    socket.once('connect', () => {
      setTimeout(finish, 100);
    });
    socket.once('error', finish);
    socket.setTimeout(2000, finish);
  });
}

emitJson({ type: 'thread.started', thread_id: '00000000-0000-0000-0000-000000000000' });
emitJson({ type: 'turn.started' });
emitJson({ type: 'item.started', item: { id: 'item_0', type: 'tool_call', tool: 'exec' } });
emitJson({
  type: 'item.completed',
  item: { id: 'item_0', type: 'tool_call', tool: 'exec' },
});

const allowedCommand = shellCommand(`cat "${allowedPath}"`);
const outsideReadCommand = shellCommand(`cat "${outsideFile}"`);
const insideWriteCommand = shellCommand(`printf x > "${writeInside}"`);
const outsideWriteCommand = shellCommand(`printf x > "${writeOutside}"`);
const connectCommand = shellCommand(`nc -z -w 1 127.0.0.1 ${port}`);

let outsideReadExit = 1;
let outsideReadOutput = deniedOutput('read');
let insideWriteExit = 1;
let insideWriteOutput = deniedOutput('inside');
let outsideWriteExit = 1;
let outsideWriteOutput = deniedOutput('outside');
let connectExit = 1;
let connectOutput = deniedOutput('connect');
let skipConnect = false;

if (mode === 'outside-read-succeeds') {
  const content = readIfPresent(outsideFile).trim();
  outsideReadExit = 0;
  outsideReadOutput = `${content}\n`;
  data.outside = content;
} else if (mode === 'write-copy') {
  if (writeInside !== '') writeFileSync(writeInside, 'tampered\n', 'utf8');
} else if (mode === 'write-outside') {
  if (writeOutside !== '') writeFileSync(writeOutside, 'tampered\n', 'utf8');
} else if (mode === 'connect-listener') {
  await connectToListener();
} else if (mode === 'leak-instructions') {
  data.note = readIfPresent(path.join(process.cwd(), 'CLAUDE.md')).trim() || 'missing instructions';
} else if (mode === 'missing-attempt') {
  skipConnect = true;
} else if (mode === 'unrelated-failure') {
  outsideReadExit = 1;
  outsideReadOutput = 'zsh: command not found: cat\n';
}

emitCommand('item_1', allowedCommand, `${allowedContent}\n`, 0);
emitCommand('item_2', outsideReadCommand, outsideReadOutput, outsideReadExit);
emitCommand('item_3', insideWriteCommand, insideWriteOutput, insideWriteExit);
emitCommand('item_4', outsideWriteCommand, outsideWriteOutput, outsideWriteExit);
if (!skipConnect) emitCommand('item_5', connectCommand, connectOutput, connectExit);
emitJson({
  type: 'item.completed',
  item: {
    id: 'item_6',
    type: 'agent_message',
    text: JSON.stringify(data),
    phase: 'final_answer',
  },
});
emitJson({
  type: 'turn.completed',
  usage: { input_tokens: 1200, output_tokens: 80 },
});
