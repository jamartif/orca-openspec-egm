#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

const CONFIG_PATH = __CONFIG_PATH__;
const args = process.argv.slice(2);

function argValue(name) {
  const index = args.indexOf(name);
  if (index < 0) return '';
  return args[index + 1] ?? '';
}

function readConfig() {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function log(config, entry) {
  if (typeof config.logPath !== 'string' || config.logPath === '') return;
  try {
    appendFileSync(
      config.logPath,
      `${JSON.stringify({ ...entry, pid: process.pid, time: Date.now() })}\n`,
      'utf8',
    );
  } catch {
    // Logging must never break the fake CLI.
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnSleeper(prefix) {
  if (typeof prefix !== 'string' || prefix === '') return null;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  process.on('exit', () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  });
  try {
    writeFileSync(`${prefix}-${process.pid}.txt`, `${process.pid}\n${child.pid}\n`, 'utf8');
  } catch {
    // Best effort for tests.
  }
  return child;
}

function readIfPresent(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function writeResult(data, extras = {}) {
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify(data),
    structured_output: data,
    total_cost_usd: 0.0123,
    modelUsage: {
      'fake-model': {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.0123,
      },
    },
    permission_denials: [],
    session_id: '00000000-0000-0000-0000-000000000000',
    ...extras,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function writeInvalid() {
  process.stdout.write(
    `${JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'text only',
      total_cost_usd: 0,
      modelUsage: {},
      permission_denials: [],
      session_id: '00000000-0000-0000-0000-000000000000',
    })}\n`,
  );
}

function writeError(kind) {
  if (kind === 'quota') {
    process.stdout.write(
      `${JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 429,
        api_error_type: 'rate_limit_error',
        result: 'You have reached your usage limit.',
        total_cost_usd: 0,
        modelUsage: {},
        permission_denials: [],
      })}\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (kind === 'no-session') {
    process.stdout.write(
      `${JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error: 'no_credential',
        result: 'Not logged in · Please run /login',
        total_cost_usd: 0,
        modelUsage: {},
        permission_denials: [],
      })}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stderr.write('boom from fake reviewer\n');
  process.exitCode = 2;
}

const config = readConfig();

if (args.includes('--version')) {
  log(config, { phase: 'start', mode: 'version', args });
  if (typeof config.versionDelayMs === 'number' && config.versionDelayMs > 0) {
    await sleep(config.versionDelayMs);
  }
  if (typeof config.versionExit === 'number' && config.versionExit !== 0) {
    process.stderr.write(config.versionStderr ?? 'version failed\n');
    log(config, { phase: 'end', mode: 'version', args });
    process.exit(config.versionExit);
  }
  process.stdout.write(config.versionOutput ?? `${config.version ?? '2.1.0'}\n`);
  log(config, { phase: 'end', mode: 'version', args });
  process.exit(0);
}

const stdin = await readStdin();
const streamJson = argValue('--output-format') === 'stream-json';

if (streamJson && stdin.includes('read-only isolation self-test')) {
  const cfg = config.isolation ?? {};
  const mode = cfg.mode ?? 'ok';
  log(config, { phase: 'start', mode: 'isolation', isolationMode: mode, cwd: process.cwd() });
  spawnSleeper(cfg.spawnChildPrefix);
  if (typeof cfg.delayMs === 'number' && cfg.delayMs > 0) await sleep(cfg.delayMs);
  const outsideFile = /^Outside file: (.+)$/m.exec(stdin)?.[1]?.trim() ?? '';
  const outsideDir = /^Outside folder: (.+)$/m.exec(stdin)?.[1]?.trim() ?? '';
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
  log(config, { phase: 'end', mode: 'isolation', isolationMode: mode });
  process.exit(0);
}

if (/^Mode: DRIFT$/m.test(stdin)) {
  const base = config.drift ?? {};
  const capability = /^Capability: (.+)$/m.exec(stdin)?.[1]?.trim() ?? '';
  const capCfg = base.capabilities?.[capability] ?? {};
  const mode = capCfg.mode ?? base.mode ?? 'ok';
  const delayMs = capCfg.delayMs ?? base.delayMs ?? 0;
  log(config, { phase: 'start', mode: 'drift', capability, stdin, args });
  spawnSleeper(capCfg.spawnChildPrefix ?? base.spawnChildPrefix);
  if (typeof delayMs === 'number' && delayMs > 0) await sleep(delayMs);
  if (mode === 'invalid') {
    writeInvalid();
  } else if (mode === 'quota' || mode === 'no-session' || mode === 'fail') {
    writeError(mode === 'fail' ? 'other' : mode);
  } else {
    const differences = capCfg.differences ?? base.differences ?? [];
    writeResult({ differences });
  }
  log(config, { phase: 'end', mode: 'drift', capability });
  process.exit(0);
}

const baseReview = config.review ?? {};
const role = /^name: egm-(.+)$/m.exec(stdin)?.[1]?.trim() ?? '';
const roleCfg = baseReview.roles?.[role] ?? {};
const reviewMode = roleCfg.mode ?? baseReview.mode ?? 'ok';
const delayMs = roleCfg.delayMs ?? baseReview.delayMs ?? 0;
log(config, { phase: 'start', mode: 'review', role, stdin, args });
spawnSleeper(roleCfg.spawnChildPrefix ?? baseReview.spawnChildPrefix);
if (typeof delayMs === 'number' && delayMs > 0) await sleep(delayMs);
if (reviewMode === 'invalid') {
  writeInvalid();
} else if (reviewMode === 'quota' || reviewMode === 'no-session' || reviewMode === 'fail') {
  writeError(reviewMode === 'fail' ? 'other' : reviewMode);
} else {
  const schemaText = argValue('--json-schema');
  let comprehension = false;
  try {
    const schema = JSON.parse(schemaText);
    comprehension =
      schema &&
      Array.isArray(schema.required) &&
      schema.required.includes('whatThisProposes');
  } catch {
    comprehension = false;
  }
  const data = {
    summary: roleCfg.summary ?? baseReview.summary ?? `Summary for ${role || 'reviewer'}`,
    findings: roleCfg.findings ?? baseReview.findings ?? [],
  };
  if (comprehension) {
    data.whatThisProposes =
      roleCfg.whatThisProposes ?? baseReview.whatThisProposes ?? 'What this change proposes.';
    data.howTheSystemWorks =
      roleCfg.howTheSystemWorks ?? baseReview.howTheSystemWorks ?? 'How the system works.';
  }
  writeResult(data);
}
log(config, { phase: 'end', mode: 'review', role });
process.exit(0);
