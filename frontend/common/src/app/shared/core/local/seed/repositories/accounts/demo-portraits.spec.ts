import { TestBed } from '@platform/testing';
import { AppUtils } from '../../../../base/app-utils';
import { PROFILE_STATUSES, USER_GENDERS } from '../../../../common/constants';
import { LocalMemoryDb } from '../../../../common/app.db';
import { isPublicMediaUrl } from '../../../../common/public-media';
import users from '../../data/users.json';
import { SeedChatsRepository } from '../chat/chats-seed.repository';
import { SeedUsersRepository } from './users-seed.repository';

describe('demo profile media', () => {
  const first = users[0].id;
  const second = users[1].id;
  const seed = () => {
    TestBed.inject(SeedUsersRepository).seedDefaults();
    TestBed.inject(SeedChatsRepository).seedDefaults();
    return TestBed.inject(LocalMemoryDb).read();
  };

  it('keeps the seeded demo profiles selectable by the shared profile filters', () => {
    const { users: profiles } = seed();
    for (const { id } of users) {
      expect(USER_GENDERS).toContain(profiles.byId[id].gender);
      expect(PROFILE_STATUSES).toContain(profiles.byId[id].profileStatus);
    }
  });

  it('uses the same six photo keys and three sizes in standalone and HTTP mode', () => {
    const { users: profiles, chatMessages } = seed();
    const images = profiles.ids.flatMap(id => profiles.byId[id].images ?? []);
    expect(new Set(images).size).toBe(6);
    for (const key of users.flatMap(user => user.images)) {
      const remote = images.find(url => url.endsWith('/' + key))!;
      expect(new URL(remote).origin).toBe('https://raw.githubusercontent.com');
      for (const size of ['small', 'medium', 'large'] as const) {
        const path = key.replace('large.webp', size + '.webp');
        expect(AppUtils.mediaImageVariantUrl(remote, size)).toMatch('/' + path);
        const http = new URL(AppUtils.mediaImageVariantUrl('/media/public?key=' + key, size), 'https://test.local');
        expect(isPublicMediaUrl(http)).toBe(true);
        expect(http.searchParams.get('key')).toBe(path);
      }
    }
    expect(chatMessages.ids).toHaveLength(4);
    for (const message of Object.values(chatMessages.byId)) {
      for (const avatar of [message.senderAvatar, ...message.readBy]) {
        expect(avatar.imageUrl).toBe(profiles.byId[avatar.userId].images![0]);
      }
    }
  });

  it('updates old stored paths once without restoring removed photos or overwriting edits', () => {
    const state = seed();
    const db = TestBed.inject(LocalMemoryDb);
    const original = state.users.byId[first].images![0];
    const old = 'assets/demo-profiles/' + original.split('/demo-profiles/')[1];
    const custom = 'https://example.org/pictures/large.webp';
    const id = state.chatMessages.ids[0];
    db.write(current => {
      const copy = structuredClone(current);
      copy.users.byId[first].images = [custom, old];
      copy.users.byId[second].images = [];
      copy.chats.byId[copy.chats.ids[0]].members = [{ id: first, initials: 'AM', gender: 'man', imageUrl: old }];
      const message = copy.chatMessages.byId[id];
      message.senderAvatar.imageUrl = old;
      message.readBy[0].imageUrl = old.replace('large.webp', 'small.webp');
      message.readBy.push({ ...message.readBy[0], imageUrl: custom });
      message.bodyText = 'Edited';
      return copy;
    });
    for (let pass = 0; pass < 2; pass++) {
      const { users: profiles, chatMessages, chats } = seed();
      expect(chats.byId[chats.ids[0]].members?.[0].imageUrl).toBe(original);
      expect(profiles.byId[first].images).toEqual([custom, original]);
      expect(profiles.byId[second].images).toEqual([]);
      expect(chatMessages.byId[id]).toMatchObject({
        bodyText: 'Edited',
        senderAvatar: { imageUrl: original },
        readBy: [{ imageUrl: original.replace('large.webp', 'small.webp') }, { imageUrl: custom }]
      });
    }
    expect(AppUtils.mediaImageVariantUrl(custom, 'small')).toBe(custom);
  });
});
