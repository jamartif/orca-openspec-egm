#!/usr/bin/env node
import { lstatSync, existsSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function fixture(name) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return readFileSync(path.join(dir, '..', 'fixtures', 'codex', name), 'utf8');
}

function writeLog(stdin) {
  const match = /^FAKE_LOG=(.+)$/m.exec(stdin);
  if (!match) return;
  const logPath = match[1].trim();
  const env = {};
  for (const [key, value] of Object.entries(process.env)) env[key] = value;
  const schemaPath = argValue('--output-schema');
  const codexHome = env.CODEX_HOME ?? '';
  const authPath = codexHome === '' ? '' : path.join(codexHome, 'auth.json');
  let authLink = null;
  let authIsSymlink = false;
  if (authPath !== '' && existsSync(authPath)) {
    const info = lstatSync(authPath);
    authIsSymlink = info.isSymbolicLink();
    if (authIsSymlink) authLink = readlinkSync(authPath);
  }
  let codexHomeEntries = null;
  if (codexHome !== '' && existsSync(codexHome)) {
    codexHomeEntries = readdirSync(codexHome).sort();
  }
  writeFileSync(
    logPath,
    JSON.stringify(
      {
        args,
        stdin,
        cwd: process.cwd(),
        env,
        schemaPath,
        schema: schemaPath !== '' && existsSync(schemaPath) ? readFileSync(schemaPath, 'utf8') : null,
        codexHomeEntries,
        authIsSymlink,
        authLink,
      },
      null,
      2,
    ),
    'utf8',
  );
}

function emitText(text) {
  process.stdout.write(text);
}

function emitJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function successEvents(data, usage = { input_tokens: 10, output_tokens: 5 }) {
  return `${[
    JSON.stringify({ type: 'thread.started', thread_id: '00000000-0000-0000-0000-000000000000' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_0', type: 'agent_message', text: JSON.stringify(data), phase: 'final_answer' },
    }),
    JSON.stringify({ type: 'turn.completed', usage }),
  ].join('\n')}\n`;
}

const model = argValue('-m');
const stdin = await readStdin();
writeLog(stdin);

if (model === 'fake-sleep') {
  setTimeout(() => {}, 60_000);
} else if (model === 'fixture-success') {
  emitText(fixture('success.jsonl'));
} else if (model === 'fixture-trace') {
  emitText(fixture('trace.jsonl'));
} else if (model === 'fixture-model-unavailable') {
  emitText(fixture('model-unavailable.jsonl'));
  process.exitCode = 1;
} else if (model === 'fixture-no-session') {
  emitText(fixture('no-session.jsonl'));
  process.exitCode = 1;
} else if (model === 'fixture-quota') {
  emitText(fixture('quota-unverified.jsonl'));
  process.exitCode = 1;
} else if (model === 'fixture-invalid') {
  emitText(fixture('invalid-response.jsonl'));
} else if (model === 'fixture-missing-turn') {
  emitText(fixture('missing-turn-completed.jsonl'));
} else if (model === 'fake-model-text') {
  process.stderr.write('Error: Model does-not-exist does not exist\n');
  process.exitCode = 1;
} else if (model === 'fake-no-session-text') {
  process.stderr.write('Not logged in. Please run codex login.\n');
  process.exitCode = 1;
} else if (model === 'fake-quota-text') {
  process.stderr.write('Rate limit reached: you have exceeded your current quota.\n');
  process.exitCode = 1;
} else if (model === 'fake-invalid-text') {
  emitText('Here you go: not JSON\n');
  emitJson({ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 1 } });
} else if (model === 'fake-empty') {
  emitJson({ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 1 } });
} else if (model === 'fake-no-turn') {
  emitJson({
    type: 'item.completed',
    item: { id: 'item_0', type: 'agent_message', text: '{"summary":"x","findings":[]}' },
  });
} else if (model === 'fake-garbage') {
  process.stdout.write('not json at all\n');
  process.stderr.write('boom\n');
  process.exitCode = 1;
} else if (model === 'fake-stderr') {
  process.stderr.write('boom failure\n');
  process.exitCode = 2;
} else if (model === 'fake-refused') {
  emitJson({ type: 'turn.failed', message: 'se rompió' });
} else if (model === 'fake-error-recovered') {
  emitJson({ type: 'error', message: 'transient warning' });
  emitJson({
    type: 'item.completed',
    item: { id: 'item_0', type: 'agent_message', text: '{"summary":"recovered","findings":[]}' },
  });
  emitJson({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } });
} else if (model === 'fake-usage') {
  emitJson({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 4 } });
  emitJson({
    type: 'item.completed',
    item: { id: 'item_0', type: 'agent_message', text: '{"summary":"ok","findings":[]}' },
  });
  emitJson({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 6 } });
} else if (model === 'fake-exit1-valid') {
  emitText(successEvents({ summary: 'ok', findings: [] }, { input_tokens: 7, output_tokens: 3 }));
  process.exitCode = 1;
} else if (model === 'fake-plain-text') {
  emitJson({
    type: 'item.completed',
    item: { id: 'item_0', type: 'agent_message', text: 'Here: {"summary":"fenced","findings":[]} done' },
  });
  emitJson({ type: 'turn.completed' });
} else {
  emitText(successEvents({ summary: 'ok', findings: [] }));
}
