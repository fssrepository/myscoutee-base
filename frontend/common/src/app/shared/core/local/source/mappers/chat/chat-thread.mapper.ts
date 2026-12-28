import type {
  ActivitiesChatPageResultDTO,
  ChatChannelType,
  ChatDTO,
} from '../../../../contracts/chat/chat.interface';
import type { RecordToDtoListMapper } from '../common/mapper.types';
import { AppUtils } from '../../../../base/app-utils';
import type { ContactChatAccessRecord } from '../../entity/accounts/profile.entity';
import type { UsersRecordCollection } from '../../entity/accounts/user.entity';
import type { ChatThreadRecord, ChatThreadRecordCollection } from '../../entity/chat/chat.entity';


export class LocalChatThreadMapper {
  static contactRoomId(access: ContactChatAccessRecord): string {
    if (access.groupChatId) return access.groupChatId;
    const pair = [access.leftUserId, access.rightUserId];
    const encoded = AppUtils.trimEndCharacters(btoa(String.fromCharCode(...new TextEncoder().encode(pair.join('\n'))))
      .replace(/\+/g, '-').replace(/\//g, '_'), '=');
    // Reserve the same versioned room that approval will use.
    return `c-contact-${encoded}.${access.status === 'pending' ? access.version + 1 : access.version}`;
  }

  static updatePendingMember(table: ChatThreadRecordCollection, roomId: string, userId: string, pending: boolean): ChatThreadRecordCollection {
    const byId = { ...table.byId };
    for (const key of table.ids) {
      const row = byId[key];
      if (row.id !== roomId || row.archivedAtIso) continue;
      const ids = new Set(row.pendingMemberIds);
      if (pending) ids.add(userId);
      else ids.delete(userId);
      byId[key] = { ...row, pendingMemberIds: [...ids] };
    }
    return { ...table, byId };
  }

  static ensureContactChat(table: ChatThreadRecordCollection, users: UsersRecordCollection, access: ContactChatAccessRecord) {
    const { leftUserId: left, rightUserId: right, requestedBy: creator, groupChatId } = access;
    const pair = [left, right];
    const pending = access.status === 'pending';
    let id = groupChatId;
    if (!id) {
      const isPair = (row: ChatThreadRecord | undefined) => row?.channelType === 'contact' && !row.contactGroup && !row.archivedAtIso
        && row.memberIds.length === 2 && pair.every(member => row.memberIds.includes(member));
      if (!pending) {
        for (const key of table.ids) {
          const row = table.byId[key];
          if (row.ownerUserId === left && isPair(row) && isPair(table.byId[this.buildRecordKey(right, row.id)])) {
            return { table, id: row.id };
          }
        }
      }
      id = this.contactRoomId(access);
    }
    const first = table.byId[this.buildRecordKey(creator, id)];
    if (pending && first) return { table, id };
    const group = !!groupChatId || !!first?.contactGroup;
    const creating = pending && !first;
    const converting = group && !first?.contactGroup;
    const groupCreatedBy = converting ? creator : first?.groupCreatedBy;
    const groupCreatedAtIso = converting ? (creating ? access.requestedAtIso : access.decidedAtIso) : first?.groupCreatedAtIso;
    const memberIds = pending ? [creator] : group ? [...new Set([...(first?.memberIds ?? []), ...pair])] : pair;
    const byId = { ...table.byId };
    const ids = [...table.ids];
    for (const ownerUserId of memberIds) {
      const key = this.buildRecordKey(ownerUserId, id);
      const current = byId[key];
      const peer = users.byId[groupChatId ? creator : ownerUserId === left ? right : left];
      if (!current) ids.push(key);
      byId[key] = {
        ...(current ?? {
          id, channelType: 'contact', contactGroup: !!groupChatId, ownerUserId, title: peer.name,
          avatar: peer.initials || AppUtils.initialsFromText(peer.name), dateIso: first?.dateIso ?? access.requestedAtIso,
          lastMessage: first?.lastMessage ?? access.message ?? '', lastSenderId: first?.lastSenderId ?? (access.message ? creator : ''), unread: 0
        }),
        ...(current?.archivedAtIso && first ? {
          archivedAtIso: undefined, dateIso: first.dateIso,
          lastMessage: first.lastMessage, lastSenderId: first.lastSenderId
        } : {}),
        createdBy: creating ? creator : first?.createdBy,
        createdAtIso: creating ? access.requestedAtIso : first?.createdAtIso,
        ...(groupCreatedBy ? { groupCreatedBy } : {}),
        ...(groupCreatedAtIso ? { groupCreatedAtIso } : {}),
        ...(ownerUserId !== creator && pair.includes(ownerUserId) && (!current || current.archivedAtIso)
          ? { invitedByUserId: creator, invitedAtIso: access.requestedAtIso } : {}),
        contactGroup: group,
        pendingMemberIds: first?.pendingMemberIds?.filter(id => !memberIds.includes(id)),
        memberIds, revision: (current?.revision ?? 0) + 1
      };
    }
    return { table: { ...table, byId, ids }, id };
  }

  static counterKey(
    channelType: ChatChannelType | null | undefined
  ): 'event' | 'subEvent' | 'group' | 'service' | 'appSupport' | 'contacts' | 'groupSupport' | 'campaign' | 'cases' | null {
    switch (channelType) {
      case 'mainEvent': return 'event';
      case 'optionalSubEvent': return 'subEvent';
      case 'groupSubEvent': return 'group';
      case 'serviceEvent': return 'service';
      case 'campaign': return 'campaign';
      case 'case': return 'cases';
      case 'contact': return 'contacts';
      case 'groupSupport': return 'groupSupport';
      case 'appSupport':
      case 'supportCase': return 'appSupport';
      default: return null;
    }
  }

  static toDto(record: ChatThreadRecord): ChatDTO {
    return {
      id: record.id,
      avatar: record.avatar,
      title: record.title,
      lastMessage: record.lastMessage,
      lastSenderId: record.lastSenderId,
      memberIds: [...(record.memberIds ?? [])],
      members: this.cloneMembers(record.members),
      unread: Math.max(0, Math.trunc(Number(record.unread) || 0)),
      dateIso: record.dateIso,
      contextStartAtIso: record.contextStartAtIso ?? null,
      contextEndAtIso: record.contextEndAtIso ?? null,
      distanceKm: record.distanceKm,
      distanceMetersExact: record.distanceMetersExact,
      channelType: record.channelType,
      contactGroup: record.contactGroup,
      invitedByUserId: record.contactGroup && record.invitedByUserId && record.memberIds.includes(record.invitedByUserId)
        ? record.invitedByUserId : undefined,
      serviceContext: record.serviceContext,
      ownerId: record.ownerId,
      caseOfferId: record.caseOfferId,
      eventId: record.eventId,
      ownerStatus: record.ownerStatus ?? null,
      revision: Math.max(1, Math.trunc(Number(record.revision) || 1)),
      subEventId: record.subEventId,
      supportCase: this.cloneSupportCase(record.supportCase),
      ownerUserId: record.ownerUserId,
    };
  }

  static toDtoList(records: readonly ChatThreadRecord[]): ChatDTO[] {
    return records.map(record => this.toDto(record));
  }

  static toMap(records: readonly ChatThreadRecord[]): Map<string, ChatDTO> {
    const result = new Map<string, ChatDTO>();
    for (const record of records ?? []) {
      const ownerId = `${record.ownerId ?? ''}`.trim();
      if (ownerId) {
        result.set(ownerId, this.toDto(record));
      }
    }
    return result;
  }

  static toDtoPage(page: {
    items: readonly ChatThreadRecord[];
    total: number;
    nextCursor?: string | null;
  }): ActivitiesChatPageResultDTO {
    return {
      items: this.toDtoList(page.items),
      total: Math.max(0, Math.trunc(Number(page.total) || 0)),
      nextCursor: page.nextCursor ?? null
    };
  }

  static cloneRecord(record: ChatThreadRecord): ChatThreadRecord {
    return {
      ...record,
      memberIds: [...record.memberIds],
      members: this.cloneMembers(record.members),
      supportCase: this.cloneSupportCase(record.supportCase)
    };
  }

  static buildRecordKey(ownerUserId: string, sourceId: string): string {
    return `${ownerUserId}:${sourceId}`;
  }

  protected static cloneSupportCase<T extends ChatDTO['supportCase']>(supportCase: T): T {
    return supportCase
      ? {
          ...supportCase,
          assignee: supportCase.assignee ? { ...supportCase.assignee } : supportCase.assignee
        } as T
      : supportCase;
  }

  protected static cloneMembers<T extends ChatDTO['members']>(members: T): T {
    return members
      ? members.map(member => ({ ...member })) as T
      : members;
  }
}

export const localChatThreadMapper =
  LocalChatThreadMapper satisfies RecordToDtoListMapper<ChatThreadRecord, ChatDTO>;
