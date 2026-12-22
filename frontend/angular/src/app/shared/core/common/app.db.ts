import { TableStorage } from './table-storage';
import { application } from '../../../../application';
import { NOTIFICATIONS_TABLE_NAME } from '../local/source/entity/notifications/notification.entity';
import { CHATS_TABLE_NAME, CHAT_MESSAGES_TABLE_NAME } from '../local/source/entity/chat/chat.entity';
import { CONTACTS_TABLE_NAME } from '../local/source/entity/accounts/profile.entity';
import { HELP_CENTER_TABLE_NAME } from '../local/source/entity/content/content.entity';
import { Injectable } from '@angular/core';
import { USERS_TABLE_NAME } from '../local/source/entity/accounts/user.entity';
import type { AppMemorySchema } from '../local/common/memory.schema';
import type { AppStorageScope } from './storage-scope';

@Injectable({ providedIn: 'root' })
export class AppMemoryDb extends TableStorage<AppMemorySchema> {
  protected get schemaKeys() { return AppMemoryDb.SCHEMA_TABLE_KEYS; }

  private static readonly SCHEMA_TABLE_KEYS=[NOTIFICATIONS_TABLE_NAME, USERS_TABLE_NAME, HELP_CENTER_TABLE_NAME, ...Object.keys(application.tables ?? {}) as (keyof AppMemorySchema)[], CHATS_TABLE_NAME, CHAT_MESSAGES_TABLE_NAME, CONTACTS_TABLE_NAME] as const;

  private applicationTables(source: Partial<AppMemorySchema> = {}, fallback: Partial<AppMemorySchema> = {}) {
    return Object.fromEntries(Object.entries(application.tables ?? {}).map(
      ([name, normalize]) => [name, normalize(source[name as keyof AppMemorySchema], fallback[name as keyof AppMemorySchema])]
    ));
  }

  protected createEmptyState(): AppMemorySchema { return { notifications: { byId: {}, ids: [], idsByRecipientUserId: {}, mutedByUserId: {}, seededUserIds: [] }, chats: { byId: {}, ids: [] }, chatMessages: { byId: {}, ids: [], idsByChatKey: {} }, contacts: { chatAccessById: {} }, ...this.applicationTables(), [USERS_TABLE_NAME]: { byId: {}, ids: [] }, [HELP_CENTER_TABLE_NAME]: {
        seeded: false,
        activeRevisionId: null,
        seededKinds: {},
        activeRevisionIdsByKind: {},
        revisionsById: {},
        revisionIds: [],
        auditById: {},
        auditIds: [],
        guideFieldsById: {},
        guideFieldIds: [],
        privacyConsentsById: {},
        privacyConsentIds: []
      } }; }
  protected normalizeState(value: unknown, fallback = this.createEmptyState()): AppMemorySchema {
 const source = value && typeof value === 'object' ? value as Partial<AppMemorySchema> : {};
 const users = source[USERS_TABLE_NAME];
 const helpCenterSource = source[HELP_CENTER_TABLE_NAME];
 return {
 notifications: { byId: { ...(source.notifications?.byId ?? {}) }, ids: [...(source.notifications?.ids ?? [])], idsByRecipientUserId: { ...(source.notifications?.idsByRecipientUserId ?? {}) }, mutedByUserId: { ...(source.notifications?.mutedByUserId ?? {}) }, seededUserIds: [...(source.notifications?.seededUserIds ?? [])] },
 chats: { byId: { ...(source.chats?.byId ?? fallback.chats.byId) }, ids: [...(source.chats?.ids ?? fallback.chats.ids)] },
 chatMessages: { byId: { ...(source.chatMessages?.byId ?? fallback.chatMessages.byId) }, ids: [...(source.chatMessages?.ids ?? fallback.chatMessages.ids)], idsByChatKey: { ...(source.chatMessages?.idsByChatKey ?? fallback.chatMessages.idsByChatKey) } },
 contacts: { chatAccessById: { ...(source.contacts?.chatAccessById ?? fallback.contacts.chatAccessById) } },
 ...this.applicationTables(source, fallback), [USERS_TABLE_NAME]: { byId: users?.byId && typeof users.byId === 'object' ? { ...users.byId } : fallback.users.byId, ids: Array.isArray(users?.ids) ? [...users.ids] : [...fallback.users.ids] }, [HELP_CENTER_TABLE_NAME]: {
        baseGroups: helpCenterSource?.baseGroups ?? {},
        seeded: helpCenterSource?.seeded === true || fallback[HELP_CENTER_TABLE_NAME].seeded === true,
        activeRevisionId: typeof helpCenterSource?.activeRevisionId === 'string'
          ? helpCenterSource.activeRevisionId
          : fallback[HELP_CENTER_TABLE_NAME].activeRevisionId,
        seededKinds: helpCenterSource?.seededKinds && typeof helpCenterSource.seededKinds === 'object'
          ? { ...helpCenterSource.seededKinds }
          : { ...(fallback[HELP_CENTER_TABLE_NAME].seededKinds ?? {}) },
        activeRevisionIdsByKind: helpCenterSource?.activeRevisionIdsByKind && typeof helpCenterSource.activeRevisionIdsByKind === 'object'
          ? { ...helpCenterSource.activeRevisionIdsByKind }
          : { ...(fallback[HELP_CENTER_TABLE_NAME].activeRevisionIdsByKind ?? {}) },
        revisionsById: helpCenterSource?.revisionsById && typeof helpCenterSource.revisionsById === 'object'
          ? { ...helpCenterSource.revisionsById }
          : { ...fallback[HELP_CENTER_TABLE_NAME].revisionsById },
        revisionIds: Array.isArray(helpCenterSource?.revisionIds)
          ? helpCenterSource.revisionIds.map(id => String(id))
          : [...fallback[HELP_CENTER_TABLE_NAME].revisionIds],
        auditById: helpCenterSource?.auditById && typeof helpCenterSource.auditById === 'object'
          ? { ...helpCenterSource.auditById }
          : { ...fallback[HELP_CENTER_TABLE_NAME].auditById },
        auditIds: Array.isArray(helpCenterSource?.auditIds)
          ? helpCenterSource.auditIds.map(id => String(id))
          : [...fallback[HELP_CENTER_TABLE_NAME].auditIds],
        guideFieldsById: helpCenterSource?.guideFieldsById && typeof helpCenterSource.guideFieldsById === 'object'
          ? { ...helpCenterSource.guideFieldsById }
          : { ...(fallback[HELP_CENTER_TABLE_NAME].guideFieldsById ?? {}) },
        guideFieldIds: Array.isArray(helpCenterSource?.guideFieldIds)
          ? helpCenterSource.guideFieldIds.map(id => String(id))
          : [...(fallback[HELP_CENTER_TABLE_NAME].guideFieldIds ?? [])],
        privacyConsentsById: helpCenterSource?.privacyConsentsById && typeof helpCenterSource.privacyConsentsById === 'object'
          ? { ...helpCenterSource.privacyConsentsById }
          : { ...(fallback[HELP_CENTER_TABLE_NAME].privacyConsentsById ?? {}) },
        privacyConsentIds: Array.isArray(helpCenterSource?.privacyConsentIds)
          ? helpCenterSource.privacyConsentIds.map(id => String(id))
          : [...(fallback[HELP_CENTER_TABLE_NAME].privacyConsentIds ?? [])]
      } };
}

  protected shouldPersistIndexedDbTable(key: string, value: unknown): boolean {
 if (!value || typeof value !== 'object') return false;
 const table = value as Record<string, unknown>;
 if (key === HELP_CENTER_TABLE_NAME) return Boolean(table['activeRevisionId'] || this.hasEntries(table['revisionIds']) || this.hasEntries(table['auditIds']) || this.hasEntries(table['privacyConsentIds']));
 if (key === CONTACTS_TABLE_NAME) return Object.keys((table['chatAccessById'] ?? {}) as object).length > 0;
 return this.hasEntries(table['ids']);
}
  protected stateForLocalStoragePersistence(_state: AppMemorySchema): Partial<AppMemorySchema> { return {}; }
}

@Injectable({
  providedIn: 'root'
})
export class LocalMemoryDb extends AppMemoryDb {
  protected override get storageScope(): AppStorageScope {
    return 'demo';
  }
}

@Injectable({
  providedIn: 'root'
})
export class HttpMemoryDb extends AppMemoryDb {
  protected override get storageScope(): AppStorageScope {
    return 'http';
  }
}
