import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProcessService, bootstrapProcessStep, bootstrapStepLookup } from './bootstrap.service';

describe('Demo and session startup progress', () => {
  const service = new BootstrapProcessService();

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('distinguishes workspace preparation from opening a selected session', () => {
    expect(bootstrapProcessStep('selector')).toMatchObject({ percent: 0, label: 'demo.selector.loading.title' });
    expect(bootstrapProcessStep('session')).toMatchObject({ percent: 0, label: 'demo.session.preparing' });
    expect(bootstrapProcessStep('indexedDb')).toMatchObject({ percent: 98, label: 'demo.seed.database.syncing' });
    expect(bootstrapProcessStep('sessionIndexedDb')).toMatchObject({ percent: 84, label: 'demo.seed.database.syncing' });
    expect(bootstrapProcessStep('ready')).toMatchObject({ percent: 100, label: 'demo.data.ready' });
    expect(bootstrapProcessStep('sessionReady')).toMatchObject({ percent: 100, label: 'demo.session.ready.title' });
  });

  it('uses the initial step for a stage omitted from a deployment-specific progress plan', () => {
    const initial = { stage: 'prepare', percent: 0, label: 'Starting' };
    const resume = { stage: 'resume', percent: 80, label: 'Resuming' };
    const lookup = bootstrapStepLookup([initial], [resume]);
    expect(lookup('resume')).toEqual(resume);
    expect(lookup('optionalImport')).toEqual(initial);
  });

  it('bounds displayed progress, retains the stage, and fills in blank labels without changing the source', () => {
    const step = { stage: 'prepare', percent: -9, label: '  ' };
    expect(service.normalize(step)).toEqual({ stage: 'prepare', percent: 0, label: 'demo.seed.preparing' });
    expect(service.normalize({ ...step, percent: 102 }, 'Importing')).toEqual({
      stage: 'prepare', percent: 100, label: 'Importing'
    });
    expect(service.normalize({ ...step, percent: 41.5, label: '  Sync  ' })).toEqual({
      stage: 'prepare', percent: 42, label: 'Sync'
    });
    expect(step).toEqual({ stage: 'prepare', percent: -9, label: '  ' });
  });

  function captureFrames() {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    return frames;
  }

  it('publishes progress before the first paint and returns the loaded data only after the next paint', async () => {
    const frames = captureFrames();
    const progress = vi.fn(), complete = vi.fn();
    let provideUsers!: (value: string[]) => void;
    const users = new Promise<string[]>(resolve => { provideUsers = resolve; });
    const work = vi.fn(() => users);
    const result = service.runStep({ stage: 'users', percent: 34.1, label: '  Loading users  ' }, progress, work);
    void result.then(complete);
    expect(progress).toHaveBeenCalledExactlyOnceWith({ stage: 'users', percent: 34, label: 'Loading users' });
    expect(work).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    frames.shift()!(0);
    await Promise.resolve();
    expect(work).toHaveBeenCalledOnce();
    expect(frames).toHaveLength(0);
    provideUsers(['alice', 'bob']);
    await Promise.resolve();
    expect(frames).toHaveLength(1);
    expect(complete).not.toHaveBeenCalled();
    frames.shift()!(16);
    expect(await result).toEqual(['alice', 'bob']);
    expect(complete).toHaveBeenCalledOnce();
  });

  it('still yields around a label-only stage even without a progress subscriber', async () => {
    const frames = captureFrames();
    const done = service.runStep(bootstrapProcessStep('ready'), undefined);
    frames.shift()!(0);
    await Promise.resolve();
    expect(frames).toHaveLength(1);
    frames.shift()!(16);
    await expect(done).resolves.toBeUndefined();
  });

  it('propagates a failed write to the startup owner without reporting the ready step', async () => {
    const frames = captureFrames(), progress = vi.fn();
    const failure = new Error('Storage unavailable');
    const done = service.runStep(bootstrapProcessStep('sessionIndexedDb'), progress, async () => { throw failure; });
    frames.shift()!(0);
    await expect(done).rejects.toBe(failure);
    expect(frames).toHaveLength(0);
    expect(progress).toHaveBeenCalledExactlyOnceWith(bootstrapProcessStep('sessionIndexedDb'));
  });

  it.each(['server', 'browser without animation frames'])('yields asynchronously via a timer on a %s', async mode => {
    vi.useFakeTimers();
    if (mode === 'server') vi.stubGlobal('window', undefined);
    else vi.stubGlobal('requestAnimationFrame', undefined);
    const resumed = vi.fn();
    const waiting = service.waitForUiYield().then(resumed);
    vi.unstubAllGlobals();
    await Promise.resolve();
    expect(resumed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    await waiting;
    expect(resumed).toHaveBeenCalledOnce();
  });
});
