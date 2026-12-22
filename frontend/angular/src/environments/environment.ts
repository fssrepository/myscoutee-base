export let environment = {
  production: false,
  activitiesDataSource: 'local' as 'local' | 'http',
  bootstrapOffsetInDays: 0,
  apiBaseUrl: '/api',
  serviceWorkerEnabled: false,
  firebaseLoginEnabled: false,
  firebaseMessagingEnabled: true,
};

export function useEnvironment(mode: typeof environment): void {
  environment = mode;
}
