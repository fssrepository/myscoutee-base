import { signal } from '@platform/runtime';
import { environment } from '../../../../../../environments/environment';
import { AppRuntimeStore, DEFAULT_LOAD_STATE, type LoadState } from './app-runtime.store';

describe('submission status', () => {
  const mode = environment.activitiesDataSource;
  afterEach(() => {
    environment.activitiesDataSource = mode;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['local', 'http'] as const)('starts offline and reports %s availability on each connection change', source => {
    vi.stubGlobal('navigator', { onLine: false });
    environment.activitiesDataSource = source;
    const runtime = new AppRuntimeStore();
    expect(runtime.connectivityState()).toBe('offline');
    expect(runtime.isDataSourceAvailable()).toBe(source === 'local');
    runtime.setOnlineState(true);
    expect(runtime.isOnline()).toBe(true);
    expect(runtime.isDataSourceAvailable()).toBe(true);
    runtime.setOnlineState(false);
    expect(runtime.isDataSourceAvailable()).toBe(source === 'local');
    runtime.setConnectivityState('online');
    expect(runtime.isOnline()).toBe(true);
    expect(runtime.isDataSourceAvailable()).toBe(true);
  });

  it('tracks independent loading contexts and retains the last successful timestamp throughout a failed retry', () => {
    vi.useFakeTimers();
    const initial = new Date('2026-10-12T10:00:00Z');
    vi.setSystemTime(initial);
    const runtime = new AppRuntimeStore();
    const profile = runtime.selectLoadingState('profile'), chat = runtime.selectLoadingState('chat');
    const submit = runtime.submissionState(profile, 'Save failed');
    expect(profile()).toEqual(DEFAULT_LOAD_STATE);
    runtime.setStatus('chat', 'loading');
    runtime.setStatus('profile', 'success');
    expect(profile().loadedAtIso).toBe(initial.toISOString());
    vi.setSystemTime(new Date('2026-10-12T12:00:00Z'));
    runtime.setStatus('profile', 'timeout', 'Timed out');
    runtime.setStatus('profile', 'error');
    expect(submit.submitErrorMessage()).toBe('Timed out');
    expect(profile().loadedAtIso).toBe(initial.toISOString());
    runtime.setStatus('profile', 'loading');
    expect(profile().error).toBeNull();
    runtime.setStatus('profile', 'success');
    expect(profile().loadedAtIso).toBe('2026-10-12T12:00:00.000Z');
    runtime.resetLoadingState('profile');
    expect(profile()).toEqual(DEFAULT_LOAD_STATE);
    expect(chat().status).toBe('loading');
  });

  it('keeps success busy and allows retry after timeout or failure', () => {
    const load = signal<LoadState>({ ...DEFAULT_LOAD_STATE });
    const state = new AppRuntimeStore().submissionState(load, 'Try again');
    expect(state.showSubmitRing()).toBe(false);
    load.set({ ...DEFAULT_LOAD_STATE, status: 'loading' });
    expect(state.isSubmitting()).toBe(true);
    expect(state.isSubmitBusy()).toBe(true);
    load.set({ ...DEFAULT_LOAD_STATE, status: 'timeout' });
    expect(state.isSubmitBusy()).toBe(false);
    expect(state.submitErrorMessage()).toBe('Try again');
    load.set({ ...DEFAULT_LOAD_STATE, status: 'error', error: 'Offline' });
    expect(state.submitErrorMessage()).toBe('Offline');
    load.set({ ...DEFAULT_LOAD_STATE, status: 'success' });
    expect(state.isSubmitting()).toBe(false);
    expect(state.isSubmitBusy()).toBe(true);
    expect(state.showSubmitRing()).toBe(true);
    expect(state.submitErrorMessage()).toBe('');
  });
});
