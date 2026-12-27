import { createAdapterRegistry, SHARED_ADAPTERS } from './adapter-registry';

export const {
  LOCAL_ADAPTER, HTTP_ADAPTER, ADAPTER_MODE_LOADERS, ADAPTER_LOADERS,
  cachedAdapterType, preloadAdapterMode, TRANSPORT_ADAPTERS
} = createAdapterRegistry({
  ...SHARED_ADAPTERS,
  OPERATOR_CONFIGURATION: 'OperatorConfigurationService',
  OPERATOR_UPDATE: 'OperatorUpdateService'
}, {
  local: () => import('./local-adapters').then(module => module.LOCAL_ADAPTER_TYPES),
  http: () => import('./http-adapters').then(module => module.HTTP_ADAPTER_TYPES),
  entry: () => import('./http-entry-adapters').then(module => module.HTTP_ENTRY_ADAPTER_TYPES)
});

export type AdapterMode = keyof typeof ADAPTER_MODE_LOADERS;
export type AdapterKey = keyof typeof ADAPTER_LOADERS;
export type AdapterInstance<K extends AdapterKey> = InstanceType<Awaited<ReturnType<(typeof ADAPTER_LOADERS)[K]>>>;
