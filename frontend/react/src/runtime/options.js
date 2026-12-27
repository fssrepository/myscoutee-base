import { useEnvironment } from '../../../common/src/environments/environment';

// Configuration must be committed before the first import of storage-scope,
// local table schemas or the session interceptors, as in the Angular host.
export const application = {
  storagePrefix: 'myscoutee', packageVersion: '0.0.0', seedVersion: '0.0.0', catalogVersion: '0.0.0'
};
export function configure(environment, options) {
  if (!['local', 'http'].includes(environment.activitiesDataSource)) throw new Error('Invalid data source');
  if (!options.storagePrefix) throw new Error('Missing storagePrefix');
  useEnvironment(environment);
  Object.assign(application, {
    preloadDemo: () => Promise.all([
      import('@shared/core/local/seed/services/platform/demo-bootstrap.service'),
      import('@shared/core/base/adapter-loaders').then(module => module.preloadAdapterMode('local'))
    ]),
    ...options
  });
}
