import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of, throwError } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { HttpMediaService } from '../../../http/services/media/media.service';
import { LocalMediaRepository } from '../../../local/source/repositories/media/media.repository';
import { LocalMediaService } from '../../../local/source/services/media/media.service';
import { ROUTE_ADAPTERS } from '../../application-services';
import { SessionService } from '../accounts/session.service';
import { RouteDelayService } from '../platform/route-delay.service';
import { MediaService } from './media.service';

describe('MediaService image storage', () => {
  const post = vi.fn();
  const saveImage = vi.fn();
  const waitForRouteDelay = vi.fn();
  const withRequestTimeout = vi.fn((_route: string, operation: Promise<unknown>) => operation);
  const remoteImage = 'https://images.example.test/photo.png';
  const base = (environment.apiBaseUrl ?? '/api').replace(/\/+$/, '');
  const failed = { uploaded: false, imageUrl: null };
  let initialMode: 'http' | 'local';
  let media: MediaService;
  let file: File;

  beforeEach(() => {
    initialMode = environment.activitiesDataSource;
    environment.activitiesDataSource = 'http';
    file = new File(['abc'], 'photo.png', { type: 'image/png' });
    post.mockReset();
    saveImage.mockReset().mockResolvedValue(undefined);
    waitForRouteDelay.mockReset().mockResolvedValue(undefined);
    withRequestTimeout.mockClear();
    const adapters = new Map<string, HttpMediaService | LocalMediaService>();
    TestBed.configureTestingModule({ providers: [
      MediaService, HttpMediaService, LocalMediaService,
      { provide: SessionService, useValue: {} },
      { provide: HttpClient, useValue: { post } },
      { provide: RouteDelayService, useValue: { withRequestTimeout, waitForRouteDelay } },
      { provide: LocalMediaRepository, useValue: { saveImage } },
      { provide: ROUTE_ADAPTERS, useValue: { reference: (name: string) => adapters.get(name) } }
    ] });
    adapters.set('LocalMediaService', TestBed.inject(LocalMediaService));
    adapters.set('HttpMediaService', TestBed.inject(HttpMediaService));
    media = TestBed.inject(MediaService);
  });

  afterEach(() => {
    environment.activitiesDataSource = initialMode;
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
  });

  it('sends multipart data, prefers nested variants, and resolves media paths and object keys differently', async () => {
    post.mockReturnValue(of({
      imageUrl: ' /media/photo.png ', url: 'old-file',
      smallUrl: 'ignored.png', mediumUrl: 'media/mid.png', largeUrl: '/api/media/large.png',
      imageSet: { originalUrl: remoteImage, smallUrl: ' avatar/é+1.png ' }
    }));
    const result = await media.uploadImage(' owner ', ' card ', file);
    expect(post).toHaveBeenCalledWith(expect.stringMatching(/\/media\/images$/), expect.any(FormData));
    const form: FormData = post.mock.calls[0][1];
    expect(form.get('ownerId')).toBe('owner');
    expect(form.get('entityId')).toBe('card');
    expect(form.get('image')).toMatchObject({ name: file.name, size: file.size, type: file.type });
    expect(withRequestTimeout).toHaveBeenCalledWith('/media/images', expect.anything(), 'Media image upload request timeout.');
    expect(result).toEqual({ uploaded: true, imageUrl: base + '/media/photo.png', imageSet: {
      originalUrl: remoteImage, smallUrl: base + '/media/public?key=avatar%2F%C3%A9%2B1.png',
      mediumUrl: base + '/media/mid.png', largeUrl: '/api/media/large.png'
    } });
    expect(saveImage).not.toHaveBeenCalled();
  });

  it('imports by JSON and falls back to the returned legacy URL for absent variants', async () => {
    post.mockReturnValue(of({ uploaded: true, imageUrl: ' ', url: ' indexeddb:stored ' }));
    const result = await media.importImage(' user ', ' card ', ' ' + remoteImage + ' ');
    expect(post).toHaveBeenCalledWith(expect.stringMatching(/\/media\/images\/import$/),
      { ownerId: 'user', entityId: 'card', imageUrl: remoteImage });
    expect(withRequestTimeout).toHaveBeenCalledWith('/media/images/import', expect.anything(), 'Media image import request timeout.');
    expect(result).toEqual({ uploaded: true, imageUrl: 'indexeddb:stored', imageSet: {
      originalUrl: 'indexeddb:stored', smallUrl: 'indexeddb:stored', mediumUrl: 'indexeddb:stored', largeUrl: 'indexeddb:stored'
    } });
  });

  it('requires explicit import success, preserves variant URLs and respects an upload refusal', async () => {
    post.mockReturnValueOnce(of({ imageUrl: remoteImage, imageSet: {
      smallUrl: 'data:image/png;base64,YQ==', mediumUrl: 'blob:middle', largeUrl: 'http://example.test/large'
    } })).mockReturnValueOnce(of({ url: 'blob:stored' })).mockReturnValueOnce(of({ uploaded: false, imageUrl: remoteImage }));
    expect(await media.importImage('user', 'card', remoteImage)).toEqual({ uploaded: false, imageUrl: remoteImage, imageSet: {
      originalUrl: remoteImage, smallUrl: 'data:image/png;base64,YQ==', mediumUrl: 'blob:middle', largeUrl: 'http://example.test/large'
    } });
    expect(await media.uploadImage('user', 'card', file)).toMatchObject({ uploaded: true, imageUrl: 'blob:stored' });
    expect(await media.uploadImage('user', 'card', file)).toMatchObject({ uploaded: false, imageUrl: remoteImage });
  });

  it('does not send requests without a complete image identity or an import URL', async () => {
    for (const [owner, entity] of [['  ', 'profile'], ['user', '']]) {
      expect(await media.uploadImage(owner, entity, file)).toEqual(failed);
      expect(await media.importImage(owner, entity, remoteImage)).toEqual(failed);
    }
    expect(await media.importImage('user', 'profile', ' ')).toEqual(failed);
    expect(post).not.toHaveBeenCalled();
  });

  it('reports missing storage URLs and transport failures without publishing an unusable image set', async () => {
    for (const response of [null, { uploaded: true, imageUrl: '  ', url: '' }]) {
      post.mockReturnValue(of(response));
      expect(await media.uploadImage('a', 'b', file)).toEqual({ ...failed, imageSet: null });
      expect(await media.importImage('a', 'b', remoteImage)).toEqual({ ...failed, imageSet: null });
    }
    post.mockReturnValue(throwError(() => new Error('Offline')));
    expect(await media.uploadImage('a', 'b', file)).toEqual(failed);
    expect(await media.importImage('a', 'b', remoteImage)).toEqual(failed);
  });

  describe('local mode', () => {
    const fetchImage = vi.fn();

    beforeEach(() => {
      environment.activitiesDataSource = 'local';
      fetchImage.mockReset().mockResolvedValue({ ok: true, blob: async () => file });
      vi.stubGlobal('fetch', fetchImage);
    });

    function simulateReaderFailure(binaryResult = false) {
      vi.stubGlobal('FileReader', class {
        result = new ArrayBuffer(0);
        onload?: () => void;
        onerror?: () => void;
        readAsDataURL() {
          if (binaryResult) this.onload?.();
          else this.onerror?.();
        }
      });
      const create = vi.fn().mockReturnValue('blob:local-image');
      vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; });
      return create;
    }

    it('uses inline data for local uploads and downloads without duplicating them in the image repository', async () => {
      const expected = { uploaded: true, imageUrl: 'data:image/png;base64,YWJj' };
      expect(await media.uploadImage('a', 'b', file)).toEqual(expected);
      expect(await media.importImage('a', 'b', ' ' + remoteImage)).toEqual(expected);
      expect(fetchImage).toHaveBeenCalledWith(remoteImage);
      expect(waitForRouteDelay.mock.calls.map(([route]) => route)).toEqual(['/media/images', '/media/images/import']);
      expect(saveImage).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });

    it('rejects non-images and empty imports without creating blobs', async () => {
      const create = simulateReaderFailure();
      expect(await media.uploadImage('a', 'b', new File(['x'], 'a.txt', { type: 'text/plain' }))).toEqual(failed);
      expect(await media.importImage('a', 'b', '  ')).toEqual(failed);
      expect(create).not.toHaveBeenCalled();
      expect(fetchImage).not.toHaveBeenCalled();
    });

    it('persists an object URL when the reader fails and still displays the image if persistence fails', async () => {
      const create = simulateReaderFailure();
      saveImage.mockRejectedValue(new Error('Quota exceeded'));
      expect(await media.uploadImage(' owner ', ' entity ', file)).toEqual({ uploaded: true, imageUrl: 'blob:local-image' });
      expect(create).toHaveBeenCalledWith(file);
      expect(saveImage).toHaveBeenCalledWith({
        ownerId: 'owner', entityId: 'entity', fileName: 'photo.png', contentType: 'image/png',
        size: 3, imageUrl: 'blob:local-image', blob: file, createdAtIso: expect.any(String)
      });
    });

    it('uses the response MIME type and safe file names for imported object URLs', async () => {
      simulateReaderFailure(true);
      fetchImage.mockResolvedValue({ ok: false, blob: async () => new Blob(['abc']), headers: new Headers({ 'Content-Type': 'IMAGE/JPEG' }) });
      for (const url of ['blob:clipboard', 'data:image/jpeg;base64,YWJj']) {
        expect(await media.importImage(' ', ' A / B ', url)).toEqual({ uploaded: true, imageUrl: 'blob:local-image' });
        expect(saveImage).toHaveBeenLastCalledWith(expect.objectContaining({
          fileName: 'A-B.jpg', ownerId: 'admin', entityId: 'A / B', contentType: 'image/jpeg'
        }));
      }
      await media.importImage('', ' ', 'blob:clipboard');
      expect(saveImage).toHaveBeenLastCalledWith(expect.objectContaining({ fileName: 'imported-image.jpg', entityId: 'shared' }));
    });

    it('returns a failed upload when neither the browser reader nor the object URL API is available', async () => {
      const create = simulateReaderFailure();
      create.mockImplementation(() => { throw new Error('Object URLs disabled'); });
      expect(await media.uploadImage('a', 'b', file)).toEqual(failed);
      vi.stubGlobal('URL', {});
      expect(await media.importImage('a', 'b', remoteImage)).toEqual(failed);
      expect(saveImage).not.toHaveBeenCalled();
    });

    it('preserves the original image reference when the import cannot download an image', async () => {
      const expected = { uploaded: true, imageUrl: remoteImage };
      fetchImage.mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['error'], { type: 'text/plain' }) })
        .mockResolvedValueOnce({ ok: true, blob: async () => new Blob(), headers: new Headers() })
        .mockRejectedValueOnce(new Error('Offline'));
      for (let i = 0; i < 4; i++) expect(await media.importImage('a', 'b', remoteImage)).toEqual(expected);
      vi.stubGlobal('fetch', undefined);
      expect(await media.importImage('a', 'b', remoteImage)).toEqual(expected);
      expect(saveImage).not.toHaveBeenCalled();
    });
  });
});
