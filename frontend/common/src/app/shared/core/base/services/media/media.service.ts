import { ROUTE_ADAPTERS } from '../../application-services';
import { Injectable, inject } from '@platform/runtime';
import { BaseRouteModeService } from '../platform/base-route-mode.service';

const MEDIA_IMAGE_UPLOAD_ROUTE = '/media/images';
const MEDIA_IMAGE_IMPORT_ROUTE = '/media/images/import';

export interface MediaImageUploadResult {
  uploaded: boolean;
  imageUrl: string | null;
  imageSet?: MediaImageSet | null;
}

export interface MediaImageSet {
  originalUrl: string | null;
  smallUrl: string | null;
  mediumUrl: string | null;
  largeUrl: string | null;
}

@Injectable({
  providedIn: 'root'
})
export class MediaService extends BaseRouteModeService {
  private readonly transportAdapters = inject(ROUTE_ADAPTERS);

  private readonly localMediaService = this.transportAdapters.reference('LocalMediaService');
  private readonly httpMediaService = this.transportAdapters.reference('HttpMediaService');

  async uploadImage(ownerId: string, entityId: string, file: File): Promise<MediaImageUploadResult> {
    return this.mediaService(MEDIA_IMAGE_UPLOAD_ROUTE).uploadImage(ownerId, entityId, file);
  }

  async importImage(
    ownerId: string,
    entityId: string,
    imageUrl: string
  ): Promise<MediaImageUploadResult> {
    return this.mediaService(MEDIA_IMAGE_IMPORT_ROUTE).importImage(ownerId, entityId, imageUrl);
  }

  private mediaService(route: string) {
    return this.resolveRouteService(route, this.localMediaService, this.httpMediaService);
  }
}
