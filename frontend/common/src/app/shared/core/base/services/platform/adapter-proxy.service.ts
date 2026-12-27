import { Injector, inject, type Type } from '@platform/runtime';

export type AdapterTypes = Record<string, Type<object>>;
export type AdapterLoaders<T extends AdapterTypes> = { [K in keyof T]: () => Promise<T[K]> };

export class AdapterProxyService<T extends AdapterTypes> {
  constructor(
    private readonly loaders: AdapterLoaders<T>,
    private readonly cachedType: <K extends keyof T>(key: K) => T[K] | undefined
  ) {}

  private readonly injector = inject(Injector);
  private readonly instances = new Map<keyof T, Promise<unknown>>();
  private readonly resolvedInstances = new Map<keyof T, unknown>();
  private readonly references = new Map<keyof T, unknown>();

  reference<K extends keyof T>(key: K): InstanceType<T[K]> {
    let reference = this.references.get(key);
    if (!reference) {
      // A route may hold both references. Resolve only the side it actually
      // uses, after bootstrap has loaded its constructor table. This preserves
      // synchronous cache reads without constructing the unused counterpart.
      reference = new Proxy({}, {
        get: (_target, property) => {
          const instance = this.getLoaded(key);
          const value = Reflect.get(instance, property, instance);
          return typeof value === 'function' ? value.bind(instance) : value;
        }
      });
      this.references.set(key, reference);
    }
    return reference as InstanceType<T[K]>;
  }

  getLoaded<K extends keyof T>(key: K): InstanceType<T[K]> {
    if (!this.resolvedInstances.has(key)) {
      const serviceType = this.cachedType(key);
      if (!serviceType) throw new Error(`Adapter side was not loaded before use: ${String(key)}`);
      this.resolvedInstances.set(key, this.injector.get(serviceType));
    }
    return this.resolvedInstances.get(key) as InstanceType<T[K]>;
  }

  get<K extends keyof T>(key: K): Promise<InstanceType<T[K]>> {
    let pending = this.instances.get(key);
    if (!pending) {
      const load: () => Promise<Type<object>> = this.loaders[key];
      // Cache the promise before starting the loader so concurrent callers share
      // both the import and the existing Angular singleton.
      pending = Promise.resolve()
        .then(load)
        .then(serviceType => {
          const instance = this.injector.get(serviceType);
          this.resolvedInstances.set(key, instance);
          return instance;
        });
      this.instances.set(key, pending);
      // A retry can only start after this entry has been removed. No other
      // path replaces an in-flight lookup for the same key.
      void pending.catch(() => this.instances.delete(key));
    }
    return pending as Promise<InstanceType<T[K]>>;
  }
}
