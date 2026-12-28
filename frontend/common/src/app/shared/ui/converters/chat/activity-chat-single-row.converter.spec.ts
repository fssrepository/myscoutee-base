import { AccountProfile } from '../../../core/contracts/accounts/user.interface';
import type { ChatDTO } from '../../../core/contracts/chat/chat.interface';
import { ActivityChatSingleRowConverter } from './activity-chat-single-row.converter';

describe('Chat list sender and counts', () => {
  const activeUser = Object.assign(new AccountProfile(), { id: 'a', name: 'Ana', initials: 'A' });
  const chat: ChatDTO = {
    id: 'c', avatar: '', title: 'Inbox', lastMessage: '  Hello ', lastSenderId: 'b',
    memberIds: ['a', ' b ', 'b', ''], unread: 2.8,
    members: [{ id: 'b', name: 'Bo', initials: 'B', gender: 'woman', imageUrl: '/avatar' }]
  };

  it('resolves an invitation independently of the last sender and skips missing inviters', () => {
    const row = { ...chat, lastSenderId: 'a', memberIds: ['a', 'b', 'c'] };
    const convert = (invitedByUserId?: string) =>
      ActivityChatSingleRowConverter.convert({ ...row, invitedByUserId }, { activeUser }).blockTarget;
    expect(convert('b')).toEqual({ id: 'b', name: 'Bo', inviter: true });
    expect(convert()).toBeUndefined();
    expect(convert('a')).toBeUndefined();
    expect(convert('absent')).toBeUndefined();
  });

  it('targets the other member even for an own message and skips two-person groups', () => {
    const direct: ChatDTO = { ...chat, channelType: 'contact', memberIds: ['a','b'], lastSenderId: 'a' };
    expect(ActivityChatSingleRowConverter.convert(direct, { activeUser })).toMatchObject({
      palette: 'purple', blockTarget: { id: 'b', name: 'Bo' }, menuActions: ['blockUser', 'leaveResource']
    });
    expect(ActivityChatSingleRowConverter.convert({ ...direct, contactGroup: true }, { activeUser })).toMatchObject({ palette: 'purple', menuActions: ['leaveResource'] });
    expect(ActivityChatSingleRowConverter.convert({ ...direct, memberIds: ['a'] }, { activeUser }).menuActions).toEqual(['leaveResource']);
  });

  it('uses the member summary and counts normalized IDs once', () => {
    expect(ActivityChatSingleRowConverter.convert(chat, { activeUser })).toMatchObject({
      palette: null, title: 'Bo', detail: 'Hello', avatarUrl: '/avatar', avatarToneClass: 'user-color-woman',
      memberCount: 2, unread: 2, sortScore: 22
    });
  });

  it('deduplicates sender aliases after profile lookup when an older thread has no explicit member IDs', () => {
    const contact = { ...new AccountProfile(), id: 'new-id', name: 'Ben Park', images: [' ', ' current '] };
    const row = ActivityChatSingleRowConverter.convert({
      ...chat, unread: 0, lastSenderId: '', lastMessage: ' ', memberIds: [],
      members: [
        { id: 'legacy-id', initials: 'B', gender: 'man' }, { id: 'new-id', initials: 'BP', gender: 'man' },
        { id: activeUser.id, initials: 'A', gender: 'woman' }
      ]
    }, { activeUser, resolveUserById: id => ['legacy-id', 'new-id'].includes(id) ? contact : null });
    expect(row).toMatchObject({
      title: 'Ben Park', avatarInitials: 'BP', avatarUrl: 'current', detail: '', unread: 0, memberCount: 2, sortScore: 2
    });
  });

  it('falls back to the sender identifier when no name is published and keeps removed senders out of empty chats', () => {
    const [unnamed, empty] = ActivityChatSingleRowConverter.convertList([
      { ...chat, lastSenderId: 'john', members: [{ id: 'john', gender: 'man', initials: '' }] },
      { ...chat, lastSenderId: 'missing', members: undefined, memberIds: [] }
    ], { activeUser });
    expect(unnamed).toMatchObject({ title: 'john', avatarInitials: 'JO', avatarUrl: null, avatarToneClass: 'user-color-man' });
    expect(empty).toMatchObject({ title: 'Ana', avatarAriaLabel: 'Ana', memberCount: 1 });
  });

  it('prefers a resolved user to a summary and falls back to the active user in an empty thread', () => {
    const sender = Object.assign(new AccountProfile(), { id: 'b', name: 'Bea', images: ['/new'] });
    const [known, empty] = ActivityChatSingleRowConverter.convertList([
      chat, { ...chat, lastSenderId: '', memberIds: [], members: [], unread: -1 }
    ], { activeUser, resolveUserById: id => id === 'b' ? sender : null });
    expect(known).toMatchObject({ title: 'Bea', avatarUrl: '/new' });
    expect(empty).toMatchObject({ title: 'Ana', memberCount: 1, unread: 0 });
  });

  it('lets the host use the room identity for system announcements with no personal sender', () => {
    class SystemChatRow extends ActivityChatSingleRowConverter {
      static system(dto: ChatDTO) {
        return this.chatRow(dto, { activeUser }, null);
      }
    }
    const row = SystemChatRow.system({
      ...chat, title: 'Admin announcements', lastMessage: ' ', memberIds: JSON.parse('[null, " a ", ""]')
    });
    expect(row).toMatchObject({
      title: 'Admin announcements', detail: '', avatarInitials: 'AA', avatarAriaLabel: 'Admin announcements',
      avatarUrl: null, avatarToneClass: null, memberCount: 1
    });
  });

  it('uses the first identifiable person when an older summary lacks sender and initials', () => {
    const row = ActivityChatSingleRowConverter.convert({
      ...chat, lastSenderId: '', memberIds: [], members: JSON.parse(
        '[{"id":null},{"id":"new","name":"Jo Smith","gender":"woman"}]'
      )
    }, { activeUser });
    expect(row).toMatchObject({ title: 'Jo Smith', avatarInitials: 'JS', memberCount: 1, avatarUrl: null });
  });
});
