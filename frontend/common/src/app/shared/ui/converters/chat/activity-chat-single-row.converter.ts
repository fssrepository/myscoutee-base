import { UiDateUtils, type SingleRowData, type UiListConverter } from '@fssrepository/myscoutee-components';
import type { ChatDTO, ChatMemberSummaryDto } from '../../../core/contracts/chat/chat.interface';
import type { ContactChatAccess } from '../../../core/contracts/accounts/contact.interface';
import type { AccountProfile } from '../../../core/contracts/accounts/user.interface';
import { AppUtils } from '../../../core/base/app-utils';
export interface ActivityChatSingleRowConverterOptions {
  activeUser: AccountProfile;
  resolveUserById?: (userId: string) => AccountProfile | null;
}
type ActivityChatPerson = Pick<AccountProfile, 'id' | 'name' | 'initials' | 'gender'> & { avatarUrl?: string | null; images?: readonly string[]; };
export interface ChatChannelRow extends SingleRowData {
  blockTarget?: { id: string; name: string; inviter?: boolean };
}

export interface IncomingChatRow extends SingleRowData {
  request: ContactChatAccess;
  smartListKey: string;
  dateIso: string;
  chatRevision: number;
}

export class ActivityChatSingleRowConverter {
  private static readonly sentDate = new Intl.DateTimeFormat(UiDateUtils.browserLocale(), {
    dateStyle: 'short', timeStyle: 'short'
  });

  private static timestamp(iso?: string | null): string | null {
    const date = UiDateUtils.parseDate(iso);
    return date ? this.sentDate.format(date) : null;
  }

  static incoming(request: ContactChatAccess): IncomingChatRow {
    const peer = request.contact;
    return {
      id: request.id, smartListKey: `chat-request:${request.id}`, request,
      dateIso: request.requestedAtIso, timestampLabel: this.timestamp(request.requestedAtIso), chatRevision: request.version,
      title: peer.name, subtitle: request.message || peer.city, avatarUrl: peer.avatarUrl,
      avatarAriaLabel: peer.name, avatarInitials: peer.initials,
      avatarToneClass: `user-color-${peer.gender}`, clickable: false,
      menuActions: ['accept', 'remove']
    };
  }

  static convert(dto: ChatDTO, options: ActivityChatSingleRowConverterOptions): ChatChannelRow {
    return this.chatRow(dto, options, this.resolveLastSender(dto, options));
  }

  protected static chatRow(
    dto: ChatDTO, options: ActivityChatSingleRowConverterOptions, lastSender: ActivityChatPerson | null
  ) {
    const actor = options.activeUser.id;
    const direct = dto.channelType === 'contact' && !dto.contactGroup &&
      dto.memberIds?.length === 2 && dto.memberIds.includes(actor);
    const target = direct ? dto.memberIds.find(id => id !== actor) : dto.invitedByUserId;
    const peer = target && target !== actor && dto.memberIds.includes(target) ? this.resolveUserById(target, dto, options) : null;
    const blockTarget = peer?.name && peer.name !== peer.id
      ? { id: peer.id, name: peer.name, ...(direct ? {} : { inviter: true }) } : undefined;
    const unread = Math.max(0, Math.trunc(Number(dto.unread) || 0));
    const memberCount = this.resolveMemberCount(dto, options);
    return {
      id: dto.id, smartListKey: `chats:${dto.channelType ?? 'general'}:${dto.id}`,
      status: dto.channelType, dateIso: dto.dateIso, timestampLabel: this.timestamp(dto.dateIso), badgeCount: unread, sortScore: unread * 10 + memberCount,
      title: lastSender?.name ?? dto.title, subtitle: dto.title, detail: dto.lastMessage?.trim() || '',
      unread, avatarUrl: this.personAvatarUrl(lastSender),
      avatarInitials: lastSender?.initials || AppUtils.initialsFromText(lastSender?.name ?? dto.title),
      avatarToneClass: lastSender ? `user-color-${lastSender.gender}` : null,
      avatarAriaLabel: lastSender?.name ?? dto.title,
      palette: dto.channelType === 'contact' ? 'purple' as const : null,
      memberCount, surfaceTone: 'default' as const, sideLabel: null, badges: [], clickable: true,
      blockTarget, menuActions: dto.channelType === 'contact' && dto.memberIds.includes(actor)
        ? blockTarget ? ['blockUser', 'leaveResource'] : ['leaveResource']
        : []
    };
  }
  static convertList(dtos: readonly ChatDTO[], options: ActivityChatSingleRowConverterOptions): SingleRowData[] {
    return dtos.map(dto => this.convert(dto, options));
  }
  protected static resolveLastSender(
    dto: ChatDTO,
    options: ActivityChatSingleRowConverterOptions
  ): ActivityChatPerson | null {
    const lastSender = this.resolveUserById(dto.lastSenderId, dto, options);
    if (lastSender) {
      return lastSender;
    }
    // resolveMembers falls back to the active user for an empty thread.
    return this.resolveMembers(dto, options)[0];
  }

  private static resolveMemberCount(
    dto: ChatDTO,
    options: ActivityChatSingleRowConverterOptions
  ): number {
    const explicitMemberCount = new Set(
      (dto.memberIds ?? [])
        .map(memberId => `${memberId ?? ''}`.trim())
        .filter(Boolean)
    ).size;
    if (explicitMemberCount > 0) {
      return explicitMemberCount;
    }
    return this.resolveMembers(dto, options).length;
  }

  private static resolveMembers(
    dto: ChatDTO,
    options: ActivityChatSingleRowConverterOptions
  ): ActivityChatPerson[] {
    const memberIds = new Set([
      ...(dto.memberIds ?? []),
      ...(dto.members ?? []).map(member => member.id)
    ].map(memberId => `${memberId ?? ''}`.trim()).filter(Boolean));
    const members = [...memberIds]
      .map(memberId => this.resolveUserById(memberId, dto, options))
      .filter((user): user is ActivityChatPerson => Boolean(user));
    if (members.length > 0) {
      return this.uniqueUsersById(members);
    }
    return [options.activeUser];
  }

  private static resolveUserById(
    userId: string | undefined,
    dto: Pick<ChatDTO, 'members'>,
    options: ActivityChatSingleRowConverterOptions
  ): ActivityChatPerson | null {
    const normalizedUserId = `${userId ?? ''}`.trim();
    if (!normalizedUserId) {
      return null;
    }
    if (normalizedUserId === options.activeUser.id) {
      return options.activeUser;
    }
    const resolvedUser = options.resolveUserById?.(normalizedUserId) ?? null;
    if (resolvedUser) {
      return resolvedUser;
    }
    const member = (dto.members ?? []).find(candidate => `${candidate.id ?? ''}`.trim() === normalizedUserId);
    return member ? this.memberSummaryPerson(member) : null;
  }

  private static memberSummaryPerson(member: ChatMemberSummaryDto): ActivityChatPerson {
    const name = `${member.name ?? ''}`.trim() || member.id;
    return {
      id: member.id,
      name,
      initials: `${member.initials ?? ''}`.trim() || AppUtils.initialsFromText(name),
      gender: member.gender === 'woman' ? 'woman' : 'man',
      avatarUrl: `${member.imageUrl ?? ''}`.trim() || null
    };
  }

  private static personAvatarUrl(person: ActivityChatPerson | null): string | null {
    if (!person) {
      return null;
    }
    return `${person.avatarUrl ?? ''}`.trim()
      || AppUtils.firstImageUrl(person.images)
      || null;
  }

  private static uniqueUsersById(users: readonly ActivityChatPerson[]): ActivityChatPerson[] {
    const seen = new Set<string>();
    const unique: ActivityChatPerson[] = [];
    for (const user of users) {
      if (seen.has(user.id)) {
        continue;
      }
      seen.add(user.id);
      unique.push(user);
    }
    return unique;
  }
}

export const activityChatSingleRowConverter =
  ActivityChatSingleRowConverter satisfies UiListConverter<
    ChatDTO,
    SingleRowData,
    ActivityChatSingleRowConverterOptions
  >;
