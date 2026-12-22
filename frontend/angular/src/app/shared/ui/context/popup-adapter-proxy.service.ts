import { scheduleAfterPaint } from '@fssrepository/myscoutee-components';

type PopupLoaders = Record<string, () => Promise<unknown>>;

export class PopupAdapterProxyService<T extends PopupLoaders> {
  constructor(private readonly loaders: T, private readonly prepareTransport?: (key: keyof T) => Promise<void> | undefined) {}

  private readonly modules = new Map<keyof T, Promise<unknown>>();

  load<K extends keyof T>(key: K): Promise<Awaited<ReturnType<T[K]>>> {
    let pending = this.modules.get(key);
    if (!pending) {
      const load: () => Promise<unknown> = this.loaders[key];
      const module = Promise.resolve().then(load);
      const transport = this.prepareTransport?.(key);
      pending = transport ? Promise.all([module, transport]).then(([loaded]) => loaded) : module;
      this.modules.set(key, pending);
      const attempt = pending;
      void pending.catch(() => {
        if (this.modules.get(key) === attempt) this.modules.delete(key);
      });
    }
    return pending as Promise<Awaited<ReturnType<T[K]>>>;
  }

  prepare(keys: readonly (keyof T)[], signal?: AbortSignal): void {
    const missing = keys.filter(key => !this.modules.has(key));
    if (!missing.length || signal?.aborted) return;
    // The popup/list paints and starts its data request first. Preparation uses
    // the same promises as an explicit opening, without mounting components.
    const cancel = scheduleAfterPaint(() => {
      signal?.removeEventListener('abort', cancelPreparation);
      if (signal?.aborted) return;
      for (const key of missing) void this.load(key).catch(() => undefined);
    });
    const cancelPreparation = () => { cancel(); };
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancelPreparation, { once: true });
  }
}
