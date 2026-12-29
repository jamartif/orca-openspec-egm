#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

function fixture(name) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return readFileSync(path.join(dir, '..', 'fixtures', 'claude', name), 'utf8');
}

function writeLog(stdin) {
  const match = /^FAKE_LOG=(.+)$/m.exec(stdin);
  if (!match) return;
  const logPath = match[1].trim();
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    env[key] = value;
  }
  writeFileSync(
    logPath,
    JSON.stringify({ args, stdin, cwd: process.cwd(), env }, null, 2),
    'utf8',
  );
}

function successResult(model, data) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify(data),
    structured_output: data,
    total_cost_usd: 0.0123,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 2,
    },
    modelUsage: {
      [model || 'fake-model']: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 3,
        costUSD: 0.0123,
      },
    },
    permission_denials: [],
    session_id: '00000000-0000-0000-0000-000000000000',
  };
}

function errorResult(fields) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: true,
    total_cost_usd: 0,
    modelUsage: {},
    permission_denials: [],
    ...fields,
  };
}

function emitJson(value) {
  process.stdout.write(`${JSON.stringify({ ...value, permission_denials: value.permission_denials ?? [] })}\n`);
}

const model = argValue('--model');
const streamJson = argValue('--output-format') === 'stream-json';
const stdin = await readStdin();
writeLog(stdin);

if (model === 'fake-sleep') {
  setTimeout(() => {}, 60_000);
} else if (model === 'fixture-success') {
  process.stdout.write(fixture('success.json'));
} else if (model === 'fixture-model-unavailable' || model === 'does-not-exist') {
  process.stdout.write(fixture('model-unavailable.json'));
  process.stderr.write(fixture('model-unavailable.stderr.txt'));
  process.exitCode = 1;
} else if (model === 'fixture-no-session') {
  process.stdout.write(fixture('no-session.json'));
  process.exitCode = 1;
} else if (model === 'fixture-quota') {
  process.stdout.write(fixture('quota-unverified.json'));
  process.exitCode = 1;
} else if (model === 'fake-no-session') {
  emitJson(
    errorResult({
      api_error: 'no_credential',
      result: 'Not logged in · Please run /login',
    }),
  );
  process.exitCode = 1;
} else if (model === 'fake-quota') {
  emitJson(
    errorResult({
      api_error_status: 429,
      api_error_type: 'rate_limit_error',
      result: 'You have reached your usage limit.',
    }),
  );
  process.exitCode = 1;
} else if (model === 'fake-no-session-text') {
  process.stderr.write('Not logged in · Please run /login\n');
  process.exitCode = 1;
} else if (model === 'fake-model-text') {
  process.stderr.write("Error: There's an issue with the selected model (does-not-exist).\n");
  process.exitCode = 1;
} else if (model === 'fake-invalid') {
  emitJson({ type: 'result', subtype: 'success', is_error: false, result: 'text only' });
} else if (model === 'fake-garbage') {
  process.stdout.write('not json at all\n');
  process.stderr.write('boom\n');
  process.exitCode = 1;
} else if (model === 'fake-empty') {
  process.exitCode = 0;
} else if (model === 'fake-stderr') {
  process.stderr.write('boom failure\n');
  process.exitCode = 2;
} else if (model === 'fake-exit1-valid') {
  emitJson(successResult(model, { summary: 'ok', findings: [] }));
  process.exitCode = 1;
} else if (model === 'fake-trace' || streamJson) {
  if (!streamJson) {
    emitJson(successResult(model, { summary: 'ok', findings: [] }));
  } else {
    process.stdout.write(
      `${JSON.stringify({
        type: 'system',
        subtype: 'init',
        tools: ['Read', 'Glob', 'Grep'],
        session_id: '00000000-0000-0000-0000-000000000000',
      })}\n`,
    );
    process.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'checking' }] },
      })}\n`,
    );
    const result = successResult(model, { summary: 'traced', findings: [] });
    result.permission_denials = [
      { tool_name: 'Read', tool_input: { file_path: '/outside/secret.txt' } },
      { tool_name: 'Glob', tool_input: { pattern: '/outside/*' } },
    ];
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} else {
  emitJson(successResult(model, { summary: 'ok', findings: [] }));
}
