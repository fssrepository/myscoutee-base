import { HELP_CENTER_TABLE_NAME } from '../../entity/content/content.entity';
import type { HelpCenterTable, HelpCenterMemorySchema } from '../../entity/content/content.entity';
import { Injectable, inject } from '@platform/runtime';

import { LocalMemoryDb } from '../../../../common/app.db';
import type { AppMemorySchema, LocalDatabase } from '../../../common/memory.schema';

export abstract class HelpCenterRepository<State extends HelpCenterMemorySchema> {
  protected abstract readonly memoryDb: LocalDatabase<State>;

  async whenReady(): Promise<void> {
    await this.memoryDb.whenReady();
  }

  accountForUser(userId: string): string {
    return userId.trim();
  }

  readTable(groupId: string | null = null): HelpCenterTable {
    const root = this.memoryDb.read()[HELP_CENTER_TABLE_NAME];
    if (!groupId) { const { baseGroups: _groups, ...table } = root; return table; }
    const table = root.baseGroups?.[groupId];
    if (!table) throw new Error('Demo group content is not bootstrapped.');
    return table;
  }

  updateTable(mutator: (table: HelpCenterTable) => HelpCenterTable, groupId: string | null = null): void {
    this.memoryDb.write(state => ({
      ...state,
      [HELP_CENTER_TABLE_NAME]: groupId
        ? { ...state[HELP_CENTER_TABLE_NAME], baseGroups: { ...state[HELP_CENTER_TABLE_NAME].baseGroups,
            [groupId]: mutator(this.readTable(groupId)) } }
        : { ...mutator(this.readTable()), baseGroups: state[HELP_CENTER_TABLE_NAME].baseGroups }
    }));
  }

  async flushToIndexedDb(): Promise<void> {
    await this.memoryDb.flushToIndexedDb();
  }
}

@Injectable({ providedIn: 'root' })
export class LocalHelpCenterRepository extends HelpCenterRepository<AppMemorySchema> {
  protected readonly memoryDb = inject(LocalMemoryDb);
}
