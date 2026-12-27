import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import app, { testReports } from './vite.config.js';

const path = name => fileURLToPath(new URL(name, import.meta.url));
export default defineConfig({
  plugins: app.plugins,
  server: { fs: { allow: [path('../common'), path('.')] } },
  resolve: {
    alias: {
      '@platform/testing': path('./test/injector.js'),
      ...app.resolve.alias,
      '@platform/runtime': path('./test/injector.js')
    },
    dedupe: [...app.resolve.dedupe, 'vitest', 'fake-indexeddb']
  },
  test: {
    ...testReports('shared'),
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./test/setup.js'],
    include: [
      './test/**/*.spec.jsx',
      '../common/src/app/shared/core/**/*.spec.ts',
      '../common/src/app/shared/ui/{context,converters}/**/*.spec.ts',
      '../common/src/app/shared/ui/components/explanation-popup/*.spec.ts'
    ]
  }
});
