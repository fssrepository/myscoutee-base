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

  it('uses the member summary and counts normalized IDs once', () => {
    expect(ActivityChatSingleRowConverter.convert(chat, { activeUser })).toMatchObject({
      title: 'Bo', detail: 'Hello', avatarUrl: '/avatar', avatarToneClass: 'user-color-woman',
      memberCount: 2, unread: 2, sortScore: 22
    });
  });

  it('prefers a resolved user to a summary and falls back to the active user in an empty thread', () => {
    const sender = Object.assign(new AccountProfile(), { id: 'b', name: 'Bea', images: ['/new'] });
    const [known, empty] = ActivityChatSingleRowConverter.convertList([
      chat, { ...chat, lastSenderId: '', memberIds: [], members: [], unread: -1 }
    ], { activeUser, resolveUserById: id => id === 'b' ? sender : null });
    expect(known).toMatchObject({ title: 'Bea', avatarUrl: '/new' });
    expect(empty).toMatchObject({ title: 'Ana', memberCount: 1, unread: 0 });
  });
});
