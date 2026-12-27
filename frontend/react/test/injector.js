import { DOCUMENT, Injector, DestroyRef } from '../src/runtime/services.js';
export * from '../src/runtime/services.js';

function configure(scope, providers) {
  scope.values.set(DOCUMENT, document);
  for (const provider of providers.flat(Infinity)) {
    if (typeof provider === 'function') continue;
    if ('useValue' in provider) scope.values.set(provider.provide, provider.useValue);
    else if (provider.useFactory) { scope.values.delete(provider.provide); scope.factories.set(provider.provide, provider.useFactory); }
    else throw new Error('Unsupported provider: ' + provider.provide?.name);
  }
  return scope;
}
export function createEnvironmentInjector(providers) {
  return configure(new Injector(), providers);
}
Injector.create = ({ providers }) => createEnvironmentInjector(providers);
export const runInInjectionContext = (scope, fn) => scope.run(fn);
let scope;
function current() {
  if (!scope) {
    scope = createEnvironmentInjector([]);
    TestBed.configure(scope);
  }
  return scope;
}

export const TestBed = {
  configureTestingModule: ({ providers = [] }) => configure(current(), providers),
  tick: () => current().get(DestroyRef).flush(),
  inject: token => current().get(token),
  runInInjectionContext: fn => current().run(fn),
  resetTestingModule() {
    scope?.destroy();
    scope = undefined;
  }
};

export const currentDialog = store => store.read();
