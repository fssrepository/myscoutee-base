const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('MyScoutee/bridge.js', 'utf8');

function start(configured, respond) {
  const events = [];
  const window = {
    webkit: { messageHandlers: { myscoutee: { postMessage: respond } } },
    dispatchEvent: event => events.push(event)
  };
  vm.runInNewContext(source.replace('__PUSH_CONFIGURED__', String(configured)), { window, CustomEvent });
  return { window, auth: window.MyScouteeNativeAuth, share: window.MyScouteeNativeShare, events };
}

test('no configuration is reported to Angular without a Firebase plist', () => {
  const { auth } = start(false, () => assert.fail('unexpected request'));
  assert.equal(auth.isPushConfigured(), false);
  assert.equal(auth.getPushProvider(), 'firebase');
});

test('native notification permission, token and errors stay correlated', async () => {
  const { auth, events } = start(true, async ({ method }) => {
    if (method === 'getNotificationPermission') return { permission: 'default' };
    if (method === 'requestNotificationPermission') return { permission: 'granted' };
    if (method === 'getMessagingToken') return { token: 'firebase-token', requestId: 'stale' };
    throw new Error('bad method');
  });
  assert.equal(auth.isPushConfigured(), true);
  await auth.getNotificationPermission('read');
  await auth.requestNotificationPermission('prompt');
  await auth.getMessagingToken('fetch');
  assert.ok(events.every(e => e.type === 'myscoutee-native-notification-result'));
  assert.deepEqual(events.map(e => e.detail.requestId), ['read', 'prompt', 'fetch']);
  assert.deepEqual(events.map(e => e.detail.permission ?? e.detail.token), ['default', 'granted', 'firebase-token']);
  const denied = start(true, async () => { throw new Error('private data'); });
  await denied.auth.getMessagingToken('denied');
  assert.equal(denied.events[0].detail.error, 'native-request-failed');
});

test('only the project identifier goes to native login, then sign-out and share use the same bridge', async () => {
  const calls = [];
  const { auth, share, events } = start(true, async message => {
    calls.push(message);
    return { credential: { providerId: message.provider + '.com' } };
  });
  await auth.signIn('google', JSON.stringify({ projectId: 'project', apiKey: 'unused' }), 'login');
  auth.signOut();
  share.share('MyScoutee', 'Join', 'https://myscoutee.com/');
  assert.deepEqual(calls.map(c => c.method), ['signIn', 'signOut', 'share']);
  assert.equal(calls[0].projectId, 'project');
  assert.equal(calls[0].apiKey, undefined);
  assert.equal(events[0].type, 'myscoutee-native-auth-result');
  assert.equal(events[0].detail.credential.providerId, 'google.com');
  assert.equal(events[0].detail.requestId, 'login');
});

test('update hints come from the main page without Firebase, a token or permission request', async () => {
  const calls = [];
  const { window, auth } = start(false, async message => { calls.push({ ...message }); });
  auth.checkAppUpdate('ios/999');
  assert.equal(calls.length, 0);
  window.myscouteeAvailableBuild = 'ios/3';
  auth.checkAppUpdate();
  assert.deepEqual(calls, [{ method: 'checkAppUpdate', build: 'ios/3' }]);
});
