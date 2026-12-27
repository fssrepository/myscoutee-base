import { APP_CACHE_KEYS, offlineCacheUserStorageKey } from '../../../common/storage-scope';
import { OfflineCacheService } from './offline-cache.service';

describe('offline user data', () => {
  const profile = { user: { name: 'Alex' } };
  let service: OfflineCacheService<{ user: { name: string } | null }>;
  beforeEach(() => {
    service = new OfflineCacheService();
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key)
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('revokes writes before clearing private caches and permits them again only after activation', async () => {
    const prefix = APP_CACHE_KEYS.runtimePrefix;
    const api = prefix + '-api-v1';
    const media = prefix + '-media-v2';
    const request = (path: string) => ({ url: 'https://app.test' + path });
    const data = {
      keys: async () => [request('/api/auth/me?full=true'), request('/api/branding')],
      delete: vi.fn().mockResolvedValue(true)
    };
    const photos = {
      keys: async () => [
        request('/media/private?key=avatar'), request('/assets/brand.svg'),
        request('/api/media/public?key=public/demo/cover.png')
      ],
      delete: vi.fn().mockResolvedValue(true)
    };
    const open = vi.fn(async (name: string) => name === api ? data : photos);
    vi.stubGlobal('caches', { keys: async () => ['app-shell', api, media, 'other-api-v1'], open });
    service.writeUser(' alex ', profile);
    service.writeUser('sam', profile);
    const pending = service.clearUser(' alex ');
    service.writeUser('alex', profile);
    expect(service.readUser('alex')).toBeNull();
    await pending;
    expect(open.mock.calls).toEqual([[api], [media]]);
    expect(data.delete.mock.calls).toEqual([[request('/api/auth/me?full=true')]]);
    expect(photos.delete.mock.calls).toEqual([[request('/media/private?key=avatar')]]);
    expect(service.readUser('sam')).toEqual(profile);
    service.activateUser(' alex ');
    service.writeUser('alex', profile);
    expect(service.readUser(' alex ')).toEqual(profile);
  });

  it('ignores missing accounts, incomplete responses and malformed stored data', async () => {
    vi.stubGlobal('caches', undefined);
    service.writeUser(' ', profile);
    service.writeUser('alex', { user: null });
    expect(service.readUser(' ')).toBeNull();
    expect(service.readUser('alex')).toBeNull();
    const key = offlineCacheUserStorageKey('alex');
    localStorage.setItem(key, '{');
    expect(service.readUser('alex')).toBeNull();
    await service.clearUser(' ');
    expect(localStorage.getItem(key)).toBe('{');
    await service.clearUser('alex');
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('keeps storage failures local when quota is exhausted or no browser storage exists', async () => {
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    service.writeUser('alex', profile);
    expect(write).toHaveBeenCalledOnce();
    expect(service.readUser('alex')).toBeNull();
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('caches', undefined);
    service.writeUser('sam', profile);
    expect(service.readUser('sam')).toBeNull();
    await service.clearUser('sam');
  });
});
