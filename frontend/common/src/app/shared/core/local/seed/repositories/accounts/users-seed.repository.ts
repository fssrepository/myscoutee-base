import { Injectable, inject } from '@platform/runtime';
import { LocalMemoryDb } from '../../../../common/app.db';
import { USERS_TABLE_NAME, type UserRecord } from '../../../source/entity/accounts/user.entity';
import { UserDto } from '../../../../contracts/accounts/user.interface';
import users from '../../data/users.json';
import { DEMO_MEDIA_ROOT } from '../../../../common/public-media';
import { mergeSeedUsers, storedPortraitUrl } from './seed-users';

@Injectable({ providedIn: 'root' })
export class SeedUsersRepository {
  private readonly memoryDb = inject(LocalMemoryDb);

  seedDefaults(): UserRecord[] {
    const current = this.memoryDb.read()[USERS_TABLE_NAME];
    const defaults = users.map(user => ({
      ...new UserDto(),
      ...structuredClone(user),
      images: user.images.map(key => DEMO_MEDIA_ROOT + key)
    } as UserRecord));
    const table = mergeSeedUsers(current, defaults, user => {
      const previous = user.images;
      if (!previous?.length) return user;
      const images = previous.map(storedPortraitUrl);
      return images.some((image, index) => image !== previous[index]) ? { ...user, images } : user;
    });
    if (table !== current) this.memoryDb.write(state => ({ ...state, [USERS_TABLE_NAME]: table }));
    return table.ids.map(id => structuredClone(table.byId[id]));
  }
}
