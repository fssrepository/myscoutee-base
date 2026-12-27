import { secureRandomUuid } from '../../../../common/secure-random';
import { Injectable, inject } from '@platform/runtime';

import { DEVICE_DATABASE } from '../../../../base/application-services';

export interface LocalMediaImageRecord {
  ownerId: string;
  entityId: string;
  fileName: string;
  contentType: string;
  size: number;
  imageUrl: string;
  blob: Blob;
  createdAtIso: string;
}

@Injectable({
  providedIn: 'root'
})
export class LocalMediaRepository {
  private readonly memoryDb = inject(DEVICE_DATABASE);

  async saveImage(record: LocalMediaImageRecord): Promise<void> {
    await this.memoryDb.writeIndexedDbTableEntry(`mediaImage:${this.newId('media')}`, {
      ...record,
      ownerId: record.ownerId.trim() || 'admin',
      entityId: record.entityId.trim() || 'shared'
    });
  }

  private newId(prefix: string): string {
    return `${prefix}-${Date.now().toString(36)}-${secureRandomUuid()}`;
  }
}
