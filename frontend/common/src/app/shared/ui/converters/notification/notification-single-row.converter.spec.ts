import { describe, expect, it } from 'vitest';
import type { NotificationDto } from '../../../core/contracts/notifications/notification.interface';
import { NotificationSingleRowConverter } from './notification-single-row.converter';

const notification = (sourceType: string, payload: Record<string, string>): NotificationDto => ({
  id: 'notice', recipientUserId: 'member', kind: 'notice', category: 'app-admin',
  title: 'Notice', message: 'Saved notification', createdAtIso: '2026-10-12T00:00:00Z',
  sourceType, payload, revision: 1
});

describe('Template notification destinations', () => {
  it('keeps the placeholder for a host that passes an untrimmed blank sender name', () => {
    class WorkspaceConverter extends NotificationSingleRowConverter {
      sender(name: string) { return this.avatar(notification('chat', {}), name, false); }
    }
    const host = new WorkspaceConverter();
    expect(host.sender('  ').avatarInitials).toBe('N');
    expect(host.sender('  Ada  Lovelace ').avatarInitials).toBe('AL');
    expect(host.sender('').avatarInitials).toBeNull();
  });
  const converter = new NotificationSingleRowConverter();

  it.each(['reports', 'feedback', 'stats'])('retains a %s notification without a link to an omitted screen', roleTarget => {
    const item = notification('app-admin', { roleTarget });
    const row = converter.convert(item);
    expect(row.id).toBe(item.id);
    expect(row.menuActions).toEqual(['markNotificationRead']);
    expect(converter.roleTargetPath(item)).toBeNull();
  });
  it('preserves operator update and member chat destinations', () => {
    expect(converter.roleTargetPath(notification('operator', { roleTarget: 'updates' })))
      .toBe('/operator?notificationTarget=updates');
    expect(converter.targetActionId(notification('chat', { chatId: 'conversation' })))
      .toBe('openNotificationChat');
  });
});

describe('Notification presentation', () => {
  const converter = new NotificationSingleRowConverter();

  it('renders incomplete imported notices without exposing raw missing values as text or translation keys', () => {
    const legacy = notification('system', {});
    for (const key of ['kind', 'message', 'title']) Reflect.deleteProperty(legacy, key);
    const translated: string[] = [];
    const row = converter.convert(legacy, {translate: (key, fallback) => {
      translated.push(key);
      return fallback ?? '';
    }});
    expect(row).toMatchObject({title: '', detail: '', icon: 'verified_user'});
    expect(translated.some(key => key.startsWith('notification.kind.'))).toBe(false);
  });

  it.each([
    { senderName: '  \t ', avatarInitials: null, icon: 'chat', avatarAriaLabel: 'Chat' },
    { senderName: '  Ági ', avatarInitials: 'Á', icon: null, avatarAriaLabel: 'Ági' },
    { senderName: 'éva\törs nagy', avatarInitials: 'ÉÖ', icon: null, avatarAriaLabel: 'éva\törs nagy' }
  ])('shows the sender initials or category icon for "$senderName"', ({ senderName, ...avatar }) => {
    const row = converter.convert({ ...notification('chat', {}), category: 'chat', senderName });
    expect(row).toMatchObject(avatar);
  });

  it('preserves a short notice when case folding expands the repeated sender name', () => {
    // The precomposed Turkish dotted I can expand to two code units when
    // lowercased. Removing the stored sender length would eat the check mark.
    const message = 'İPEK İNCE ✓';
    const row = converter.convert({
      ...notification('chat', {}), senderName: 'i\u0307pek i\u0307nce', message
    });
    expect(row.detail).toBe(message);
  });

  it('uses the workspace avatar palette on the unread timestamp only', () => {
    class WorkspaceRows extends NotificationSingleRowConverter {
      protected override avatar(item: NotificationDto, sender: string, alert: boolean) {
        return {...super.avatar(item, sender, alert), palette: 'rose' as const};
      }
    }
    const workspace = new WorkspaceRows();
    const event = {...notification('event', {}), category: 'event' as const};
    expect(workspace.convert(event).badges).toContainEqual(
      expect.objectContaining({position: 'top-right', palette: 'rose'})
    );
    const read = workspace.convert({...event, readAtIso: event.createdAtIso});
    expect(read.badges).toContainEqual(
      expect.objectContaining({position: 'top-right', palette: null, tone: 'muted'})
    );
  });

  it.each(['info', 'accent', 'warning', 'danger'])('honors explicit %s status and does not display a repeat count for zero occurrences', tone => {
    const source = {...notification('system', {notification_tone: tone}), occurrenceCount: 0};
    const row = converter.convert(source);
    expect(row.surfaceTone).toBe(tone);
    expect(row.badges).toEqual([expect.objectContaining({icon: 'schedule', tone})]);
  });
  const categories: [NotificationDto['category'], string, string, string][] = [
    ['user', 'Member', 'person', 'neutral'], ['chat', 'Chat', 'chat', 'info'],
    ['event', 'Event', 'event', 'info'], ['event-admin', 'Event admin', 'admin_panel_settings', 'accent'],
    ['asset', 'Asset', 'inventory_2', 'warning'], ['app-admin', 'Templates', 'verified_user', 'danger'],
    ['scheduled', 'Scheduled', 'schedule', 'success']
  ];
  it.each(categories)('matches the %s avatar, timestamp and unread tone to the source', (category, subtitle, icon, tone) => {
    const row = converter.convert({ ...notification('system', {}), category });
    expect(row).toMatchObject({ icon, subtitle, avatarAriaLabel: subtitle, surfaceTone: tone,
      badges: [{ icon: 'schedule', tone }], menuActions: ['markNotificationRead'] });
  });

  it('translates a grouped workspace message, suppresses the repeated sender and preserves unknown placeholders', () => {
    const payload = {
      notification_title_key: 'title', notification_message_key: 'body', notification_tone: 'success',
      notification_status_badge_key: 'status', notification_status_badge_tone: 'accent', notification_status_badge_fallback: 'Active',
      workspaceGroupName: ' Team ', chatId: 'room', count: '2'
    };
    const source = { ...notification('chat', payload), senderName: ' Alice Smith ', senderAvatarUrl: ' profile.jpg ',
      occurrenceCount: 3.9, category: 'chat' as const };
    const dictionary: Record<string, string> = {
      title: 'Joined {count}', body: 'alice smith added {count} items to {room}', status: 'Ready',
      'notification.matches.count': 'Matches: {count}', 'notification.source.chat': 'Channel'
    };
    const row = converter.convert(source, { progressRing: true, translate: (key, fallback) => dictionary[key] ?? fallback ?? key });
    expect(row).toMatchObject({
      title: 'Joined 2', detail: 'Added 2 items to {room}', subtitle: 'Alice Smith · Channel · Team',
      avatarAriaLabel: 'Alice Smith', avatarInitials: 'AS', avatarUrl: 'profile.jpg', surfaceTone: 'success', progressRing: true,
      badges: [{ label: 'Ready', tone: 'accent' }, { label: '3', ariaLabel: 'Matches: 3' }, { icon: 'schedule', tone: 'success' }],
      menuActions: ['markNotificationRead', 'openNotificationChat']
    });
    payload.chatId = 'changed';
    expect(row.eagerDetail).toMatchObject({ payload: { chatId: 'room' } });
  });

  it('never exposes a claimed sender portrait on a sign-in alert and permits only its canonical destination', () => {
    const login = { ...notification('security', {}), kind: 'security-login', senderName: 'Sender', senderAvatarUrl: '/avatar.png',
      actionPath: '/operator', readAtIso: '2026-10-12T10:01:00Z' };
    const row = converter.convert(login);
    expect(row).toMatchObject({
      subtitle: 'Templates', avatarUrl: null, avatarInitials: null, avatarToneClass: 'notification-system-avatar',
      icon: 'warning_amber', surfaceTone: 'muted', badges: [{ tone: 'muted' }, { label: 'Read' }],
      menuActions: ['openNotificationRoleTarget']
    });
    expect(converter.roleTargetPath(login)).toBe('/operator');
    expect(converter.roleTargetPath({ ...login, actionPath: 'https://example.test/other' })).toBeNull();
    expect(converter.roleTargetPath({ ...login, sourceType: 'operator', kind: 'node-member-joined' })).toBe('/operator');
  });

  it('falls back to the original timestamp and neutral badge when a legacy payload has unknown styling', () => {
    const source = { ...notification('system', { notification_status_badge_fallback: 'Waiting', notification_status_badge_tone: 'bad' }),
      createdAtIso: ' unknown ', occurrenceCount: 2, kind: ' Notice !!! Received ' };
    const row = converter.convert(source, { translate: key => key });
    expect(row).toMatchObject({
      title: 'notification.kind.notice-received.title', detail: 'notification.kind.notice-received.message',
      badges: [{ label: 'Waiting', tone: 'muted' }, { label: '2' }, { label: 'unknown' }]
    });
    const date = '2026-01-03T19:05:00Z';
    expect(converter.convert({ ...source, createdAtIso: date, payload: null, kind: '' }, { locale: 'not a locale' }))
      .toMatchObject({ title: source.title, badges: [{ title: '2 matching notifications' }, { label: new Date(date).toLocaleString() }] });
  });
});
