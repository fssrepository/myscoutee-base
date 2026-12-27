import { describe, expect, it } from 'vitest';
import { UserDto } from '../../../core/contracts/accounts/user.interface';
import { ProfileHeaderCardConverter } from './profile-header-card.converter';

describe('Profile header for the active account and its editor', () => {
  const member = {
    ...new UserDto(), name: ' Kim Park ', initials: 'KP', city: ' Vienna ',
    completion: 50, images: [' ', ' portrait ', 'another']
  };

  it.each([
    ['public', 'status-public'], ['friends only', 'status-friends'],
    ['host only', 'status-host'], ['blocked', 'status-blocked']
  ] as const)('shows the %s status selected in the editor without changing the saved account', (profileStatus, statusClass) => {
    const saved = ProfileHeaderCardConverter.convert(member);
    const preview = ProfileHeaderCardConverter.convert(member, {
      profileStatus, name: ' River ', city: ' Paris ', showEdit: true, editDisabled: true,
      editAriaLabel: 'Edit portrait', showRing: true, ringTitle: 'Uploading'
    });
    expect(preview).toMatchObject({
      statusClass, title: 'River', meta: 'Paris', metaIcon: 'location_on', imageUrl: 'portrait',
      badgeLabel: null, editAriaLabel: 'Edit portrait', showEdit: true, editDisabled: true,
      showRing: true, ringState: 'loading', ringTitle: 'Uploading'
    });
    expect(ProfileHeaderCardConverter.convert(member)).toEqual(saved);
    expect(saved).toMatchObject({
      statusClass: 'status-public', title: 'Kim Park', meta: 'Vienna', editAriaLabel: 'edit',
      showRing: false, showEdit: false, badgeStyle: { background: 'hsl(60, 82%, 84%)' }
    });
  });

  it('distinguishes the administrator workspace and keeps initials when the photo is missing', () => {
    const admin = { ...member, images: [], headline: '' };
    expect(ProfileHeaderCardConverter.convert(admin, { admin: true })).toMatchObject({
      admin: true, meta: 'Admin workspace', metaIcon: 'admin_panel_settings', statusClass: 'status-friends',
      imageUrl: null, initials: 'KP', badgeLabel: 'ADMIN'
    });
    expect(ProfileHeaderCardConverter.convert(admin, { admin: true, headline: ' Support ' }).meta).toBe('Support');
  });

  it.each([[NaN, 0], [-4, 0], [125, 120]])('bounds the progress badge for completion %s', (completion, hue) => {
    const header = ProfileHeaderCardConverter.convert({ ...member, completion });
    expect(header.badgeStyle).toEqual({
      background: 'hsl(' + hue + ', 82%, 84%)', borderColor: 'hsl(' + hue + ', 70%, 58%)', color: 'hsl(' + hue + ', 74%, 24%)'
    });
  });

  it('renders an incomplete administrator profile and skips missing image slots', () => {
    const profile = structuredClone(member);
    Reflect.deleteProperty(profile, 'name');
    Reflect.deleteProperty(profile, 'headline');
    profile.images = JSON.parse('[null, " ", " portrait.jpg "]');
    expect(ProfileHeaderCardConverter.convert(profile, { admin: true })).toMatchObject({
      title: '', meta: 'Admin workspace', imageUrl: 'portrait.jpg', initials: 'KP'
    });
  });
});
