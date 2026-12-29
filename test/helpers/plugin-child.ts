import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import activate from '../../src/worker.ts';

interface ChildConfig {
  storageFile: string;
  settings: Record<string, string>;
  workspaceId: string;
  workspacePath: string;
  readyFile: string;
  request: { name: string; input: Record<string, unknown> };
}

function readStorage(file: string): Record<string, unknown> {
  try {
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeStorage(file: string, value: Record<string, unknown>): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function main(): Promise<void> {
  const configPath = process.argv[2];
  if (!configPath) throw new Error('missing config path');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as ChildConfig;
  const storageListeners = new Map<string, Array<(change: { key: string }) => void>>();
  const settingsListeners: Array<(change: { key: string }) => void> = [];
  const handlers = new Map<
    string,
    (input: unknown, context: unknown) => unknown | Promise<unknown>
  >();
  const notifications: Array<Record<string, unknown>> = [];
  const orca = {
    api: 1,
    grantedCapabilities: [],
    commands: {
      register() {
        return { dispose() {} };
      },
    },
    events: {
      on() {
        return { dispose() {} };
      },
    },
    hooks: {
      on() {
        return { dispose() {} };
      },
    },
    secrets: {
      async get() {
        return null;
      },
      async set() {},
      onDidChange() {
        return { dispose() {} };
      },
    },
    storage: {
      async get(key: string) {
        return readStorage(config.storageFile)[key] ?? null;
      },
      async set(key: string, value: unknown) {
        const next = readStorage(config.storageFile);
        next[key] = value;
        writeStorage(config.storageFile, next);
        for (const listener of storageListeners.get(key) ?? []) {
          listener({ key });
        }
      },
      onDidChange(listener: (change: { key: string }) => void) {
        const key = '__all__';
        const list = storageListeners.get(key) ?? [];
        list.push(listener);
        storageListeners.set(key, list);
        return {
          dispose() {
            const entries = storageListeners.get(key) ?? [];
            storageListeners.set(
              key,
              entries.filter((entry) => entry !== listener),
            );
          },
        };
      },
    },
    settings: {
      async get() {
        return config.settings;
      },
      onDidChange(listener: (change: { key: string }) => void) {
        settingsListeners.push(listener);
        return {
          dispose() {
            const index = settingsListeners.indexOf(listener);
            if (index >= 0) settingsListeners.splice(index, 1);
          },
        };
      },
    },
    panels: {
      handle(name: string, handler: (input: unknown, context: unknown) => unknown) {
        handlers.set(name, handler);
        return {
          dispose() {
            handlers.delete(name);
          },
        };
      },
      post(event: string, payload?: unknown) {
        notifications.push({ event, payload });
      },
    },
    host: {
      async call(method: string, params?: Record<string, unknown>) {
        if (method === 'workspace.readContext') {
          return {
            workspaceId: config.workspaceId,
            branch: 'main',
            displayName: 'repo',
            terminals: [],
          };
        }
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: config.workspaceId,
                kind: 'worktree',
                name: 'repo',
                project: 'repo',
                projectId: 'project-1',
                path: config.workspacePath,
                branch: 'main',
                hostId: 'local',
              },
            ],
            truncated: false,
          };
        }
        if (method === 'agents.list') return { agents: [] };
        if (method === 'statusBar.update') return { ok: true };
        if (method === 'notifications.show') {
          notifications.push({ event: 'notifications.show', params });
          return { delivered: true };
        }
        if (method === 'terminal.create') return { terminalId: 'terminal-child' };
        if (method === 'editor.open') return { opened: true };
        if (method === 'terminal.focus') return { focused: true };
        if (method === 'terminal.sendText') return { accepted: true };
        void params;
        throw new Error(`unexpected host call ${method}`);
      },
    },
    log(message: string) {
      try {
        writeFileSync(
          `${config.storageFile}.log`,
          `${JSON.stringify({ time: Date.now(), message })}\n`,
          { flag: 'a', encoding: 'utf8' },
        );
      } catch {
        // Ignore logging failures in the child.
      }
    },
  };

  await activate(orca as never);
  const handler = handlers.get(config.request.name);
  if (!handler) throw new Error(`missing handler ${config.request.name}`);
  const response = await handler(config.request.input, {
    panel: { id: 'panel-child', surface: 'panel', contributionId: 'openspec-egm' },
    signal: new AbortController().signal,
  });
  writeFileSync(
    config.readyFile,
    `${JSON.stringify({ pid: process.pid, response, notifications })}\n`,
    'utf8',
  );
  setInterval(() => {}, 1000);
}

main().catch((error) => {
  process.stderr.write(`plugin child failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
