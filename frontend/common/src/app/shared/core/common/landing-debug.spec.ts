import { ErrorHandler } from '@platform/runtime';
import { TestBed } from '@platform/testing';
import { finishLandingDebug, LandingDebugErrorHandler, markLandingDebug } from './landing-debug';

describe('Landing diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['enabled', 'unavailable', 'throwing'])('preserves normal error reporting with the %s recorder', state => {
    const record = () => {
      if (state === 'throwing') throw new Error('debug unavailable');
    };
    const recorder = { mark: vi.fn(record), finish: vi.fn(record), error: vi.fn(record) };
    vi.stubGlobal('__myscouteeLandingDebug', state === 'unavailable' ? undefined : recorder);
    const report = vi.spyOn(ErrorHandler.prototype, 'handleError').mockImplementation(() => undefined);
    const error = new Error('startup failed');
    markLandingDebug('startup');
    TestBed.runInInjectionContext(() => new LandingDebugErrorHandler()).handleError(error);
    finishLandingDebug();
    expect(report).toHaveBeenCalledExactlyOnceWith(error);
    if (state !== 'unavailable') {
      expect(recorder.mark).toHaveBeenCalledExactlyOnceWith('startup');
      expect(recorder.error).toHaveBeenCalledExactlyOnceWith(error);
      expect(recorder.finish).toHaveBeenCalledOnce();
    }
  });
});
