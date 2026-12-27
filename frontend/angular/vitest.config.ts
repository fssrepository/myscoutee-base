import { defineConfig } from 'vitest/config';

// Firebase mocks and page-bootstrap module state must not leak across spec files.
export default defineConfig({
  // Resolve the test bed from this workspace even when a shared spec runs on its own.
  resolve: { dedupe: ['firebase', '@wireapp/core-crypto', 'fake-indexeddb', '@angular/core', '@fssrepository/myscoutee-components', 'rxjs'] },
  test: { isolate: true, maxWorkers: 4, coverage: { reportOnFailure: true, allowExternal: true } }
});
