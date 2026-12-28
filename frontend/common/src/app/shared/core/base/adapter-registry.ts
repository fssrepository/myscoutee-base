import { InjectionToken, type Type } from '@platform/runtime';
import { AdapterProxyService, type AdapterLoaders, type AdapterTypes } from './services/platform/adapter-proxy.service';

export const SHARED_ADAPTERS = {
  DEVICE_REGISTRATIONS: 'DeviceRegistrationsService',
  USERS: 'UsersService',
  CHATS: 'ChatsService',
  CONTACTS: 'ContactsService',
  OPERATOR_EMAIL: 'OperatorEmailService',
  HELP_CENTER: 'HelpCenterService',
  INTEGRATION: 'IntegrationService',
  MEDIA: 'MediaService',
  NOTIFICATIONS: 'NotificationsService',
  DEPLOYMENT_CONFIGURATION: 'DeploymentConfigurationService'
} as const;

export type SharedAdapterKey = `${'Local' | 'Http'}${typeof SHARED_ADAPTERS[keyof typeof SHARED_ADAPTERS]}`;

type Names = Readonly<Record<string, string>>;
type Prefixed<S extends Names, P extends string> = { readonly [K in keyof S]: `${P}${S[K]}` };
type Constructors<S extends Names, P extends string> = Record<`${P}${S[keyof S]}`, Type<object>>;

function adapterNames<S extends Names, P extends 'Local' | 'Http'>(names: S, prefix: P): Prefixed<S, P> {
  return Object.fromEntries(Object.entries(names).map(([key, suffix]) => [key, prefix + suffix])) as Prefixed<S, P>;
}

export function createAdapterRegistry<
  const S extends Names,
  Local extends AdapterTypes & Constructors<S, 'Local'>,
  Http extends AdapterTypes & Constructors<S, 'Http'>
>(
  names: S,
  imports: { local: () => Promise<Local>; http: () => Promise<Http>; entry: () => Promise<Partial<Http>> }
) {
  type Types = Local & Http;
  const LOCAL_ADAPTER = adapterNames(names, 'Local');
  const HTTP_ADAPTER = adapterNames(names, 'Http');
  const constructors = new Map<string, Type<object>>();

  // Each transport phase shares its own in-flight load. A failed import can be retried.
  function phase<T extends Partial<AdapterTypes>>(load: () => Promise<T>) {
    let pending: Promise<T> | undefined;
    return () => pending ??= load().then(types => {
      for (const [key, type] of Object.entries(types)) {
        if (type) constructors.set(key, type);
      }
      return types;
    }).catch(error => {
      pending = undefined;
      throw error;
    });
  }

  const loadEntry = phase(imports.entry);
  const loadLocal = phase(imports.local);
  const loadHttp = phase(imports.http);
  const ADAPTER_MODE_LOADERS = { local: loadLocal, http: loadHttp };

  async function preloadAdapterMode(mode: 'local' | 'http', scope: 'entry' | 'workspace' = 'workspace'): Promise<void> {
    if (mode === 'http' && scope === 'entry') await loadEntry();
    else await ADAPTER_MODE_LOADERS[mode]();
  }

  function cachedAdapterType<K extends keyof Types>(key: K): Types[K] | undefined {
    return constructors.get(String(key)) as Types[K] | undefined;
  }

  const ADAPTER_LOADERS = Object.fromEntries([
    ...Object.values(LOCAL_ADAPTER).map(key => [key, () => loadLocal().then(types => types[key])]),
    ...Object.values(HTTP_ADAPTER).map(key => [key, async () =>
      constructors.get(key) ?? (await loadHttp())[key]])
  ]) as AdapterLoaders<Types>;

  const TRANSPORT_ADAPTERS = new InjectionToken<AdapterProxyService<Types>>('Transport adapters', {
    providedIn: 'root', factory: () => new AdapterProxyService<Types>(ADAPTER_LOADERS, cachedAdapterType)
  });

  return { LOCAL_ADAPTER, HTTP_ADAPTER, ADAPTER_MODE_LOADERS, preloadAdapterMode,
    cachedAdapterType, ADAPTER_LOADERS, TRANSPORT_ADAPTERS };
}
