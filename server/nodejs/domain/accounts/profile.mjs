import { strings, text } from '../../common/bootstrap.mjs';

const counts = (doc, names) => Object.fromEntries(names.split(' ').map((key) => [key, Math.max(0, doc?.[key] || 0)]));
export function menu(user) {
  const a = user.activities,
    c = a?.chat;
  return {
    ...counts(a, 'chats notifications'),
    chat: {
      ...counts(c, 'all appSupport contacts'),
      supportCases: counts(c?.supportCases, 'pending warned picked solved blocked all'),
    },
  };
}

export function statusOf(user) {
  let profileStatus = text(user, 'profileStatus') || 'public';
  if (!['blocked', 'onboarding'].includes(profileStatus)) {
    profileStatus =
      { D: 'deleted', B: 'blocked', I: 'inactive', F: 'friends only', H: 'host only', A: 'public' }[user.status] ||
      profileStatus;
  }
  return profileStatus;
}
export function profile(user) {
  const coords = user.locationCoordinates,
    activities = menu(user),
    profileStatus = statusOf(user);
  return {
    ...strings(user, 'name city initials gender partitionKey previousProfileStatus deletedAtIso headline about'),
    id: user.userId,
    admin: user.admin,
    operator: user.operator,
    profileStatus,
    completion: Math.max(0, user.completion || 0),
    interfaceMode: user.interfaceMode === 'advanced' ? 'advanced' : 'lite',
    locationCoordinates: coords ? { latitude: coords.latitude, longitude: coords.longitude } : null,
    images: (user.images || []).map((x) => x?.trim()).filter(Boolean),
    notificationPreferences: { muted: user.notificationPreferences?.muted === true },
    activities,
    counterOverrides: activities,
  };
}
