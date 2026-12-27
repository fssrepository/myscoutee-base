import { application } from '@platform/options';
import { afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { preloadAdapterMode } from './app/shared/core/base/adapter-loaders';

// Use the original build metadata when running the shared suites independently.
Object.assign(application, { packageVersion: '1.5.2', seedVersion: '1.4.0', catalogVersion: '2026.10.25.1' });

beforeAll(async () => {
  await Promise.all([preloadAdapterMode('local'), preloadAdapterMode('http')]);
});

// jsdom has no matchMedia; default desktop tests do not exercise responsive CSS.
// Tests for viewport or native permissions override this with their own fixture.
beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true
  }));
});
afterEach(() => vi.unstubAllGlobals());
