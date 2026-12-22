import { signal } from '@angular/core';
import { AppRuntimeStore, DEFAULT_LOAD_STATE, type LoadState } from './app-runtime.store';

describe('submission status', () => {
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
