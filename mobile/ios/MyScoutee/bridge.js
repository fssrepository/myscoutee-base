(() => {
  'use strict';
  const channel = window.webkit.messageHandlers.myscoutee;
  const send = (method, fields = {}) => channel.postMessage({ method, ...fields });
  async function request(event, requestId, method, fields) {
    let result;
    try {
      result = await send(method, fields);
    } catch {
      result = { error: 'native-request-failed' };
    }
    window.dispatchEvent(new CustomEvent(event, { detail: { ...result, requestId } }));
  }
  const notification = (method, id) => request('myscoutee-native-notification-result', id, method);
  window.MyScouteeNativeAuth = Object.freeze({
    checkAppUpdate: () => {
      const build = window.myscouteeAvailableBuild;
      if (typeof build === 'string') void send('checkAppUpdate', { build }).catch(() => {});
    },
    getPushProvider: () => 'firebase',
    isPushConfigured: () => __PUSH_CONFIGURED__,
    getNotificationPermission: id => notification('getNotificationPermission', id),
    requestNotificationPermission: id => notification('requestNotificationPermission', id),
    getMessagingToken: id => notification('getMessagingToken', id),
    signIn(provider, configuration, id) {
      const { projectId } = JSON.parse(configuration);
      return request('myscoutee-native-auth-result', id, 'signIn', { provider, projectId });
    },
    signOut: () => { void send('signOut').catch(() => {}); },
    logAuthStage() {}
  });
  window.MyScouteeNativeShare = Object.freeze({
    share: (title, text, url) => { void send('share', { title, text, url }).catch(() => {}); }
  });
})();
