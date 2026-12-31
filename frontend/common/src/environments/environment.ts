let active = {
  production: false,
  activitiesDataSource: 'local' as 'local' | 'http',
  bootstrapOffsetInDays: 0,
  apiBaseUrl: '/api',
  serviceWorkerEnabled: false,
  firebaseLoginEnabled: false,
  firebaseMessagingEnabled: true,
};

// Both hosts can change transport after startup. Keep reads and writes on
// the supplied configuration, even for modules loaded before startup.
export const environment = {
  get production() { return active.production; },
  set production(value) { active.production = value; },
  get activitiesDataSource() { return active.activitiesDataSource; },
  set activitiesDataSource(value) { active.activitiesDataSource = value; },
  get bootstrapOffsetInDays() { return active.bootstrapOffsetInDays; },
  set bootstrapOffsetInDays(value) { active.bootstrapOffsetInDays = value; },
  get apiBaseUrl() { return active.apiBaseUrl; },
  set apiBaseUrl(value) { active.apiBaseUrl = value; },
  get serviceWorkerEnabled() { return active.serviceWorkerEnabled; },
  set serviceWorkerEnabled(value) { active.serviceWorkerEnabled = value; },
  get firebaseLoginEnabled() { return active.firebaseLoginEnabled; },
  set firebaseLoginEnabled(value) { active.firebaseLoginEnabled = value; },
  get firebaseMessagingEnabled() { return active.firebaseMessagingEnabled; },
  set firebaseMessagingEnabled(value) { active.firebaseMessagingEnabled = value; },
};

export function useEnvironment(mode: typeof active): void {
  if (mode !== environment) active = mode;
}
