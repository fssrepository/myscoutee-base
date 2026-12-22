import { identify } from './session.mjs';
import { menu } from './profile.mjs';
import { text } from '../../common/bootstrap.mjs';

export function realtime(app) {
  app.post('/auth/me/realtime/long-poll', async (req) => {
    const user = await identify(req),
      counters = menu(user),
      profileStatus = text(user, 'profileStatus');
    const support = Object.entries(counters.chat.supportCases)
      .map(([k, v]) => k + '=' + v)
      .join(', ');
    const cursor = [
      user.userId.replaceAll(':', '%3A'),
      counters.chats,
      counters.notifications,
      'UserSupportCaseCountersDto[' + support + ']',
      profileStatus,
    ].join(':');
    const notificationDevices = (user.devices || []).map((d) => ({
      deviceId: d.deviceId,
      notificationsEnabled: d.notificationsEnabled === true,
    }));
    return {
      userId: user.userId,
      cursor,
      counters,
      profileStatus,
      notificationDevices,
      serverTsIso: new Date().toISOString(),
      locationCoordinates: user.locationCoordinates || null,
    };
  });
}
