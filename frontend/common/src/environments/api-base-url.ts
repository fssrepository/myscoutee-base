const DEFAULT_API_BASE_URL = '/api';

// Transport URLs and the startup readiness probe preserve an explicit empty
// prefix. Only the API request classifier also treats whitespace as missing.
export function configuredApiBaseUrl(url: string | null | undefined): string {
  return url ?? DEFAULT_API_BASE_URL;
}

export function apiRequestBaseUrl(url: string | null | undefined): string {
  return configuredApiBaseUrl(url).trim() || DEFAULT_API_BASE_URL;
}
