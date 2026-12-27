import '../../common/src/test-browser.ts';
import { TestBed } from './injector.js';
beforeAll(async () => {
  TestBed.configure = (await import('../src/runtime/platform.js')).configureServices;
});
afterEach(() => TestBed.resetTestingModule());
