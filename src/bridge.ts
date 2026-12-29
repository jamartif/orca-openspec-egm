import type { OrcaWorkerApi } from 'orca/worker';

// Small surface the services need from Orca; the worker adapts OrcaWorkerApi onto it.
export interface HostBridge {
  call(method: string, params?: unknown): Promise<unknown>;
  storageGet(key: string): Promise<unknown>;
  storageSet(key: string, value: unknown): Promise<void>;
  onStorageChange(listener: (key: string) => void): () => void;
  settingsGet(): Promise<Record<string, unknown>>;
  onSettingsChange(listener: (key: string) => void): () => void;
  log(message: string): void;
}

export function createHostBridge(orca: OrcaWorkerApi): HostBridge {
  const call = (orca.host.call as unknown as (
    method: string,
    params?: unknown,
  ) => Promise<unknown>).bind(orca.host);
  return {
    call,
    async storageGet(key) {
      return await orca.storage.get(key);
    },
    async storageSet(key, value) {
      await orca.storage.set(key, value as never);
    },
    onStorageChange(listener) {
      const subscription = orca.storage.onDidChange((change) => listener(change.key));
      return () => subscription.dispose();
    },
    async settingsGet() {
      const settings = await orca.settings.get();
      return settings as Record<string, unknown>;
    },
    onSettingsChange(listener) {
      const subscription = orca.settings.onDidChange((change) => listener(change.key));
      return () => subscription.dispose();
    },
    log(message) {
      orca.log(message);
    },
  };
}
