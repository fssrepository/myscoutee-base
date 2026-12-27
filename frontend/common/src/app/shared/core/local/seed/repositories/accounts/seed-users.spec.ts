import type { UserRecord } from '../../../source/entity/accounts/user.entity';
import { mergeSeedUsers } from './seed-users';

describe('demo accounts', () => {
  it('retains existing profiles, skips empty keys and appends each new identity once', () => {
    const account = (id: string, name: string) => ({ id, name }) as UserRecord;
    const original = { ids: ['a'], byId: { a: account('a', 'Edited') } };
    const seed = [account('a', 'Initial'), account(' ', 'Blank'), account('b', 'New'), account('b', 'Duplicate')];
    const merged = mergeSeedUsers(original, seed);
    expect(merged.ids).toEqual(['a', 'b']);
    expect(merged.byId['a']).toBe(original.byId.a);
    expect(merged.byId['b'].name).toBe('New');
    expect(mergeSeedUsers(merged, seed)).toBe(merged);
    const migrated = mergeSeedUsers(merged, seed.slice(0, 1), user => ({ ...user, status: 'active' }));
    expect(migrated.byId['a']).toMatchObject({ name: 'Edited', status: 'active' });
    expect(original.ids).toEqual(['a']);
    expect(original.byId.a.status).toBeUndefined();
  });
});
