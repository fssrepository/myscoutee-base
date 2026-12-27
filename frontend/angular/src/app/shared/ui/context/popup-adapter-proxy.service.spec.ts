import { afterEach, describe, expect, it, vi } from 'vitest';
import { PopupAdapterProxyService } from './popup-adapter-proxy.service';

describe('Popup adapter loading', () => {
  afterEach(() => vi.useRealTimers());

  it('shares an in-flight module between callers but waits for its transport before resolving', async () => {
    const module = { name: 'chat' };
    const load = vi.fn(async () => module);
    let resolve!: () => void;
    const transport = vi.fn(() => new Promise<void>(done => { resolve = done; }));
    const proxy = new PopupAdapterProxyService({ chat: load }, transport);
    const first = proxy.load('chat');
    const opened = vi.fn();
    void first.then(opened);
    expect(proxy.load('chat')).toBe(first);
    await Promise.resolve();
    expect(load).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledExactlyOnceWith('chat');
    expect(opened).not.toHaveBeenCalled();
    resolve();
    expect(await first).toBe(module);
    expect(await proxy.load('chat')).toBe(module);
    expect(load).toHaveBeenCalledOnce();
  });

  it.each(['transport', 'module'])('allows retry after a failed %s, keeping other adapters cached', async failed => {
    const load = vi.fn().mockResolvedValue('new');
    const transport = vi.fn().mockResolvedValue(undefined);
    const proxy = new PopupAdapterProxyService({ entry: load, profile: async () => 'saved' }, transport);
    const cached = proxy.load('profile');
    await cached;
    (failed === 'module' ? load : transport).mockRejectedValueOnce(new Error('offline'));
    await expect(proxy.load('entry')).rejects.toThrow('offline');
    expect(await proxy.load('entry')).toBe('new');
    expect(proxy.load('profile')).toBe(cached);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('preserves the successful adapter when a nested transport request for it fails', async () => {
    const load = vi.fn().mockResolvedValueOnce('current').mockRejectedValueOnce(new Error('offline'));
    const transport = vi.fn().mockResolvedValue(undefined);
    const proxy = new PopupAdapterProxyService({ entry: load }, transport);
    let nested!: Promise<unknown>;
    transport.mockImplementationOnce(() => {
      nested = proxy.load('entry');
      return Promise.resolve();
    });
    const current = proxy.load('entry');
    await expect(nested).rejects.toThrow('offline');
    await expect(current).resolves.toBe('current');
    expect(proxy.load('entry')).toBe(current);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('cancels the reserved frame if preparation is aborted during scheduling', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const load = vi.fn(async () => 'editor');
    const proxy = new PopupAdapterProxyService({ profile: load });
    const schedule = globalThis.requestAnimationFrame.bind(globalThis);
    const frame = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementationOnce(callback => {
      const id = schedule(callback);
      controller.abort();
      return id;
    });
    try {
      proxy.prepare(['profile'], controller.signal);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      frame.mockRestore();
    }
    await vi.runAllTimersAsync();
    expect(load).not.toHaveBeenCalled();
    await expect(proxy.load('profile')).resolves.toBe('editor');
  });

  it('defers warming a missing adapter until paint and deduplicates a simultaneous explicit opening', async () => {
    vi.useFakeTimers();
    const entry = vi.fn(async () => 'auth');
    const profile = vi.fn(async () => 'editor');
    const proxy = new PopupAdapterProxyService({ entry, profile });
    const abort = new AbortController();
    proxy.prepare(['entry', 'profile'], abort.signal);
    await Promise.resolve();
    expect(entry).not.toHaveBeenCalled();
    expect(profile).not.toHaveBeenCalled();
    expect(await proxy.load('entry')).toBe('auth');
    await vi.runAllTimersAsync();
    expect(entry).toHaveBeenCalledOnce();
    expect(profile).toHaveBeenCalledOnce();
    proxy.prepare(['profile']);
    expect(vi.getTimerCount()).toBe(0);
    expect(await proxy.load('profile')).toBe('editor');
    expect(profile).toHaveBeenCalledOnce();
  });

  it('cancels work on either side of scheduling and does not poison subsequent manual requests', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => 'document');
    const proxy = new PopupAdapterProxyService({ privacy: load });
    const controller = new AbortController();
    proxy.prepare(['privacy'], controller.signal);
    controller.abort();
    proxy.prepare(['privacy'], controller.signal);
    await vi.runAllTimersAsync();
    expect(load).not.toHaveBeenCalled();
    expect(await proxy.load('privacy')).toBe('document');
  });

  it('recovers when a speculative chunk load fails before the user opens a popup', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValueOnce(new Error('stale chunk')).mockResolvedValueOnce('application setup');
    const proxy = new PopupAdapterProxyService({ setup: load });
    proxy.prepare(['setup']);
    await vi.runAllTimersAsync();
    expect(await proxy.load('setup')).toBe('application setup');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('still skips a cancelled preload when another listener stops abort propagation', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const load = vi.fn(async () => 'settings');
    const proxy = new PopupAdapterProxyService({ settings: load });
    proxy.prepare(['settings'], controller.signal);
    await vi.advanceTimersToNextFrame();
    controller.abort();
    await vi.runAllTimersAsync();
    expect(load).not.toHaveBeenCalled();
    await expect(proxy.load('settings')).resolves.toBe('settings');
  });
});
