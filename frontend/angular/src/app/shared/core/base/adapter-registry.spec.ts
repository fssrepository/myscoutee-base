import { TestBed } from '@angular/core/testing';
import { createAdapterRegistry } from './adapter-registry';

class LocalExample {}
class HttpExample {}

describe('adapter registry', () => {
  function registry() {
    const local = vi.fn(async () => ({ LocalExample }));
    const http = vi.fn(async () => ({ HttpExample }));
    const entry = vi.fn(async () => ({ HttpExample }));
    const adapters = createAdapterRegistry({ EXAMPLE: 'Example' }, { local, http, entry });
    return { ...adapters, local, http, entry };
  }

  it('shares the public entry import and reuses its constructor without loading the workspace', async () => {
    const adapters = registry();
    await Promise.all([adapters.preloadAdapterMode('http', 'entry'), adapters.preloadAdapterMode('http', 'entry')]);
    expect(adapters.entry).toHaveBeenCalledOnce();
    expect(await adapters.ADAPTER_LOADERS.HttpExample()).toBe(HttpExample);
    expect(adapters.http).not.toHaveBeenCalled();
    expect(adapters.local).not.toHaveBeenCalled();
    expect(registry().cachedAdapterType('HttpExample')).toBeUndefined();
  });

  it('retries both the shared import and instance lookup after a chunk failure', async () => {
    const adapters = registry();
    adapters.local.mockRejectedValueOnce(new Error('offline'));
    TestBed.configureTestingModule({ providers: [LocalExample] });
    const service = TestBed.inject(adapters.TRANSPORT_ADAPTERS);
    const first = service.get('LocalExample');
    expect(service.get('LocalExample')).toBe(first);
    await expect(first).rejects.toThrow('offline');
    expect(adapters.cachedAdapterType('LocalExample')).toBeUndefined();
    expect(await service.get('LocalExample')).toBe(TestBed.inject(LocalExample));
    expect(adapters.local).toHaveBeenCalledTimes(2);
  });
});
