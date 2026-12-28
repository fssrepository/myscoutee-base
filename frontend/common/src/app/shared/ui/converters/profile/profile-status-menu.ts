import type { AppMenuPalette } from '@fssrepository/myscoutee-components';
import type { ProfileStatus } from '../../../core/common/constants';

export type ProfileEditorMenuContext =
  | { kind: 'profileSave' }
  | { kind: 'profileStatus'; status: ProfileStatus };

const statuses = [
  { value: 'public', icon: 'public', palette: 'green' },
  { value: 'friends only', icon: 'groups', palette: 'blue' },
  { value: 'inactive', icon: 'visibility_off', palette: 'muted' }
] as const satisfies readonly { value: ProfileStatus; icon: string; palette: AppMenuPalette }[];

export function profileStatusMenu(current: ProfileStatus | null | undefined = 'public') {
  const status = current ?? 'public';
  const selected = statuses.find(option => option.value === status);
  const restricted = status === 'blocked' || status === 'deleted';
  return {
    id: 'profile-status',
    kind: 'menu' as const,
    menuKind: 'select' as const,
    panelAlign: 'end' as const,
    trigger: {
      label: status === 'friends only' ? 'friends.only' : status,
      icon: selected?.icon ?? (restricted ? status === 'blocked' ? 'block' : 'delete' : 'public'),
      palette: selected?.palette ?? (restricted ? 'red' as const : 'neutral' as const),
      layout: 'pill' as const,
      ariaLabel: 'profile.visibility.change.aria'
    },
    items: statuses.map(({ value, icon, palette }) => ({
      id: `profile-status-${value}`,
      label: value === 'friends only' ? 'friends.only' : value, icon, palette, value,
      kind: 'radio' as const,
      surface: 'tinted' as const,
      checked: value === status,
      active: value === status,
      showCheck: true,
      context: { kind: 'profileStatus' as const, status: value }
    }))
  };
}
