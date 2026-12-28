import { profileStatusMenu } from './profile-status-menu';

describe('Profile visibility menu', () => {
  it('uses the same status in the trigger, selection and dispatched event', () => {
    const menu = profileStatusMenu('friends only');
    expect(menu.trigger).toMatchObject({ label: 'friends.only', layout: 'pill', icon: 'groups', palette: 'blue' });
    expect(menu.items.filter(item => item.checked || item.active)).toEqual([
      expect.objectContaining({ checked: true, active: true, context: { kind: 'profileStatus', status: 'friends only' } })
    ]);
    expect(profileStatusMenu().items[0].checked).toBe(true);
  });

  it.each(['blocked', 'deleted'] as const)('shows %s without offering it as a choice', status => {
    const menu = profileStatusMenu(status);
    expect(menu.trigger).toMatchObject({ label: status, palette: 'red' });
    expect(menu.items.map(item => item.value)).toEqual(['public', 'friends only', 'inactive']);
    expect(menu.items.every(item => !item.checked)).toBe(true);
  });

  it('preselects public for a profile without a stored visibility', () => {
    expect(profileStatusMenu(null).trigger).toMatchObject({ label: 'public', icon: 'public' });
    expect(profileStatusMenu(null).items.filter(item => item.checked).map(item => item.value)).toEqual(['public']);
  });
});
