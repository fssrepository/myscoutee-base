import { Injectable, inject } from '@platform/runtime';
import { AppUtils } from '../../../../base/app-utils';
import { LocalMemoryDb } from '../../../../common/app.db';
import type { LocalDatabase } from '../../../common/memory.schema';
import { CONTACTS_TABLE_NAME, type ContactsMemorySchema } from '../../entity/accounts/profile.entity';

export abstract class ContactChatAccessRepository {
  protected abstract readonly memoryDb: Pick<LocalDatabase<ContactsMemorySchema>, 'read'>;

  isChatApproved(first: string, second: string): boolean {
    const record = this.memoryDb.read()[CONTACTS_TABLE_NAME].chatAccessById?.[this.pairId(first, second)];
    return record?.status === 'approved';
  }

  protected pairId(first: string, second: string): string {
    const [left, right] = [first, second].sort(AppUtils.compareCodeUnits);
    return `${left.length}:${left}${right}`;
  }
}

@Injectable({ providedIn: 'root' })
export class LocalContactsRepository extends ContactChatAccessRepository {
  protected readonly memoryDb = inject(LocalMemoryDb);
}
