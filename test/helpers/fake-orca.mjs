#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const logPath = process.env.FAKE_ORCA_LOG;

function readJsonEnv(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  try {
    return JSON.parse(fs.readFileSync(trimmed, 'utf8'));
  } catch {
    return null;
  }
}

function launchCount() {
  if (!logPath) return 0;
  try {
    const text = fs.readFileSync(logPath, 'utf8');
    let count = 0;
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const entry = JSON.parse(line);
        if (Array.isArray(entry.args) && entry.args[0] === 'agent' && entry.args[1] === 'launch') {
          count += 1;
        }
      } catch {
        // Ignore a partial log line.
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function log(extra = {}) {
  if (!logPath) return;
  fs.appendFileSync(
    logPath,
    `${JSON.stringify({ args, cwd: process.cwd(), ...extra })}\n`,
    'utf8',
  );
}

function argValue(name) {
  const index = args.indexOf(name);
  if (index < 0) return '';
  return args[index + 1] ?? '';
}

if (args[0] === 'agent' && args[1] === 'installed') {
  log();
  if (process.env.FAKE_ORCA_INSTALLED_FAIL === '1') {
    process.stderr.write('installed failed\n');
    process.exit(1);
  }
  const payload = readJsonEnv('FAKE_ORCA_INSTALLED_FILE') ??
    readJsonEnv('FAKE_ORCA_INSTALLED_JSON') ?? {
      ok: true,
      result: {
        agents: [
          { id: 'claude', name: 'Claude', default: true },
          { id: 'codex', name: 'Codex', default: false },
        ],
      },
    };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

if (args[0] === 'agent' && args[1] === 'models') {
  const agent = argValue('--agent');
  log({ agent });
  if (process.env.FAKE_ORCA_MODELS_FAIL === '1') {
    process.stderr.write('models failed\n');
    process.exit(1);
  }
  const filePayload = readJsonEnv('FAKE_ORCA_MODELS_FILE');
  if (filePayload) {
    process.stdout.write(`${JSON.stringify(filePayload)}\n`);
    process.exit(0);
  }
  const dir = process.env.FAKE_ORCA_MODELS_DIR;
  if (dir) {
    const file = `${dir}/${agent}.json`;
    if (!fs.existsSync(file)) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: 'unavailable' })}\n`);
      process.exit(0);
    }
    process.stdout.write(fs.readFileSync(file, 'utf8'));
    process.exit(0);
  }
  const defaults = {
    claude: [
      {
        id: 'claude-sonnet-5-6',
        label: 'Sonnet 5.6',
        isDefault: false,
        efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
      {
        id: 'claude-opus-5-6',
        label: 'Opus 5.6',
        isDefault: true,
        efforts: [{ value: 'low' }, { value: 'high' }],
      },
    ],
    codex: [
      {
        id: 'gpt-6-luna',
        label: 'GPT-6-Luna',
        isDefault: true,
        efforts: [{ value: 'low' }, { value: 'high' }],
      },
    ],
    opencode: [
      {
        id: 'nan/deepseek-v4-pro',
        label: 'NaN / DeepSeek',
        isDefault: false,
        efforts: [],
        effortsKnown: false,
      },
    ],
  };
  const models = defaults[agent] ?? [];
  process.stdout.write(
    `${JSON.stringify({ ok: true, result: { agent, models } })}\n`,
  );
  process.exit(0);
}

if (args[0] === 'agent' && args[1] === 'launch') {
  const count = launchCount() + 1;
  log();
  if (process.env.FAKE_ORCA_LAUNCH_FAIL === '1') {
    process.stderr.write(process.env.FAKE_ORCA_LAUNCH_MESSAGE ?? 'launch failed\n');
    process.exit(1);
  }
  if (process.env.FAKE_ORCA_LAUNCH_INVALID === '1') {
    process.stdout.write(`${JSON.stringify({ ok: true, result: {} })}\n`);
    process.exit(0);
  }
  const handle = process.env.FAKE_ORCA_HANDLE ?? `terminal-${count}`;
  process.stdout.write(
    `${JSON.stringify({ ok: true, result: { outcome: { handle }, terminalId: handle } })}\n`,
  );
  process.exit(0);
}

process.stderr.write(`fake orca: unexpected arguments ${args.join(' ')}\n`);
process.exit(2);
